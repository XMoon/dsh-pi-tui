/**
 * Request time zone (Client time zone propagation) on the REAL Direct
 * composition: the TUI submit gesture over real live Agents (see
 * `support/direct-tsp-fixture.ts` — REAL Host services, only the model
 * scripted), with the official `@deepseek-ai/dsh-time-context` plugin mounted
 * exactly as the shipped `standard` preset declares it
 * (`generated/dsh-presets/standard.patch.yml`).
 *
 * The cases are the direct-path halves of the plan's acceptance:
 * a reachable ordinary prompt writes the Client-sampled zone into the durable
 * `UserMessage.source` AND the model-visible request zone becomes that zone
 * instead of `unavailable`; an unsamplable process zone refuses the send
 * before dispatch (draft restored, nothing durable, no model call); and the
 * RENDERED surface the user sees keeps its ordinary Queue/transcript/composer
 * behaviour while that Context body changes (plan §7).
 *
 * The process zone IS the sampled zone (that is the plan's product boundary),
 * so the cases control `TZ` instead of depending on the machine's locale.
 *
 * ## L5 fixture manifest
 *
 * - PRODUCTION PREREQUISITES REPRODUCED: the real Direct Host composition
 *   (`support/direct-tsp-fixture.ts`: the rc.2 Agent/Session registry, AgentLoop
 *   with real live Agents, JSONL Session persistence, the real runner
 *   composition root and the real Direct submission/writer path), the REAL
 *   scripted TSP surface the SDK actually paints, and the official
 *   `@deepseek-ai/dsh-time-context` row mounted exactly as the shipped
 *   `standard` preset declares it.
 * - TEST STAND-INS: the model endpoint (the fixture's scripted streaming
 *   adapter) and the controlled `TZ` used as the Client runtime's reported zone.
 * - DELIBERATELY ABSENT: a separate Host process/timezone (the same-Host L5
 *   case with an independently controlled Client zone is
 *   `test/app/runner-remote-presentation.test.ts`), the real Tern GUI, and the
 *   Remote transport (this file is the Direct path).
 *
 * @module @xmoon76/dsh-pi-tui/request-time-zone.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createDirectTspFixture, waitFor, waitForInputDelivery, type DirectTspFixture } from '../support/direct-tsp-fixture.ts'
import { wireNodes } from '../support/tsp-picker-wire.ts'

interface RecordedPrompt {
  readonly sessionId: string
  readonly message: unknown
}

interface DurableUserMessage {
  readonly source: { readonly kind?: string; readonly rpcId?: unknown; readonly clientTimeZone?: unknown }
  readonly content: readonly { readonly text?: string }[]
}

/** Every rendered text line of the pane's live node tree (the surface's paint). */
/**
 * Every text the CURRENT wire carries.
 *
 * `wireNodes()` returns the FLAT live-node set, and its nested `c` arrays
 * are the snapshots the node was added with — a `del` removes the child from
 * the live set WITHOUT pruning the parent's snapshot, so a recursive walk
 * would report a DELETED row as current. Reading each live node's own
 * `p.text` once is the current tree.
 */
function renderedLines(fixture: Awaited<ReturnType<typeof createDirectTspFixture>>): string[] {
  return wireNodes(fixture.pane)
    .map(node => node.p.text)
    .filter((text): text is string => typeof text === 'string' && text !== '')
}

/** Every durable `user/message` the live Agents of this fixture hold. */
function durableUserMessages(fixture: Awaited<ReturnType<typeof createDirectTspFixture>>): DurableUserMessage[] {
  const agents = fixture.ctx.agents as unknown as {
    list(): Iterable<{ session: { snapshotEvents(): ReadonlyArray<{ type: string; data: unknown }> } }>
  }
  const messages: DurableUserMessage[] = []
  for (const agent of agents.list()) {
    for (const event of agent.session.snapshotEvents()) {
      if (event.type === 'user/message') messages.push(event.data as DurableUserMessage)
    }
  }
  return messages
}

/** The latest controlled editor text on the wire for `dock.composer`. */
/**
 * Wait until the composer HAS the text.
 *
 * The composer holding the text is the completion signal for a typed line:
 * the Enter that follows needs the draft, and the draft is the composer's
 * own fact on the wire. A fixed settle after the typing only guessed how
 * long the hand-off takes.
 */
