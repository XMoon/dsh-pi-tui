import assert from 'node:assert/strict'
import { test } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { TuiApp } from '../../src/tui-app.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { mountRemotePresentationHost, mountRemoteRunner, StubStreamingLlmAdapter } from '../support/runner-remote-presentation-fixture.ts'
import { waitFor } from '../support/remote-application-fixture.ts'

test('accepted-only: a registered submission is invisible until Host acceptance, then joins by requestId', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr2-pending'
  const hostPreset = 'm3-4-pr2-preset'
  const seedHost = await mountRemotePresentationHost(life, hostPreset)
  // The agent needs its route, else the accepted turn errors before the
  // durable user message exists (and the test would time out for the wrong
  // reason).
  await seedHost.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' } as never, { cwd: seedHost.anchorDir })
  const fixture = await mountRemoteRunner(life, { presetId: hostPreset, resumeSessionId: mainId, host: seedHost })
  await waitFor('mounted TuiApp', () => fixture.runnerApp() instanceof TuiApp, 15_000)
  const app = fixture.runnerApp() as TuiApp
  assert.deepEqual(fixture.override.presentation.submissionPresentation.snapshot(mainId), [])
  assert.equal(fixture.override.presentation.submissionPresentation.snapshot('no-such-session'), undefined)
  // Baseline: the join renders nothing pending.
  assert.deepEqual(app.pendingInputForTest().queued, [])
  assert.deepEqual(app.pendingInputForTest().tail, [])
  const binding = fixture.aggregate.wire.client.sessions.binding(SessionId(mainId) as never) as {
    session: {
      getSnapshot(): { readonly pendingSubmissions: readonly { readonly requestId: string }[] }
      beginSubmission(input: {
        readonly mode: 'queue' | 'steer'
        readonly text: string
        readonly attachments: readonly []
        readonly onAccept?: () => void
      }): { readonly requestId: string }
      prompt(
        content: readonly { readonly type: 'text'; readonly text: string }[],
        mode: 'queue' | 'steer',
        signal?: AbortSignal,
        requestId?: string,
      ): Promise<{ readonly ok: boolean }>
    }
  } | undefined
  assert.ok(binding !== undefined, 'the retained binding serves the official beginSubmission/prompt faces')

  // 1. REGISTER ONLY. rc.1 publishes a submission echo only after Host
  //    acceptance, so the pre-accept snapshot and the product join stay empty.
  const text = 'accepted-only submission drives the pane'
  let accepts = 0
  let acceptedSnapshot: { readonly pendingSubmissions: readonly { readonly requestId: string }[] } | undefined
  const submission = binding.session.beginSubmission({
    mode: 'queue',
    text,
    attachments: [],
    onAccept: () => {
      accepts += 1
      acceptedSnapshot = binding.session.getSnapshot()
    },
  })
  assert.equal(accepts, 0, 'registration alone never claims acceptance')
  assert.equal(binding.session.getSnapshot().pendingSubmissions.some(entry => entry.requestId === submission.requestId), false,
    'the official snapshot must not publish an unaccepted submission')
  assert.equal(
    (fixture.override.presentation.submissionPresentation.snapshot(mainId) ?? [])
      .some(entry => entry.requestId === submission.requestId),
    false,
    'the product pending source projects no unaccepted submission',
  )
  assert.deepEqual(app.pendingInputForTest().queued, [], 'no unaccepted echo may appear in the queue pane')
  assert.deepEqual(app.pendingInputForTest().tail, [], 'no unaccepted echo may appear in the tail lane')

  // 2. The IDENTIFIED prompt carries the registered requestId. Acceptance
  //    fires onAccept exactly once and publishes the echo in the SAME update;
  //    the idle prompt may reach durable admission immediately, so no fixed
  //    transient echo window is assumed.
  const accepted = await binding.session.prompt([{ type: 'text', text }], 'queue', undefined, submission.requestId)
  assert.equal(accepted.ok, true, 'the identified Host prompt must be accepted')
  assert.equal(accepts, 1, 'onAccept fires exactly once')
  assert.ok(acceptedSnapshot !== undefined, 'onAccept observes the accepted snapshot synchronously')
  assert.ok(acceptedSnapshot.pendingSubmissions.some(entry => entry.requestId === submission.requestId),
    'the accepted snapshot already publishes the submission echo')

  // 3. DURABLE correlation: exactly ONE Host user/message carries the SAME
  //    requestId, and its content is the submitted text.
  type HostUserMessage = {
    readonly source: { readonly kind?: string; readonly rpcId?: unknown }
    readonly content: readonly { readonly type?: string; readonly text?: string }[]
  }
  const hostUserMessages = (): readonly HostUserMessage[] => {
    const session = seedHost.ctx.sessions.get(SessionId(mainId)) as unknown as {
      snapshotEvents(): ReadonlyArray<{ type: string; data: unknown }>
    }
    return session.snapshotEvents()
      .filter(event => event.type === 'user/message')
      .map(event => event.data as HostUserMessage)
      .filter(message => message.source.kind === 'user')
  }
  await waitFor('the identified Host user message is durable', () =>
    hostUserMessages().some(message => message.source.rpcId === submission.requestId), 20_000)
  const identified = hostUserMessages().filter(message => message.source.rpcId === submission.requestId)
  assert.equal(identified.length, 1, 'exactly one durable message carries the submission requestId')
  assert.equal(identified[0]!.content.filter(part => part.type === 'text').map(part => part.text).join(''), text,
    'the durable message content is the submitted text')
  await waitFor('the durable row is painted', () => fixture.vt.getViewport().join('\n').includes(text), 20_000)
  // DSH 0.3.0 retires an observed pending echo on the next animation frame
  // (a macrotask outside a browser), so the durable row may paint while the
  // echo is still in the snapshot. Wait for the retirement instead of
  // treating that one-frame overlap as a duplicate render.
  // DSH 0.3.0 may paint the header's session title with the same text; count
  // only the rendered user-message rows (the pending echo and the durable row
  // both render as a `❯` row).
  const userRows = (): string[] => fixture.vt.getViewport().join('\n').split('\n')
    .filter(line => line.trimStart().startsWith('❯') && line.includes(text))
  await waitFor('the observed pending echo retires', () => userRows().length === 1, 20_000)
  const matchingLines = userRows()
  assert.equal(matchingLines.length, 1,
    'the user text appears exactly once (never a pending echo plus its durable replacement):\n' + JSON.stringify(matchingLines))

  // 4. A TRULY failed identified prompt manufactures no committed/durable
  //    display: the Host refuses empty content, the official Client retires the
  //    echo and onAccept never fires.
  const durableBefore = hostUserMessages().length
  let failedAccepts = 0
  const failed = binding.session.beginSubmission({
    mode: 'queue',
    text: '   ',
    attachments: [],
    onAccept: () => { failedAccepts += 1 },
  })
  const rejected = await binding.session.prompt([{ type: 'text', text: '   ' }], 'queue', undefined, failed.requestId)
  assert.equal(rejected.ok, false, 'the Host must refuse an empty prompt')
  assert.equal(failedAccepts, 0, 'a rejected prompt never fires onAccept')
  assert.equal(binding.session.getSnapshot().pendingSubmissions.some(entry => entry.requestId === failed.requestId), false,
    'a rejected prompt never publishes an accepted echo')
  assert.equal(hostUserMessages().length, durableBefore, 'a rejected prompt commits no durable message')
})