async function awaitComposer(fixture: DirectTspFixture, text: string): Promise<void> {
  await waitFor(`the composer to hold ${JSON.stringify(text)}`, () =>
    composerText(fixture) === text, 25_000)
}

function composerText(fixture: DirectTspFixture): string | undefined {
  const composer = wireNodes(fixture.pane).find(node => node.id === 'dock.composer')
  return composer === undefined ? undefined : String(composer.p.text ?? '')
}

async function withProcessZone<T>(life: { defer(task: () => unknown): void }, zone: string, body: () => Promise<T>): Promise<T> {
  const previous = process.env.TZ
  process.env.TZ = zone
  life.defer(() => {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  })
  return body()
}

test('a real Direct TUI submit writes the Client-sampled zone durably and the mounted time-context plugin reports it', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle({ after: t.onTestFinished })
  await withProcessZone(life, 'Asia/Shanghai', async () => {
    const fixture = await createDirectTspFixture(life, { deltas: ['zone turn ran'] })
    // The official request-clock row, mounted ONLY for this test: the shipped
    // `standard` preset declares it the same way, and the product's default
    // composition is untouched by this file.
    const timeContext = await import('@deepseek-ai/dsh-time-context')
    await fixture.ctx.plugin(timeContext as never, {} as never)
    const prompts: RecordedPrompt[] = []
    const recorder = fixture.recordPrompts(call => prompts.push({ sessionId: call.sessionId, message: call.message }))
    try {
      await waitForInputDelivery(fixture.pane)
      fixture.pane.input.type('which day is it')
      await awaitComposer(fixture, 'which day is it')
      fixture.pane.input.type('\r')
      await waitFor('the scripted model reply', () => fixture.pane.output.text().includes('zone turn ran'), 25_000)
      assert.equal(recorder.calls(), 1, 'the submit commits exactly one Direct write')

      // The message the production pipeline handed to the Direct writer.
      const source = (prompts[0]!.message as { source: Record<string, unknown> }).source
      assert.equal(source.kind, 'user', 'the ordinary prompt keeps its human provenance')
      assert.equal(typeof source.rpcId, 'string', 'the ordinary prompt keeps its own request identity')
      assert.equal(source.clientTimeZone, 'Asia/Shanghai', 'the zone sampled at the send point rides the source')

      // The durable session log: the same source, and the plugin's own reading.
      const durable = durableUserMessages(fixture)
      const human = durable.filter(message => message.source.kind === 'user' && typeof message.source.rpcId === 'string')
      assert.equal(human.length, 1, 'one durable human message for this turn')
      assert.equal(human[0]!.source.rpcId, source.rpcId, 'the durable occurrence keeps the same identity')
      assert.equal(human[0]!.source.clientTimeZone, 'Asia/Shanghai',
        'the durable UserMessage.source carries the Client zone (no Host re-derivation)')
      const injected = durable.filter(message => message.source.kind === 'time-context')
      assert.equal(injected.length, 1, 'the mounted official plugin injected one request-clock snapshot')
      const timeContextText = injected[0]!.content.map(part => part.text ?? '').join('\n')
      assert.match(timeContextText, /Browser time zone for this request: Asia\/Shanghai\./u,
        'the model-visible request zone is the Client zone, never "unavailable"')
      assert.match(timeContextText, /Interpret otherwise-unqualified dates and times in this zone\./u)
    } finally {
      recorder.detach()
      // reason: fixture.settle() awaits owned resource disposal, not a fixed timer.
      await fixture.settle()
    }
  })
})

test('an unsamplable process zone refuses the Direct send before dispatch and restores the draft', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle({ after: t.onTestFinished })
  await withProcessZone(life, 'Foo/Bar', async () => {
    const fixture = await createDirectTspFixture(life, { deltas: ['zone turn ran'] })
    const recorder = fixture.recordPrompts(() => {})
    try {
      // The tty becoming DELIVERABLE is the runner's readiness signal: an
      // input event delivered before the SDK attaches its listener is DROPPED,
      // so a fixed startup sleep only raced the handshake.
      await waitForInputDelivery(fixture.pane)
      fixture.pane.input.type('zone-less send')
      await awaitComposer(fixture, 'zone-less send')
      assert.equal(composerText(fixture), 'zone-less send',
        'the draft is present before submission')
      fixture.pane.input.type('\r')
      await waitFor('the truthful zone refusal', () =>
        fixture.pane.output.text().includes('reports no time zone'), 25_000)
      assert.equal(recorder.calls(), 0, 'no Direct write was dispatched')
      assert.equal(fixture.modelCalls(), 0, 'the model never saw a zone-less human prompt')
      assert.equal(composerText(fixture), 'zone-less send',
        'the refused draft is restored for a corrected retry')

      // The refused request is never replayed: only the corrected retry below
      // reaches the official write, and it carries the zone that is now real.
      process.env.TZ = 'Asia/Shanghai'
      fixture.pane.input.type('\r')
      await waitFor('the corrected retry to reach the model', () =>
        fixture.pane.output.text().includes('zone turn ran'), 25_000)
      assert.equal(recorder.calls(), 1, 'exactly one write: the corrected retry')
      const messages = durableUserMessages(fixture)
        .filter(message => message.source.kind === 'user' && typeof message.source.rpcId === 'string')
      assert.equal(messages.length, 1, 'only the corrected retry is durable')
      assert.equal(messages[0]!.source.clientTimeZone, 'Asia/Shanghai')
    } finally {
      recorder.detach()
      // reason: fixture.settle() awaits owned resource disposal, not a fixed timer.
      await fixture.settle()
    }
  })
})

test('a queued human submission samples its own zone while the first Context keeps its original request zone', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle({ after: t.onTestFinished })
  await withProcessZone(life, 'Asia/Shanghai', async () => {
    let releaseStream!: () => void
    const held = new Promise<void>(resolve => { releaseStream = resolve })
    const fixture = await createDirectTspFixture(life, {
      deltas: ['zone parity reply'],
      tuiConfig: { displayPreset: 'full', busyEnter: 'queue' },
      streamHold: () => held,
    })
    const timeContext = await import('@deepseek-ai/dsh-time-context')
    await fixture.ctx.plugin(timeContext as never, {} as never)
    const prompts: Array<{ readonly mode: string; readonly message: unknown; readonly outcome: { readonly kind: string } }> = []
    const recorder = fixture.recordPrompts(call => { prompts.push(call) })
    try {
      await waitForInputDelivery(fixture.pane)
      fixture.pane.input.type('parity question')
      await awaitComposer(fixture, 'parity question')
      // The baseline MUST precede the submission: `stream()` counts the call the
      // moment it runs, so a baseline read after Enter can already contain this
      // request and the `>` comparison would never fire. TSP-7 PR-A retired the
      // dock banner, so the turn is observed through this real model request.
      const modelCallsBefore = fixture.modelCalls()
      fixture.pane.input.type('\r')
      await waitFor('the real model request to start', () => fixture.modelCalls() > modelCallsBefore, 25_000)
      await waitFor('the first settled prompt', () => recorder.calls() === 1, 25_000)

      process.env.TZ = 'Europe/Paris'
      fixture.pane.input.type('parity busy follow-up')
      await awaitComposer(fixture, 'parity busy follow-up')
      fixture.pane.input.type('\r')
      await waitFor('the busy delivery to settle', () => recorder.calls() === 2, 25_000)
      // The busy submission must RENDER as the ordinary queue row: the
      // rendered line is the completion signal the assertions read.
      await waitFor('the busy submission to render as the queue row', () =>
        renderedLines(fixture).some(line => line.includes('queued (followup): parity busy follow-up')), 25_000)
      assert.deepEqual(prompts.map(call => call.outcome.kind), ['committed', 'committed'])
      assert.equal(prompts[1]!.mode, 'queue')
      const sources = prompts.map(call => (call.message as { source: DurableUserMessage['source'] }).source)
      assert.deepEqual(sources.map(source => source.clientTimeZone), ['Asia/Shanghai', 'Europe/Paris'])
      assert.ok(sources.every(source => typeof source.rpcId === 'string'))
      assert.notEqual(sources[0]!.rpcId, sources[1]!.rpcId)
      const context = wireNodes(fixture.pane).find(node => node.k === 'section'
        && node.p.collapsible === true && String(node.p.head).includes('time-context'))
      assert.ok(context !== undefined, 'the official time-context Context Section is present on the real TSP wire')
      const frame = fixture.pane.frames().at(-1)
      assert.ok(frame !== undefined)
      fixture.pane.event({
        ev: 'toggle', sf: frame.sf, id: context.id, collapsed: false,
        key: context.id.slice(context.id.lastIndexOf('.') + 1), raw: {},
      })
      await waitFor('the exact time-context Section body to become visible while the turn is busy', () =>
        renderedLines(fixture).some(line => line.includes('Browser time zone for this request: Asia/Shanghai.')), 25_000)
      releaseStream()
      await waitFor('the scripted reply', () => fixture.pane.output.text().includes('zone parity reply'), 25_000)
      await waitFor('both human request identities to be durable', () =>
        durableUserMessages(fixture).filter(message => message.source.kind === 'user' && typeof message.source.rpcId === 'string').length === 2, 25_000)
      const human = durableUserMessages(fixture).filter(message => message.source.kind === 'user' && typeof message.source.rpcId === 'string')
      assert.deepEqual(human.map(message => message.source.rpcId), sources.map(source => source.rpcId))
      assert.deepEqual(human.map(message => message.source.clientTimeZone), ['Asia/Shanghai', 'Europe/Paris'])
    } finally {
      releaseStream()
      recorder.detach()
      // reason: fixture.settle() awaits owned resource disposal, not a fixed timer.
      await fixture.settle()
    }
  })
})