test('an external inbox projection update re-joins the queue pane without a durable session event', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr2-inbox-face'
  const hostPreset = 'm3-4-pr2-preset'
  const seedHost = await mountRemotePresentationHost(life, hostPreset)
  // The Agent route is required for the PRIMING turn to reach the adapter.
  await seedHost.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke-model' } as never, { cwd: seedHost.anchorDir })
  const fixture = await mountRemoteRunner(life, { presetId: hostPreset, resumeSessionId: mainId, host: seedHost })
  await waitFor('mounted TuiApp', () => fixture.runnerApp() instanceof TuiApp, 15_000)
  const app = fixture.runnerApp() as TuiApp
  const binding = fixture.aggregate.wire.client.sessions.binding(SessionId(mainId) as never) as {
    session: {
      getSnapshot(): { readonly running: boolean }
      prompt(content: readonly { readonly type: 'text'; readonly text: string }[], mode: 'queue' | 'steer'): Promise<unknown>
      readonly projections: {
        apply(key: string, value: unknown, seq: number): void
        seqOf(key: string): number | undefined
        faceOf(key: string): { getSnapshot(): unknown }
      }
    }
  } | undefined
  assert.ok(binding !== undefined, 'the retained binding serves the official inbox projection face')
  // Readiness gate: a REAL primed turn must be PAINTED through the live
  // ingress. That proves the per-session projection faces are subscribed
  // before the projection-only change below (the ingress installs them).
  await binding.session.prompt([{ type: 'text', text: 'prime the live ingress' }], 'queue')
  await waitFor('the live ingress paints the real answer', () => {
    return fixture.vt.getViewport().join('\n').includes('remote reply')
  }, 20_000)
  // The Host inbox has drained and the projection caught up: no late frame can
  // overwrite the injected value below (the session is idle and has no pending
  // input, so no further inbox mutation is produced).
  await waitFor('the primed turn settled and the Host inbox drained', () => {
    if (binding.session.getSnapshot().running) return false
    const inbox = binding.session.projections.faceOf('inbox').getSnapshot() as {
      readonly 'next-turn': readonly unknown[]
      readonly 'next-step': readonly unknown[]
    } | undefined
    return inbox !== undefined && inbox['next-turn'].length === 0 && inbox['next-step'].length === 0
  }, 20_000)
  assert.deepEqual(app.pendingInputForTest().queued, [], 'the primed turn leaves no queued row')
  assert.deepEqual(app.pendingInputForTest().tail, [], 'the primed turn leaves no tail row')
  // Inject at the official Client projection store boundary (not a wire test).
  // No
  // durable `agent/inbox/spliced` event, no local echo, no keyboard input —
  // the projection notification is the ONLY possible trigger.
  const occurrence = {
    id: 'm3-4-pr2-external-inbox',
    role: 'user',
    content: [{ type: 'text', text: 'queued by another client' }],
    source: { kind: 'user', rpcId: 'm3-4-pr2-external-rpc' },
  }
  binding.session.projections.apply('inbox', {
    'next-turn': [occurrence],
    'next-step': [],
  }, (binding.session.projections.seqOf('inbox') ?? 0) + 1)
  await waitFor('the external inbox occurrence joins the queue pane', () => {
    return app.pendingInputForTest().queued.some(row => row.text === 'queued by another client')
  }, 15_000)
  assert.equal(
    app.pendingInputForTest().tail.some(row => row.row?.text === 'queued by another client'),
    false,
    'a queued occurrence never rides the transcript tail lane',
  )
  // The occurrence exists ONLY in the projection: the durable Host window has
  // no matching user message (a projection frame is the sole trigger).
  const read = await fixture.override.presentation.presentationReader.read(mainId)
  assert.ok(read !== undefined, 'the presentation reader serves the retained session')
  assert.equal(JSON.stringify(read.durableEvents).includes('queued by another client'), false,
    'the projection-only occurrence must not appear as a durable Host event')
})