test('a non-ordinary (Skill) submission carries no fabricated zone and the Context reports it missing', async (t) => {
  // The plan's negative control on a REAL product path: a resolvable Skill line
  // is prepared by the SAME Direct pipeline but WITHOUT a request identity, so it
  // must keep the plain `{ kind: 'user' }` source and must never be dressed up as
  // a human request with a zone. The official plugin then reports the official
  // `unavailable` policy text for that turn.
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle({ after: t.onTestFinished })
  await withProcessZone(life, 'Asia/Shanghai', async () => {
    const fixture = await createDirectTspFixture(life, {
      deltas: ['skill zone turn ran'],
      skills: [{
        name: 'zone-absent-skill',
        description: 'A fixture skill',
        body: 'Do the fixture thing.',
      }],
    })
    const timeContext = await import('@deepseek-ai/dsh-time-context')
    await fixture.ctx.plugin(timeContext as never, {} as never)
    try {
      await waitForInputDelivery(fixture.pane)
      fixture.pane.input.type('/zone-absent-skill')
      await awaitComposer(fixture, '/zone-absent-skill')
      fixture.pane.input.type('\r')
      await waitFor('the skill turn to reach the model', () =>
        fixture.pane.output.text().includes('skill zone turn ran'), 25_000)
      const messages = durableUserMessages(fixture)
      const human = messages.filter(message => message.source.kind === 'user')
      assert.ok(human.length > 0, 'the Skill turn must carry a durable user-provenance message')
      assert.equal(human.every(message => message.source.rpcId === undefined), true,
        'a Skill line keeps the plain user source: no fabricated request identity')
      assert.equal(human.every(message => message.source.clientTimeZone === undefined), true,
        'a Skill line never carries a request zone')
      const injected = messages.filter(message => message.source.kind === 'time-context')
      assert.equal(injected.length, 1, 'the mounted plugin still injects one request-clock snapshot')
      const text = injected[0]!.content.map(part => part.text ?? '').join('\n')
      const requestZoneLine = text.split('\n').find(line => line.startsWith('Browser time zone for this request:'))
      assert.equal(requestZoneLine,
        'Browser time zone for this request: unavailable. Ask the user to clarify otherwise-unqualified dates and times.',
        'with no human-rpc zone the official plugin reports its own unavailable policy — the process zone '
        + '(which the timestamp line legitimately marks) is never promoted into the request zone')
    } finally {
      // reason: fixture.settle() awaits owned resource disposal, not a fixed timer.
      await fixture.settle()
    }
  })
})