test('pending: accepted queued -> queue pane, accepted steering -> official status, and the echo -> durable identity handoff', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr2-pending-running'
  const hostPreset = 'm3-4-pr2-preset'
  const adapter = new StubStreamingLlmAdapter()
  const seedHost = await mountRemotePresentationHost(life, hostPreset, { llmAdapter: adapter })
  // The agent must carry its route, else the turn fails before the adapter
  // (and the session never becomes `running`).
  const hostAgent = await seedHost.harness.create(
    SessionId(mainId),
    { provider: 'smoke', model: 'smoke-model' } as never,
    { cwd: seedHost.anchorDir },
  )
  const fixture = await mountRemoteRunner(life, { presetId: hostPreset, resumeSessionId: mainId, host: seedHost })
  await waitFor('mounted TuiApp', () => fixture.runnerApp() instanceof TuiApp, 15_000)
  const app = fixture.runnerApp() as TuiApp
  const binding = fixture.aggregate.wire.client.sessions.binding(SessionId(mainId)) as unknown as {
    session: {
      getSnapshot(): {
        readonly running: boolean
        readonly pendingSubmissions: readonly {
          readonly requestId: string
          readonly placement: 'queued' | 'steering' | 'transcript'
        }[]
      }
      projections: { faceOf(key: string): { getSnapshot(): unknown } }
      prompt(
        content: readonly { readonly type: 'text'; readonly text: string }[],
        mode: 'queue' | 'steer',
        signal?: AbortSignal,
        requestId?: string,
      ): Promise<{ readonly ok: boolean }>
      beginSubmission(input: {
        readonly mode: 'queue' | 'steer'
        readonly text: string
        readonly attachments: readonly unknown[]
        readonly onAccept?: () => void
      }): { readonly requestId: string }
    }
  }
  assert.ok(binding !== undefined, 'the retained binding serves the official prompt/echo faces')
  const inboxNextTurnOf = (): readonly { readonly source?: { readonly rpcId?: unknown } }[] => {
    const inbox = binding.session.projections.faceOf('inbox').getSnapshot() as
      | { readonly 'next-turn'?: readonly { readonly source?: { readonly rpcId?: unknown } }[] }
      | undefined
    return inbox?.['next-turn'] ?? []
  }
  // Hold one real turn OPEN so the session is officially `running`: the
  // placement of every accepted submission below is the official
  // `running ? queued/steering : transcript` rule, computed by the Client.
  const release = adapter.hold()
  life.defer(release)
  await binding.session.prompt([{ type: 'text', text: 'hold the turn open' }], 'queue')
  await waitFor('session running', () => binding.session.getSnapshot().running, 15_000)

  // QUEUED: registration alone is invisible; the identified prompt reaches the
  // running Host, the Inbox carries the SAME requestId, and the accepted echo
  // joins the real Host row into exactly ONE queue-pane row.
  const queuedText = 'queued echo body'
  const queued = binding.session.beginSubmission({ mode: 'queue', text: queuedText, attachments: [] })
  assert.equal(app.pendingInputForTest().queued.some(row => (row as { text?: string }).text === queuedText), false,
    'a registered-but-unaccepted queued submission is never painted')
  const queuedAccepted = await binding.session.prompt([{ type: 'text', text: queuedText }], 'queue', undefined, queued.requestId)
  assert.equal(queuedAccepted.ok, true, 'the identified queued prompt is accepted')
  await waitFor('the Host Inbox carries the queued requestId', () =>
    inboxNextTurnOf().some(item => item.source?.rpcId === queued.requestId), 15_000)
  await waitFor('exactly one joined queued row', () =>
    app.pendingInputForTest().queued.filter(row => (row as { text?: string }).text === queuedText).length === 1, 15_000)
  assert.equal(app.pendingInputForTest().tail.some(row => row.row?.text === queuedText), false,
    'a queued occurrence never rides the transcript tail lane')

  // STEERING: the identified steer prompt is accepted by the Host; the official
  // onAccept snapshot is the observable status row (placement `steering`). The
  // steer interrupts the held turn, so no fixed transient echo window is
  // assumed — the durable identity proof below is the settlement.
  const steeringText = 'steering echo body'
  let steeringAccepts = 0
  let steeringAcceptedSnapshot: ReturnType<typeof binding.session.getSnapshot> | undefined
  const steering = binding.session.beginSubmission({
    mode: 'steer',
    text: steeringText,
    attachments: [],
    onAccept: () => {
      steeringAccepts += 1
      steeringAcceptedSnapshot = binding.session.getSnapshot()
    },
  })
  assert.equal(app.pendingInputForTest().tail.some(row => row.row?.text === steeringText), false,
    'a registered-but-unaccepted steering submission is never painted')
  const steeringAccepted = await binding.session.prompt([{ type: 'text', text: steeringText }], 'steer', undefined, steering.requestId)
  assert.equal(steeringAccepted.ok, true, 'the identified steer prompt is accepted')
  assert.equal(steeringAccepts, 1, 'steering onAccept fires exactly once')
  assert.ok(steeringAcceptedSnapshot !== undefined, 'the steering acceptance snapshot is observable')
  assert.ok(steeringAcceptedSnapshot.pendingSubmissions.some(entry =>
    entry.requestId === steering.requestId && entry.placement === 'steering'),
  'the accepted steering submission carries the official steering status')
  assert.equal(app.pendingInputForTest().queued.some(row => (row as { text?: string }).text === steeringText), false,
    'a steering occurrence never rides the queue pane')
  assert.ok(app.pendingInputForTest().tail.filter(row => row.row?.text === steeringText).length <= 1,
    'the steering occurrence is never duplicated across the tail lane')

  // CONTEXT: a NON-user `next-step` inbox message (here a goal-injected one)
  // is the official CONTEXT placement — it rides the generic tail row, never
  // the user/steering lane.
  ;(hostAgent as unknown as {
    inbox: { append(target: 'next-step', message: unknown): void }
  }).inbox.append('next-step', {
    id: 'goal-note-1',
    role: 'user',
    content: [{ type: 'text', text: 'goal-injected context note' }],
    source: { kind: 'goal', goalId: 'g-1', revision: 1, round: 1 },
  })
  await waitFor('context row in the tail lane', () => {
    return app.pendingInputForTest().tail.some(row => row.kind === 'context' && row.row?.text === 'goal-injected context note')
  }, 15_000)
  assert.equal(
    app.pendingInputForTest().tail.some(row => row.kind === 'user' && row.row?.text === 'goal-injected context note'),
    false,
    'a non-user occurrence never rides the user/steering lane',
  )

  // HANDOFF: both accepted submissions keep their OWN requestId; the durable
  // Host user/messages carry exactly those ids, the queued echo retires by
  // IDENTITY (never by text), and each text paints once.
  release()
  await waitFor('the queued echo retired into the durable row', () => {
    const pending = app.pendingInputForTest()
    return pending.queued.every(row => (row as { text?: string }).text !== queuedText)
  }, 20_000)
  type HostUserMessage = {
    readonly source: { readonly kind?: string; readonly rpcId?: unknown }
    readonly content: readonly { readonly type?: string; readonly text?: string }[]
  }
  const hostUserMessages = (): readonly HostUserMessage[] => {
    const session = seedHost.ctx.sessions.get(SessionId(mainId)) as unknown as {
      snapshotEvents(): ReadonlyArray<{ type: string; data: unknown }>
    }
    return session.snapshotEvents()
      .filter(event => event.type === 'user/message')
      .map(event => event.data as HostUserMessage)
      .filter(message => message.source.kind === 'user')
  }
  await waitFor('both identified durable rows landed', () =>
    [queued.requestId, steering.requestId].every(requestId =>
      hostUserMessages().some(message => message.source.rpcId === requestId)), 20_000)
  for (const [requestId, expectedText] of [
    [queued.requestId, queuedText],
    [steering.requestId, steeringText],
  ] as const) {
    const identified = hostUserMessages().filter(message => message.source.rpcId === requestId)
    assert.equal(identified.length, 1, `exactly one durable message carries requestId ${requestId}`)
    assert.equal(identified[0]!.content.filter(part => part.type === 'text').map(part => part.text).join(''), expectedText,
      'the durable identity carries the submitted content')
  }
  await waitFor('both durable user rows painted', () =>
    fixture.vt.getViewport().join('\n').includes(queuedText) && fixture.vt.getViewport().join('\n').includes(steeringText), 20_000)
  const painted = fixture.vt.getViewport().join('\n').split('\n')
  assert.equal(painted.filter(line => line.includes(queuedText)).length, 1,
    'the queued text paints exactly once (no echo plus durable duplicate)')
  assert.equal(painted.filter(line => line.includes(steeringText)).length, 1,
    'the steering text paints exactly once (no echo plus durable duplicate)')
})
