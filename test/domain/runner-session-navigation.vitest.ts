/** Runner-level regression coverage for Session navigation/adoption:
 * /fork, /rewind, /new transition ownership, fork source retirement ordering,
 * command settlement, navigation supersession, parked Direct child ownership,
 * stale-callback fencing, and Host-owned fork anchors. */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { MessageId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-subagent'
import { SESSION_FORMAT_VERSION, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { createDirectOwnerRegistry } from '../../src/app/direct/owner-registry.ts'
import { createDirectOwnerRetirement } from '../../src/app/direct/owner-retirement.ts'
import { bindSessionRuntime, type SessionRuntimeSurface } from '../../src/app/session/runtime.ts'
import { createSessionOwnershipCore } from '../../src/app/session/ownership-core.ts'
import type { SessionScope } from '../../src/app/session/scope.ts'
import { foldPendingModelSelection } from '../../src/domain/session/model-selection.ts'
import type { Diag } from '../../src/runtime/process/diagnostics.ts'
import type { SessionHandle, SessionLifecycle } from '../../src/runtime/session-lifecycle-port.ts'
import {
  disposeContext,
  event,
  fakeAgent,
  fakeSession,
  makeHarness,
  mountRunner,
  sessionEvents,
  settle,
  type FakeSession,
  type RunnerHarness,
} from '../support/runner-harness.ts'
import { installProbe, liveAgentOf, modelEvent } from '../support/runner-session-fixtures.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import type { TspPane, TspWireFrame } from '../support/tsp-terminal-fixture.ts'
import { foldWireNodes, wireNodes } from '../support/tsp-picker-wire.ts'
import { ownTspBoot, waitUntil, type OwnedTspRunner } from '../support/tsp-runner-harness.ts'

process.env.NO_COLOR = ''
process.env.FORCE_COLOR = ''
process.env.CI = ''

function resequence(events: readonly SessionEvent[]): SessionEvent[] {
  return events.map((entry, index) => ({
    ...entry,
    seq: SessionSeq(index),
    time: 1_700_000_000_000 + index * 1000,
  }))
}

test('/fork inherits the Host-chosen completed prefix including the trailing source switch', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-fork-selection-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  const currentSelection = { provider: 'provider-b', model: 'model-b', reasoningEffort: 'max' }
  const sourceEvents = resequence([
    modelEvent('model/selection', { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' }, 0),
    modelEvent('request/header', {
      header: { config: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' } },
    }, 1),
    ...sessionEvents('source answer'),
    // The source's current switch stands after the completed turn with no
    // queued-input boundary behind it, so the alpha.2 latest-completed-prefix
    // cut INCLUDES it: the child inherits the pending switch as Host state.
    modelEvent('model/selection', currentSelection, 6),
  ])
  const source: FakeSession = fakeSession({
    id: 'fork-selection-source',
    header: { id: 'fork-selection-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: sourceEvents,
  })
  const harness = makeHarness(home, source, { provider: 'global', model: 'fallback', reasoningEffort: 'low' })
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const forkHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('fork')
  assert.ok(forkHandler, 'the real runner must register /fork')
  await forkHandler()
  await settle()

  assert.equal(harness.createdSessions.length, 1, 'fork creates one child')
  const child = harness.createdSessions[0]!
  const inheritedPrefix = sourceEvents
  assert.deepEqual(harness.createInheritedEventCounts, [inheritedPrefix.length],
    'the alpha.2 latest-completed-prefix cut extends through the trailing stable selection')
  assert.deepEqual(child.snapshotEvents().slice(0, inheritedPrefix.length), inheritedPrefix,
    'the child keeps the exact inherited prefix')
  assert.deepEqual(source.snapshotEvents(), sourceEvents, 'fork does not mutate the source log')
  const childBoundary = child.snapshotEvents()[inheritedPrefix.length]
  assert.equal((childBoundary as unknown as { type?: unknown } | undefined)?.type, 'session/end-seed',
    'the child-owned end-seed marker (not a runner write) sits at the inherited cut')
  const childSelections = child.snapshotEvents().filter(event => (event as unknown as { type?: unknown }).type === 'model/selection')
  assert.deepEqual((childSelections.at(-1) as unknown as { data?: unknown } | undefined)?.data, currentSelection,
    'the child inherits the source current switch that stands inside the completed prefix')
  assert.deepEqual(foldPendingModelSelection(child.snapshotEvents()).lastUsed, {
    provider: 'provider-a', model: 'model-a', reasoningEffort: 'high',
  }, 'the child effective selection remains the consumed historical A selection')
  assert.deepEqual(foldPendingModelSelection(child.snapshotEvents()).pending, currentSelection,
    'the inherited trailing switch stays a pending intent, Host-owned')
  // M3-2 regression: the Direct fork handle is already owned, so the adoption
  // must resolve it directly — the Remote publication→open adoption path must
  // never add a second `lifecycle.open` (a resume/compose) for the child.
  assert.ok(!harness.resumeSessionIds.includes(child.id),
    'a Direct fork adoption must not open/resume the child a second time')
  assert.deepEqual(harness.resumeSessionIds, [source.id],
    'only the startup resume ran; the fork child was adopted through its owned handle')
})

test('/fork announces the adopted child once, after the child hydration', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-fork-notice-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  const source = fakeSession({
    id: 'fork-notice-source',
    header: { id: 'fork-notice-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('source answer'),
  })
  const harness = makeHarness(home, source, { provider: 'global', model: 'fallback', reasoningEffort: 'low' })
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const forkHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('fork')
  assert.ok(forkHandler, 'the real runner must register /fork')
  const hydrationsBeforeFork = probe.transcriptHydrateCount

  await forkHandler()
  await settle()

  assert.equal(harness.createdSessions.length, 1, '/fork creates one child')
  const noticeIndex = probe.notices.indexOf('info:Forked to a new session')
  assert.notEqual(noticeIndex, -1, `the adopted child must be announced: ${probe.notices.join(', ')}`)
  assert.equal(probe.notices.filter(entry => entry === 'info:Forked to a new session').length, 1,
    `exactly one success notice: ${probe.notices.join(', ')}`)
  // The child's hydration (whose tail calls `resetSessionFacts()` →
  // `clearNotify`) must have completed BEFORE the notice was emitted, or the
  // new session's own repaint would have wiped it.
  assert.ok(probe.noticeHydrateCounts[noticeIndex]! > hydrationsBeforeFork,
    `the success notice must follow the child hydration: ${JSON.stringify(probe.noticeHydrateCounts)}`)
})

test('/fork leaves the source Session attached until the executor appends command/done', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-fork-settlement-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  const source = fakeSession({
    id: 'fork-settlement-source',
    header: { id: 'fork-settlement-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('source answer'),
  })
  const harness = makeHarness(home, source)
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const app = probe.apps.at(-1)
  assert.ok(app, 'the production runner must create a TuiApp')

  app.setDraft('/fork')
  ;(app as unknown as { submitDraft(): void }).submitDraft()
  await settle()

  assert.equal(harness.createdSessions.length, 1, '/fork must fork one child through the command plane')
  // The official executor appends `command/done` to the SOURCE Session only
  // after the handler settles; appending to a detached Session never reaches
  // the persistence writer. The source owner must therefore still be live at
  // that append — retiring it inside the handler (which detaches the Session)
  // is the regression this asserts.
  const sourceSettlements = harness.commandSettlements.filter(entry => entry.sessionId === source.id)
  assert.deepEqual(sourceSettlements.map(entry => entry.phase), ['run', 'done'])
  assert.equal(sourceSettlements.at(-1)?.ownerLive, true,
    'the source owner must stay attached through the command/done append')
  const eventTypes = source.snapshotEvents().map(event => (event as unknown as { type?: unknown }).type)
  assert.ok(eventTypes.includes('command/run') && eventTypes.includes('command/done'),
    `the source log must keep the run/done pairing: ${JSON.stringify(eventTypes)}`)

  // The retirement still happens — just after settlement, never lost.
  await settle()
  assert.ok(harness.retirementEvents.includes(`dispose:${source.id}`),
    'the source owner must still be disposed after the command settled')
})

test('/fork teardown awaits the command settlement and retires the source exactly once', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-fork-teardown-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  let releaseCreate!: () => void
  let signalCreateStarted!: () => void
  const createStarted = new Promise<void>(resolve => { signalCreateStarted = resolve })
  let releaseSettlement!: () => void
  let signalSettlementReached!: () => void
  const settlementReached = new Promise<void>(resolve => { signalSettlementReached = resolve })
  const source = fakeSession({
    id: 'fork-teardown-source',
    header: { id: 'fork-teardown-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('source answer'),
  })
  const harness = makeHarness(home, source, undefined, undefined, async () => {
    signalCreateStarted()
    await new Promise<void>(resolve => { releaseCreate = resolve })
  })
  // Hold the executor's post-handler `command/done` append open, so the test can
  // observe whether teardown respects the in-flight command settlement.
  ;(harness.commands as { settlementGate?: () => Promise<void> }).settlementGate = async () => {
    signalSettlementReached()
    await new Promise<void>(resolve => { releaseSettlement = resolve })
  }
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const app = probe.apps.at(-1)
  assert.ok(app, 'the production runner must create a TuiApp')

  app.setDraft('/fork')
  ;(app as unknown as { submitDraft(): void }).submitDraft()
  await createStarted

  // Tear the surface down WHILE the `/fork` command is inside `agents.create`,
  // then let the fork settle but keep `command/done` open.
  const disposal = fiber.dispose()
  await settle()
  releaseCreate()
  await settlementReached
  await settle()
  assert.equal(harness.retirementEvents.filter(event => event === `dispose:${source.id}`).length, 0,
    'teardown must not retire the source while its own command is still settling')

  releaseSettlement()
  await disposal
  await settle()

  const sourceSettlements = harness.commandSettlements.filter(entry => entry.sessionId === source.id)
  assert.deepEqual(sourceSettlements.map(entry => entry.phase), ['run', 'done'],
    'the executor must still settle the source command')
  assert.equal(sourceSettlements.at(-1)?.ownerLive, true,
    'teardown must not detach the source Session before its own command/done')
  assert.equal(harness.retirementEvents.filter(event => event === `dispose:${source.id}`).length, 1,
    'teardown must retire the source owner exactly once')
  // Exactly-once shutdown cancel across BOTH owners of an in-flight `/fork`.
  // The source was the CURRENT owner when the shutdown pre-cancelled it, so its
  // own retirement cancel phase must be a no-op; the child — which the teardown
  // parks because `cleanedUp` was already set — is cancelled once by the
  // parked-owner retirement. A second cancel on either owner is the ordering
  // that can land after the root teardown unregistered the inbox projection.
  assert.equal(harness.retirementEvents.filter(event => event === `cancel:${source.id}`).length, 1,
    'teardown must cancel the fork source owner exactly once')
  const forkedChild = harness.createdSessions.at(-1)
  assert.ok(forkedChild, 'the in-flight /fork must have created its child Session')
  assert.equal(harness.retirementEvents.filter(event => event === `cancel:${forkedChild.id}`).length, 1,
    'teardown must cancel the parked fork child exactly once')
  assert.equal(harness.retirementEvents.filter(event => event === `dispose:${forkedChild.id}`).length, 1,
    'teardown must retire the parked fork child exactly once')
})

test('a rewind-picker fork awaits source retirement before its handoff completes', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-rewind-retirement-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  let releaseDrain: (() => void) | undefined
  let signalDrainReached!: () => void
  const drainReached = new Promise<void>(resolve => { signalDrainReached = resolve })
  // The held gate MUST have a fallback release: any failing assertion (or a
  // timeout) would otherwise leave the drain parked and hang the teardown.
  life.defer(() => { releaseDrain?.() })
  const source = fakeSession({
    id: 'rewind-retirement-source',
    header: { id: 'rewind-retirement-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: [
      event('turn/start', { turn: 0 }, 0),
      event('user/message', {
        id: MessageId('rewind-retirement-one'),
        role: 'user',
        content: [{ type: 'text', text: 'first' }],
        source: { kind: 'user' },
      } as never, 1),
      event('turn/end', { turn: 0, reason: { kind: 'completed' } }, 2),
      event('turn/start', { turn: 1 }, 3),
      event('user/message', {
        id: MessageId('rewind-retirement-two'),
        role: 'user',
        content: [{ type: 'text', text: 'second' }],
        source: { kind: 'user' },
      } as never, 4),
      event('turn/end', { turn: 1, reason: { kind: 'completed' } }, 5),
    ],
  })
  // Gate the retirement's drain phase: the source owner must not be observable
  // as retired (nor the handoff reported complete) until teardown finishes. The
  // gate is ONE-SHOT — the teardown retirement's own drain call must pass
  // through, or the disposer would block forever.
  let drainCalls = 0
  const harness = makeHarness(home, source, { provider: 'global', model: 'fallback' }, undefined, undefined, () => ({
    drainContinuableDescendants: async () => {
      drainCalls += 1
      if (drainCalls !== 1) return
      signalDrainReached()
      await new Promise<void>(resolve => { releaseDrain = resolve })
    },
    listDescendants: async () => [],
  }))
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const rewindHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('rewind')
  assert.ok(rewindHandler, 'the real runner must register /rewind')
  await rewindHandler()
  await settle()
  const app = probe.apps.at(-1)
  assert.ok(app, 'the production runner must mount a TUI for the rewind picker')
  ;(app as unknown as { tui: { handleTerminalInput(data: string): void } }).tui.handleTerminalInput('\r')
  const reachedDrain = await Promise.race([
    drainReached.then(() => true),
    new Promise<boolean>(resolve => { setTimeout(() => resolve(false), 3_000) }),
  ])
  try {
    assert.equal(reachedDrain, true, 'the picker fork must reach the source-retirement drain phase')
    // Give a DETACHED handoff every chance to finish: if the picker path did not
    // await the retirement, `forkSession` would resolve here and report success.
    await settle()
    // A DSH command defers its source retirement; the picker path must NOT: the
    // handoff cannot report success (nor dispose the source) while the old owner
    // is still retiring — otherwise an immediate /resume could observe a live,
    // lease-held source.
    assert.ok(!probe.notices.some(notice => notice.includes('rewound to turn')),
      `the rewind handoff must wait for source retirement: ${probe.notices.join(', ')}`)
    assert.equal(harness.retirementEvents.filter(entry => entry === `dispose:${source.id}`).length, 0,
      'the source must not be disposed while its retirement is still draining')
  } finally {
    // Always release the gate so a failing assertion still leaves a clean
    // teardown (the disposer awaits this retirement).
    releaseDrain?.()
    await settle()
  }
  assert.ok(probe.notices.some(notice => notice.includes('rewound to turn')),
    `the picker fork must still report success: ${probe.notices.join(', ')}`)
  assert.ok(!probe.notices.some(notice => notice.includes('Forked to a new session')),
    `the rewind picker fork must not emit the /fork success notice: ${probe.notices.join(', ')}`)
  assert.equal(harness.retirementEvents.filter(entry => entry === `dispose:${source.id}`).length, 1,
    'the source owner must be retired exactly once')
})

test('/fork settles when the source disposal fails (contained, never a hang)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-fork-dispose-fail-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  const source = fakeSession({
    id: 'fork-dispose-fail-source',
    header: { id: 'fork-dispose-fail-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('source answer'),
  })
  const harness = makeHarness(home, source)
  // A failing `dispose()` leaks the handle (the write lease stays held), which
  // `retireDirectOwnedSession` CONTAINS and records. The admission pin must
  // still settle, or the command workflow (which awaits the retirement) would
  // hang forever.
  harness.disposeFailures.add(source.id)
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const app = probe.apps.at(-1)
  assert.ok(app, 'the production runner must create a TuiApp')

  app.setDraft('/fork')
  ;(app as unknown as { submitDraft(): void }).submitDraft()
  await settle()
  assert.equal(harness.createdSessions.length, 1, 'the fork must settle even when the source disposal fails')
  assert.ok(harness.retirementEvents.includes(`dispose:${source.id}`),
    'the source disposal must be attempted (and its failure contained)')
  const sourceSettlements = harness.commandSettlements.filter(entry => entry.sessionId === source.id)
  assert.deepEqual(sourceSettlements.map(entry => entry.phase), ['run', 'done'],
    'the source command must still settle after a contained dispose failure')

  // Sibling of the deferred ordinary transition: a failed dispose is contained
  // for the /fork source retirement too, so a LATER /new command against the
  // adopted child still runs — the failed source retirement neither hangs the
  // FIFO nor poisons the next command. (The deferred old-owner retirement of a
  // command-backed /new shares the same queue, ledger and release semantics.)
  app.setDraft('/new')
  ;(app as unknown as { submitDraft(): void }).submitDraft()
  await waitUntil('the fresh Session after the contained failure', () => harness.createdSessions.length === 2, 15_000)
  await waitUntil('the replaced child retirement', () =>
    harness.retirementEvents.includes(`dispose:${harness.createdSessions[0]!.id}`), 15_000)
  const childSettlements = harness.commandSettlements.filter(entry => entry.sessionId === harness.createdSessions[0]!.id)
  assert.deepEqual(childSettlements.map(entry => entry.phase), ['run', 'done'],
    'the next /new still settles its replaced Session command')
  assert.equal(childSettlements.at(-1)?.ownerLive, true,
    'the deferred retirement keeps the replaced child attached through its command/done')
})

test('/fork does not release the submit FIFO before the source retirement completes', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-fork-fifo-retire-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  const header = (id: string) => ({ id, cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION })
  const source = fakeSession({ id: 'fifo-retire-source', header: header('fifo-retire-source'), events: sessionEvents('source answer') })
  const other = fakeSession({ id: 'fifo-retire-other', header: header('fifo-retire-other'), events: sessionEvents('other answer') })
  let releaseDrain!: () => void
  let signalDrainReached!: () => void
  const drainReached = new Promise<void>(resolve => { signalDrainReached = resolve })
  let drainCalls = 0
  const harness = makeHarness(home, [source, other], undefined, undefined, undefined, () => ({
    drainContinuableDescendants: async () => {
      drainCalls += 1
      if (drainCalls !== 1) return
      signalDrainReached()
      await new Promise<void>(resolve => { releaseDrain = resolve })
    },
    listDescendants: async () => [],
  }))
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const app = probe.apps.at(-1)
  assert.ok(app, 'the production runner must create a TuiApp')

  app.setDraft('/fork')
  ;(app as unknown as { submitDraft(): void }).submitDraft()
  const reached = await Promise.race([
    drainReached.then(() => true),
    new Promise<boolean>(resolve => { setTimeout(() => resolve(false), 3_000) }),
  ])
  try {
    assert.equal(reached, true, 'the /fork source retirement must reach its drain phase')
    const runsWhileGated = harness.commandSettlements.filter(entry => entry.phase === 'run').length
    // Durability is already satisfied: command/done landed before the drain gate.
    assert.deepEqual(harness.commandSettlements.filter(entry => entry.sessionId === source.id).map(entry => entry.phase), ['run', 'done'],
      'command/done must land before the source retirement completes')
    // The command must NOT have released the submit FIFO yet: a queued second
    // submission must stay pending until the retirement finishes.
    app.setDraft(`/resume ${other.id}`)
    ;(app as unknown as { submitDraft(): void }).submitDraft()
    await settle()
    assert.equal(harness.commandSettlements.filter(entry => entry.phase === 'run').length, runsWhileGated,
      'the submit FIFO must stay held until the source retirement completes')
  } finally {
    releaseDrain?.()
    await settle()
  }
  assert.ok(harness.retirementEvents.includes(`dispose:${source.id}`),
    'the source must be disposed once the held retirement completes')
})

test('/fork dispatches at admission without waiting for a busy source', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-fork-busy-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  let releaseCreate!: () => void
  let signalCreateStarted!: () => void
  const createStarted = new Promise<void>(resolve => { signalCreateStarted = resolve })
  const createGate = async (): Promise<void> => {
    signalCreateStarted()
    await new Promise<void>(resolve => { releaseCreate = resolve })
  }
  const source = fakeSession({
    id: 'fork-busy-source',
    header: { id: 'fork-busy-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('busy source answer'),
  })
  let sourceBusy = false
  let releaseSourceIdle!: () => void
  const sourceIdleGate = async (sessionId: string): Promise<void> => {
    if (sessionId === source.id && sourceBusy) {
      await new Promise<void>(resolve => { releaseSourceIdle = resolve })
    }
  }
  const harness = makeHarness(home, source, { provider: 'global', model: 'fallback' }, undefined, createGate, undefined, sourceIdleGate)
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  await settle()
  const idleBeforeFork = harness.retirementEvents.filter(event => event === `idle:${source.id}`).length
  sourceBusy = true
  const forkHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('fork')
  assert.ok(forkHandler, 'the real runner must register /fork')

  const forkPromise = forkHandler()
  await createStarted
  assert.equal(harness.retirementEvents.filter(event => event === `idle:${source.id}`).length, idleBeforeFork,
    'fork dispatch must not wait for the source Agent to become idle')
  releaseCreate()
  sourceBusy = false
  releaseSourceIdle?.()
  await forkPromise
  await settle()
  assert.equal(harness.createdSessions.length, 1)
})

test('/fork navigation supersession parks a Direct child for later claim', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-fork-superseded-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  let releaseCreate!: () => void
  let signalCreateStarted!: () => void
  const createStarted = new Promise<void>(resolve => { signalCreateStarted = resolve })
  const createGate = async (): Promise<void> => {
    signalCreateStarted()
    await new Promise<void>(resolve => { releaseCreate = resolve })
  }
  const source = fakeSession({
    id: 'fork-superseded-source',
    header: { id: 'fork-superseded-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('source answer'),
  })
  const target = fakeSession({
    id: 'fork-superseded-target',
    header: { id: 'fork-superseded-target', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('target answer'),
  })
  const harness = makeHarness(home, [source, target], { provider: 'global', model: 'fallback' }, undefined, createGate)
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const forkHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('fork')
  const resumeHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('resume')
  assert.ok(forkHandler, 'the real runner must register /fork')
  assert.ok(resumeHandler, 'the real runner must register /resume')

  const forkPromise = forkHandler()
  await createStarted
  const resume = resumeHandler as (invocation: { rawInput: string }) => unknown
  await resume({ rawInput: target.id })
  await settle()
  assert.ok(harness.retirementEvents.includes(`dispose:${source.id}`),
    'a newer navigation must commit without waiting for the pending Host fork')

  releaseCreate()
  await forkPromise
  await settle()
  const child = harness.createdSessions[0]
  assert.ok(child, 'the pending fork must still publish its child')
  assert.equal(harness.createdSessions.length, 1)
  // A superseded/parked child never became the visible navigation: the fork
  // returned `success` but must NOT announce itself as adopted. The assertion
  // is cumulative over every notify of this test, so it also proves the two
  // real `/resume` navigations never emitted the /fork notice.
  assert.ok(!probe.notices.some(notice => notice.includes('Forked to a new session')),
    `a superseded fork must not announce itself: ${probe.notices.join(', ')}`)

  const resumesBeforeClaim = harness.resumeSignals.length
  await resume({ rawInput: child.id })
  await settle()
  assert.equal(harness.resumeSignals.length, resumesBeforeClaim,
    'opening a parked child must claim its existing Direct owner, not resume a second writer')
  const mountedFiber = fiber
  assert.ok(mountedFiber)
  await mountedFiber.dispose()
  fiber = undefined
  await settle()
  assert.equal(harness.retirementEvents.filter(event => event === `dispose:${child.id}`).length, 1,
    'claiming a parked child must leave exactly one teardown owner')
})

test('/fork retires an unclaimed parked Direct owner during teardown', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-fork-parked-teardown-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  let signalCreateStarted!: () => void
  let releaseCreate!: () => void
  const createStarted = new Promise<void>(resolve => { signalCreateStarted = resolve })
  const createGate = async (): Promise<void> => {
    signalCreateStarted()
    await new Promise<void>(resolve => { releaseCreate = resolve })
  }
  const source = fakeSession({
    id: 'fork-parked-teardown-source',
    header: { id: 'fork-parked-teardown-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('source answer'),
  })
  const target = fakeSession({
    id: 'fork-parked-teardown-target',
    header: { id: 'fork-parked-teardown-target', cwd: home, createdAt: 1_700_000_000_001, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('target answer'),
  })
  const harness = makeHarness(home, [source, target], { provider: 'global', model: 'fallback' }, undefined, createGate)
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const forkHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('fork')
  const resumeHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('resume')
  assert.ok(forkHandler, 'the real runner must register /fork')
  assert.ok(resumeHandler, 'the real runner must register /resume')

  const forkPromise = forkHandler()
  await createStarted
  await (resumeHandler as (invocation: { rawInput: string }) => unknown)({ rawInput: target.id })
  await settle()
  const mountedFiber = fiber
  assert.ok(mountedFiber)
  const teardown = mountedFiber.dispose()
  releaseCreate()
  await Promise.all([forkPromise, teardown])
  fiber = undefined
  await settle()

  const child = harness.createdSessions[0]
  assert.ok(child, 'the superseded fork must publish before teardown drains its parked owner')
  assert.equal(harness.retirementEvents.filter(event => event === `dispose:${child.id}`).length, 1,
    'an unclaimed parked Direct owner must be disposed exactly once during teardown')
})

test("an unclaimed parked owner's dispose failure still warns the user (merged retirement durability)", async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-fork-parked-flush-warn-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  let signalCreateStarted!: () => void
  let releaseCreate!: () => void
  const createStarted = new Promise<void>(resolve => { signalCreateStarted = resolve })
  const createGate = async (): Promise<void> => {
    signalCreateStarted()
    await new Promise<void>(resolve => { releaseCreate = resolve })
  }
  const source = fakeSession({
    id: 'fork-parked-flush-source',
    header: { id: 'fork-parked-flush-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('source answer'),
  })
  const target = fakeSession({
    id: 'fork-parked-flush-target',
    header: { id: 'fork-parked-flush-target', cwd: home, createdAt: 1_700_000_000_001, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('target answer'),
  })
  const harness = makeHarness(home, [source, target], { provider: 'global', model: 'fallback' }, undefined, createGate)
  // The CURRENT owner's retirement stays CLEAN; only the parked fork child's
  // final close/drain fails. The parked owner is retired in SHUTDOWN mode —
  // durability is settled by AgentHandle.dispose, so the injected failure is
  // a REJECTING dispose (the harness keys it by session id and throws inside
  // the fake handle's dispose). The fork child is the only CREATED session in
  // this test, so failing every created child's dispose is exact.
  const originalCreate = (harness.agents as {
    create: (options: { sessionId: unknown }) => Promise<unknown>
  }).create.bind(harness.agents)
  ;(harness.agents as { create: (options: { sessionId: unknown }) => Promise<unknown> }).create = async (options) => {
    const result = await originalCreate(options as never)
    harness.disposeFailures.add(String(options.sessionId))
    return result
  }
  const stderrWrites: string[] = []
  const originalWrite = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: unknown) => {
    stderrWrites.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  life.defer(() => { process.stderr.write = originalWrite })

  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const forkHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('fork')
  const resumeHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('resume')
  assert.ok(forkHandler, 'the real runner must register /fork')
  assert.ok(resumeHandler, 'the real runner must register /resume')

  const forkPromise = forkHandler()
  await createStarted
  await (resumeHandler as (invocation: { rawInput: string }) => unknown)({ rawInput: target.id })
  await settle()
  const mountedFiber = fiber
  assert.ok(mountedFiber)
  const teardown = mountedFiber.dispose()
  releaseCreate()
  await settle()
  const child = harness.createdSessions.at(-1)
  assert.ok(child, 'the superseded fork must publish a child before teardown drains it')
  await Promise.all([forkPromise, teardown])
  fiber = undefined
  await settle()
  const output = stderrWrites.join('')
  assert.ok(output.includes('session close failed during retirement'),
    `the parked owner's durability failure must reach the user: ${JSON.stringify(output)}`)
  assert.ok(output.includes('durability could not be confirmed'),
    'the warning must state the unconfirmed durability')
})

test('/fork suppresses a delayed failure after navigation supersession', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-fork-failure-stale-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  let signalCreateStarted!: () => void
  let releaseFailure!: () => void
  const createStarted = new Promise<void>(resolve => { signalCreateStarted = resolve })
  const failure = new Promise<never>((_, reject) => { releaseFailure = () => reject(new Error('delayed fork failure')) })
  const createGate = async (): Promise<never> => {
    signalCreateStarted()
    return failure
  }
  const source = fakeSession({
    id: 'fork-failure-source',
    header: { id: 'fork-failure-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('source answer'),
  })
  const target = fakeSession({
    id: 'fork-failure-target',
    header: { id: 'fork-failure-target', cwd: home, createdAt: 1_700_000_000_001, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('target answer'),
  })
  const harness = makeHarness(home, [source, target], { provider: 'global', model: 'fallback' }, undefined, createGate)
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const forkHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('fork')
  const resumeHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('resume')
  assert.ok(forkHandler, 'the real runner must register /fork')
  assert.ok(resumeHandler, 'the real runner must register /resume')

  const forkPromise = forkHandler()
  await createStarted
  await (resumeHandler as (invocation: { rawInput: string }) => unknown)({ rawInput: target.id })
  await settle()
  releaseFailure()
  await forkPromise
  await settle()

  assert.equal(harness.createdSessions.length, 0, 'a failed fork must not publish a child')
  assert.ok(!probe.notices.some(notice => notice.includes('delayed fork failure')),
    `a stale fork failure must not notify the newer session: ${probe.notices.join(', ')}`)
})

test('/rewind rejects an A to B to A stale picker selection', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-rewind-aba-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  const userMessage = (id: string, text: string, seq: number): SessionEvent => event('user/message', {
    id: MessageId(id),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  } as never, seq)
  const source = fakeSession({
    id: 'rewind-aba-source',
    header: { id: 'rewind-aba-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: [
      event('turn/start', { turn: 0 }, 0),
      userMessage('rewind-aba-one', 'first', 1),
      event('turn/end', { turn: 0, reason: { kind: 'completed' } }, 2),
      event('turn/start', { turn: 1 }, 3),
      userMessage('rewind-aba-two', 'second', 4),
      event('turn/end', { turn: 1, reason: { kind: 'completed' } }, 5),
    ],
  })
  const target = fakeSession({
    id: 'rewind-aba-target',
    header: { id: 'rewind-aba-target', cwd: home, createdAt: 1_700_000_000_001, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('target answer'),
  })
  const harness = makeHarness(home, [source, target], { provider: 'global', model: 'fallback' })
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const rewindHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('rewind')
  const resumeHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('resume')
  assert.ok(rewindHandler, 'the real runner must register /rewind')
  assert.ok(resumeHandler, 'the real runner must register /resume')
  await rewindHandler()
  await settle()
  const app = probe.apps.at(-1)
  assert.ok(app, 'the production runner must mount a TUI for the rewind picker')

  await (resumeHandler as (invocation: { rawInput: string }) => unknown)({ rawInput: target.id })
  await settle()
  await (resumeHandler as (invocation: { rawInput: string }) => unknown)({ rawInput: source.id })
  await settle()
  ;(app as unknown as { tui: { handleTerminalInput(data: string): void } }).tui.handleTerminalInput('\r')
  await settle()

  assert.equal(harness.createdSessions.length, 0, 'A → B → A must not revive the old A picker row into a fork')
  assert.ok(probe.notices.some(notice => notice.includes('rewind cancelled')),
    `the stale A picker selection must be cancelled: ${probe.notices.join(', ')}`)
})

test('/rewind stale callback cannot invalidate an admitted A fork', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-rewind-stale-admitted-fork-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  let signalCreateStarted!: () => void
  let releaseCreate!: () => void
  const createStarted = new Promise<void>(resolve => { signalCreateStarted = resolve })
  const createGate = async (): Promise<void> => {
    signalCreateStarted()
    await new Promise<void>(resolve => { releaseCreate = resolve })
  }
  const userMessage = (id: string, text: string, seq: number): SessionEvent => event('user/message', {
    id: MessageId(id),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  } as never, seq)
  const source = fakeSession({
    id: 'rewind-stale-admitted-source',
    header: { id: 'rewind-stale-admitted-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: [
      event('turn/start', { turn: 0 }, 0),
      userMessage('rewind-stale-admitted-one', 'first', 1),
      event('turn/end', { turn: 0, reason: { kind: 'completed' } }, 2),
      event('turn/start', { turn: 1 }, 3),
      userMessage('rewind-stale-admitted-two', 'second', 4),
      event('turn/end', { turn: 1, reason: { kind: 'completed' } }, 5),
    ],
  })
  const target = fakeSession({
    id: 'rewind-stale-admitted-target',
    header: { id: 'rewind-stale-admitted-target', cwd: home, createdAt: 1_700_000_000_001, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('target answer'),
  })
  const harness = makeHarness(home, [source, target], { provider: 'global', model: 'fallback' }, undefined, createGate)
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const rewindHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('rewind')
  const resumeHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('resume')
  const forkHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('fork')
  assert.ok(rewindHandler, 'the real runner must register /rewind')
  assert.ok(resumeHandler, 'the real runner must register /resume')
  assert.ok(forkHandler, 'the real runner must register /fork')
  await rewindHandler()
  await settle()
  const app = probe.apps.at(-1)
  assert.ok(app, 'the production runner must mount a TUI for the rewind picker')

  await (resumeHandler as (invocation: { rawInput: string }) => unknown)({ rawInput: target.id })
  await settle()
  await (resumeHandler as (invocation: { rawInput: string }) => unknown)({ rawInput: source.id })
  await settle()

  const sourceDisposesBeforeFork = harness.retirementEvents.filter(event => event === `dispose:${source.id}`).length
  const forkPromise = forkHandler()
  await createStarted
  // This is the old picker callback, now stale. It must return before
  // consuming the epoch admitted by the legitimate /fork above.
  ;(app as unknown as { tui: { handleTerminalInput(data: string): void } }).tui.handleTerminalInput('\r')
  await settle()
  releaseCreate()
  await forkPromise
  await settle()

  assert.equal(harness.createdSessions.length, 1, 'the admitted /fork must still publish one child')
  assert.equal(harness.retirementEvents.filter(event => event === `dispose:${source.id}`).length, sourceDisposesBeforeFork + 1,
    'the admitted /fork must adopt and retire A rather than parking its child')
})

test('/rewind forwards the Host-owned fork anchor through the real picker callback', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-rewind-selection-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  const currentSelection = { provider: 'provider-b', model: 'model-b', reasoningEffort: 'max' }
  const withHumanPrompt = (text: string): SessionEvent[] => {
    const turn = sessionEvents(text)
    return [
      turn[0]!,
      event('user/message', {
        id: MessageId(`rewind-${text}`),
        role: 'user',
        content: [{ type: 'text', text: `prompt ${text}` }],
        source: { kind: 'user' },
      } as never, 1),
      ...turn.slice(1),
    ]
  }
  const firstTurn = withHumanPrompt('first answer')
  // PR4 §4: the second span carries turn 1 — the REAL Host invariant the
  // official turnOutline projection (and the Direct compat fold) relies on:
  // turn numbers are host-assigned and monotone. The legacy fixture reused
  // turn 0 for both spans, which the old full-log fold happened to tolerate
  // but a whole-log outline correctly collapses.
  const secondTurn = withHumanPrompt('second answer').map(event => ({
    ...event,
    seq: event.seq + firstTurn.length,
    time: event.time + firstTurn.length * 1000,
    ...('turn' in (event.data as Record<string, unknown>)
      ? { data: { ...(event.data as Record<string, unknown>), turn: 1 } }
      : {}),
  })) as unknown as SessionEvent[]
  const sourceEvents = resequence([
    modelEvent('model/selection', { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' }, 0),
    modelEvent('request/header', {
      header: { config: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' } },
    }, 1),
    ...firstTurn,
    ...secondTurn,
    // The current switch stands after the selected rewind cursor, so the
    // exact predecessor-turn cut must exclude it from the child.
    modelEvent('model/selection', currentSelection, firstTurn.length + secondTurn.length + 2),
  ])
  const source: FakeSession = fakeSession({
    id: 'rewind-selection-source',
    header: { id: 'rewind-selection-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: sourceEvents,
  })
  const harness = makeHarness(home, source, { provider: 'global', model: 'fallback', reasoningEffort: 'low' })
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const rewindHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('rewind')
  assert.ok(rewindHandler, 'the real runner must register /rewind')
  await rewindHandler()
  await settle()
  const app = probe.apps.at(-1)
  assert.ok(app, 'the real runner must mount a TUI for the rewind picker')
  ;(app as unknown as { tui: { handleTerminalInput(data: string): void } }).tui.handleTerminalInput('\r')
  await settle()

  const child = harness.createdSessions[0]!
  const inheritedPrefix = sourceEvents.slice(0, 2 + firstTurn.length)
  assert.deepEqual(harness.createInheritedEventCounts, [inheritedPrefix.length])
  assert.deepEqual(child.snapshotEvents().slice(0, inheritedPrefix.length), inheritedPrefix,
    'rewind keeps the exact historical prefix')
  assert.deepEqual(source.snapshotEvents(), sourceEvents, 'rewind does not mutate the source log')
  assert.equal((child.snapshotEvents()[inheritedPrefix.length] as unknown as { type?: unknown } | undefined)?.type,
    'session/end-seed',
    'the child-owned end-seed marker — never the source current-selection event — sits at the exact cut')
  const childSelections = child.snapshotEvents().filter(event => (event as unknown as { type?: unknown }).type === 'model/selection')
  assert.deepEqual((childSelections.at(-1) as unknown as { data?: unknown } | undefined)?.data, {
    provider: 'provider-a', model: 'model-a', reasoningEffort: 'high',
  }, 'rewind preserves the historical A selection')
})

test('/rewind surfaces a current Host fork rejection', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-rewind-rejection-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  const userMessage = (id: string, text: string, seq: number): SessionEvent => event('user/message', {
    id: MessageId(id),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  } as never, seq)
  const source = fakeSession({
    id: 'rewind-rejection-source',
    header: { id: 'rewind-rejection-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: resequence([
      event('turn/start', { turn: 0 }, 0),
      userMessage('rewind-rejection-one', 'first prompt', 1),
      event('turn/end', { turn: 0, reason: { kind: 'completed' } }, 2),
      event('turn/start', { turn: 1 }, 3),
      userMessage('rewind-rejection-two', 'second prompt', 4),
      event('turn/end', { turn: 1, reason: { kind: 'completed' } }, 5),
    ]),
  })
  const harness = makeHarness(home, source, { provider: 'global', model: 'fallback' }, undefined, async () => {
    throw new Error('fork refused by Host')
  })
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const rewindHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('rewind')
  assert.ok(rewindHandler, 'the real runner must register /rewind')
  await rewindHandler()
  await settle()
  const app = probe.apps.at(-1)
  assert.ok(app, 'the production runner must mount a TUI for the rewind picker')
  ;(app as unknown as { tui: { handleTerminalInput(data: string): void } }).tui.handleTerminalInput('\r')
  await settle()

  assert.equal(harness.createdSessions.length, 0, 'a rejected Host fork must not publish a child')
  assert.ok(probe.notices.some(notice => notice.includes('fork refused by Host')),
    `the current rewind failure must remain visible: ${probe.notices.join(', ')}`)
})

test('/fork inherits the source-only reasoning-effort change standing inside the completed prefix', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-fork-selection-effort-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  const currentSelection = { provider: 'provider-b', model: 'model-b', reasoningEffort: 'max' }
  const sourceEvents = resequence([
    modelEvent('model/selection', { provider: 'provider-b', model: 'model-b', reasoningEffort: 'high' }, 0),
    modelEvent('request/header', {
      header: { config: { provider: 'provider-b', model: 'model-b', reasoningEffort: 'high' } },
    }, 1),
    ...sessionEvents('source answer'),
    modelEvent('model/selection', currentSelection, 6),
  ])
  const source: FakeSession = fakeSession({
    id: 'fork-selection-effort-source',
    header: { id: 'fork-selection-effort-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: sourceEvents,
  })
  const harness = makeHarness(home, source, { provider: 'global', model: 'fallback', reasoningEffort: 'low' })
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const forkHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('fork')
  assert.ok(forkHandler, 'the real runner must register /fork')
  await forkHandler()
  await settle()

  const child = harness.createdSessions[0]!
  assert.deepEqual(harness.createInheritedEventCounts, [9],
    'the alpha.2 completed prefix extends through the trailing source-only effort change')
  assert.equal((child.snapshotEvents()[9] as unknown as { type?: unknown } | undefined)?.type, 'session/end-seed',
    'the child-owned end-seed marker sits at the inherited cut')
  assert.deepEqual(foldPendingModelSelection(child.snapshotEvents()).lastUsed, {
    provider: 'provider-b', model: 'model-b', reasoningEffort: 'high',
  }, 'the child preserves the historical reasoning effort as the consumed selection')
  assert.deepEqual(foldPendingModelSelection(child.snapshotEvents()).pending, currentSelection,
    'the source-only effort change stays a pending intent inside the child prefix')
})

test('/fork avoids a duplicate selection when the inherited prefix already matches', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-fork-selection-same-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  const selection = { provider: 'provider-b', model: 'model-b', reasoningEffort: 'max' }
  const source: FakeSession = fakeSession({
    id: 'fork-selection-same-source',
    header: { id: 'fork-selection-same-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: resequence([
      modelEvent('model/selection', selection, 0),
      modelEvent('request/header', { header: { config: selection } }, 1),
      ...sessionEvents('source answer'),
    ]),
  })
  const harness = makeHarness(home, source, { provider: 'global', model: 'fallback', reasoningEffort: 'low' })
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const forkHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('fork')
  assert.ok(forkHandler, 'the real runner must register /fork')
  await forkHandler()
  await settle()

  const childSelections = harness.createdSessions[0]!.snapshotEvents().filter(event => (event as unknown as { type?: unknown }).type === 'model/selection')
  assert.deepEqual(childSelections.map(event => (event as unknown as { data: unknown }).data), [selection],
    'matching inherited state must not append a redundant child selection')
})

test('positive control: a rewind LOAD failure whose picker identity is still current is shown', async (t) => {
  // §3C-4: a throw from the PRE-ADMISSION region (here the `loadThrough` read)
  // belongs to the picker identity, and while that identity is current the
  // failure must be reported truthfully.
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-rewind-load-ok-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })
  const source = fakeSession({
    id: 'rewind-load-ok',
    header: { id: 'rewind-load-ok', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: [
      event('turn/start', { turn: 0 }, 0),
      event('user/message', { id: MessageId('load-ok-1'), role: 'user', content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } } as never, 1),
      event('turn/end', { turn: 0, reason: { kind: 'completed' } }, 2),
      event('turn/start', { turn: 1 }, 3),
      event('user/message', { id: MessageId('load-ok-2'), role: 'user', content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } } as never, 4),
      event('turn/end', { turn: 1, reason: { kind: 'completed' } }, 5),
    ],
  })
  const harness = makeHarness(home, source, { provider: 'global', model: 'fallback' })
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const rewindHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('rewind')
  assert.ok(rewindHandler, 'the real runner must register /rewind')
  await rewindHandler()
  await settle()
  const app = probe.apps.at(-1)
  assert.ok(app, 'the production runner must mount a TuiApp for the rewind picker')
  // The picker is OPEN (its outline already read). Now the SELECTION's detail
  // read fails: the §3C-4 pre-admission throw path.
  const original = source.snapshotEvents
  life.defer(() => { source.snapshotEvents = original })
  source.snapshotEvents = () => { throw new Error('rewind load failed (fixture)') }
  ;(app as unknown as { tui: { handleTerminalInput(data: string): void } }).tui.handleTerminalInput('\x1b[B')
  ;(app as unknown as { tui: { handleTerminalInput(data: string): void } }).tui.handleTerminalInput('\r')
  const until = async (predicate: () => boolean, timeoutMs: number): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) return true
      await new Promise<void>(resolve => setTimeout(resolve, 25))
    }
    return predicate()
  }
  assert.equal(await until(() => probe.notices.some(notice => notice.includes('rewind load failed (fixture)')), 8_000), true,
    `a current pre-admission load failure must be shown: ${probe.notices.join(', ')}`)
})

test('a rewind settling after an EXTERNAL navigation never notifies the replacement surface (mounted stale negative)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-rewind-stale-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  // TWO persisted sessions: the rewind SOURCE and an independent switch
  // target B (a distinct full-id match for the /resume direct path).
  const source = fakeSession({
    id: 'rewind-stale-source',
    header: { id: 'rewind-stale-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: [
      event('turn/start', { turn: 0 }, 0),
      event('user/message', {
        id: MessageId('rewind-stale-one'),
        role: 'user',
        content: [{ type: 'text', text: 'first' }],
        source: { kind: 'user' },
      } as never, 1),
      event('turn/end', { turn: 0, reason: { kind: 'completed' } }, 2),
      event('turn/start', { turn: 1 }, 3),
      event('user/message', {
        id: MessageId('rewind-stale-two'),
        role: 'user',
        content: [{ type: 'text', text: 'second' }],
        source: { kind: 'user' },
      } as never, 4),
      event('turn/end', { turn: 1, reason: { kind: 'completed' } }, 5),
    ],
  })
  const targetB = fakeSession({
    id: 'rewind-stale-target-b',
    header: { id: 'rewind-stale-target-b', cwd: home, createdAt: 1_700_000_000_001, version: SESSION_FORMAT_VERSION },
    events: [
      event('turn/start', { turn: 0 }, 0),
      event('user/message', {
        id: MessageId('rewind-stale-b-one'),
        role: 'user',
        content: [{ type: 'text', text: 'session b content' }],
        source: { kind: 'user' },
      } as never, 1),
      event('turn/end', { turn: 0, reason: { kind: 'completed' } }, 2),
    ],
  })

  let releaseDrain: (() => void) | undefined
  let signalDrainReached!: () => void
  const drainReached = new Promise<void>(resolve => { signalDrainReached = resolve })
  // The held drain MUST have a fallback release: any failing assertion above the
  // in-body release would otherwise leave the gate parked and turn a plain
  // failure into a teardown HANG (the harness's own cleanup, registered earlier,
  // awaits the parked execution first — a later after-hook is too late).
  life.defer(() => { releaseDrain?.() })
  let drainCalls = 0
  const harness = makeHarness(home, [source, targetB], { provider: 'global', model: 'fallback' }, undefined, undefined, () => ({
    drainContinuableDescendants: async () => {
      drainCalls += 1
      if (drainCalls !== 1) return
      signalDrainReached()
      await new Promise<void>(resolve => { releaseDrain = resolve })
    },
    listDescendants: async () => [],
  }))
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })

  // Start the rewind: the real /rewind opens the picker; Enter selects the
  // older turn. The fork adopts, and the source-retirement drain PARKS —
  // the adoption commit has happened (the identity was minted) but the
  // final settlement has NOT.
  const rewindHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('rewind')
  assert.ok(rewindHandler, 'the real runner must register /rewind')
  await rewindHandler()
  await settle()
  const app = probe.apps.at(-1)
  assert.ok(app, 'the production runner must mount a TuiApp for the rewind picker')
  ;(app as unknown as { tui: { handleTerminalInput(data: string): void } }).tui.handleTerminalInput('\x1b[B')
  ;(app as unknown as { tui: { handleTerminalInput(data: string): void } }).tui.handleTerminalInput('\r')
  const reachedDrain = await Promise.race([
    drainReached.then(() => true),
    new Promise<boolean>(resolve => { setTimeout(() => resolve(false), 5_000) }),
  ])
  assert.equal(reachedDrain, true, 'the rewind fork must reach (and park in) the source-retirement drain phase after the adoption commit')

  // ── The EXTERNAL NAVIGATION inside the parked window ─────────────────────
  // A REAL `/resume <B>` submit through the mounted editor. The navigation
  // epoch advances SYNCHRONOUSLY at the entry (`switchSession` bumps BEFORE it
  // enters the transition gate), while the switch itself queues behind the
  // rewind's held gate. That is the production entry the stale fence exists for
  // — and because the drain is still parked, the rewind's own settlement cannot
  // have run yet.
  const submit = app as unknown as { setDraft(text: string): void; submitDraft(): void }
  submit.setDraft('/resume rewind-stale-target-b')
  submit.submitDraft()
  // Give the submitted /resume its bounded chance to reach `switchSession`
  // INSIDE the parked window: the picker resolves the direct-match listing
  // asynchronously, and only then does the synchronous pre-gate
  // `bumpNavigationEpoch()` run. (The switch itself cannot commit yet — it
  // queues behind the rewind's held gate.) This wait only PLACES the external
  // navigation inside the window; it is never the evidence — the post-release
  // facts below fail loudly if the navigation did not make it there.
  const deadline = Date.now() + 700
  while (Date.now() < deadline && !probe.notices.some(notice => notice.includes('rewound to turn'))) {
    await new Promise<void>(resolve => setTimeout(resolve, 25))
  }

  // Release the drain: the old rewind's post-commit tail runs, and its
  // settlement publishes (or is fenced) now.
  releaseDrain?.()

  // POSITIVE liveness facts BEFORE the negative assertion, so "no toast" can
  // never be satisfied vacuously by an operation that never got there:
  //  (a) the rewind's settlement really reached its end — its source owner was
  //      retired exactly once (the post-commit tail's own effect);
  //  (b) the external navigation really executed — B's authoritative switch
  //      ran (it was queued behind the same gate, so this completes here too).
  const until = async (predicate: () => boolean, timeoutMs: number): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) return true
      await new Promise<void>(resolve => setTimeout(resolve, 25))
    }
    return predicate()
  }
  assert.equal(await until(() =>
    harness.retirementEvents.filter(entry => entry === `dispose:${source.id}`).length === 1, 10_000), true,
    'the rewind settlement really ran: its source owner was retired EXACTLY once')
  // `resumeSessionIds` only records that `agents.resume` was ENTERED (the fake
  // pushes before the handle/setup/return, and even before a resumeError throw),
  // so it cannot prove the switch. B's authoritative appearance is its
  // transcript: the surface installs it only once the switch really committed.
  assert.equal(await until(() =>
    (probe.capturedMessages ?? []).some(row => JSON.stringify(row).includes('session b content')), 10_000), true,
    'the external /resume really switched the surface to B (its transcript is installed)')
  await settle()

  // The paired positive control is the sibling test above ("a rewind-picker fork
  // awaits source retirement before its handoff completes"): the SAME park with
  // NO external navigation DOES publish "rewound to turn N". Together the two
  // prove the toast is suppressed by the superseded operation-owned identity,
  // not by the settlement never happening.
    assert.ok(!probe.notices.some(notice => notice.includes('rewound to turn')),
    `the stale rewind settlement must not notify the replacement surface: ${probe.notices.join(', ')}`)
})


test('a cancellation detected at N+2 is suppressed once navigation advances to N+3 (consumer-level fence)', async (t) => {
  // The structured-error contract: the error's OWN notificationNavigation
  // (the live identity at detection) decides publishability. This locks the
  // consumer gate directly — the mounted A→B→A positive (above) proves the
  // N+2-still-current case; this sibling proves the N+3 advance suppresses.
  const published: string[] = []
  let live: { sessionId: string | undefined; navigationEpoch: number } = { sessionId: 'a', navigationEpoch: 2 }
  const isCurrent = (identity: { sessionId: string | undefined; navigationEpoch: number }): boolean =>
    identity.sessionId === live.sessionId && identity.navigationEpoch === live.navigationEpoch
  // The presentation's error gate, verbatim semantics:
  //   fence = outcome.notificationNavigation ?? pickerIdentity
  //   if (!isNavigationCurrent(fence)) return
  //   notify(...)
  const settleError = (outcome: { notificationNavigation?: typeof live; text: string }): void => {
    const fence = outcome.notificationNavigation ?? { sessionId: 'a', navigationEpoch: 0 }
    if (!isCurrent(fence)) return
    published.push(outcome.text)
  }
  // The cancellation detected at A/N+2 (what forkSession returns for the
  // A→B→A stale picker), and the refusal detected inside the claim.
  const cancellationAt2 = { text: 'session changed — rewind cancelled', notificationNavigation: { sessionId: 'a', navigationEpoch: 2 } }
  settleError(cancellationAt2)
  assert.deepEqual(published, ['session changed — rewind cancelled'],
    'the cancellation is publishable while A/N+2 is still current')
  // A later N+3 advance: the SAME cancellation outcome (had it settled
  // later) is suppressed.
  live = { sessionId: 'a', navigationEpoch: 3 }
  settleError(cancellationAt2)
  assert.deepEqual(published, ['session changed — rewind cancelled'],
    'the N+2 cancellation is suppressed once navigation advanced to N+3')

  // Case 2 of the four-case contract: an admitted Host REJECTION (fence =
  // the ADMISSION identity N+1) publishes while N+1 is current, and is
  // suppressed by a later N+2 advance.
  const rejectAtClaim = { text: 'fork refused by Host (gateway/internal)', notificationNavigation: { sessionId: 'a', navigationEpoch: 1 } }
  const publishedReject: string[] = []
  const settle = (outcome: { text: string; notificationNavigation: { sessionId: string; navigationEpoch: number } }): void => {
    if (!isCurrent(outcome.notificationNavigation)) return
    publishedReject.push(outcome.text)
  }
  live = { sessionId: 'a', navigationEpoch: 1 }
  settle(rejectAtClaim)
  assert.deepEqual(publishedReject, ['fork refused by Host (gateway/internal)'],
    'an admitted rejection publishes while its CLAIM identity is current')
  live = { sessionId: 'a', navigationEpoch: 2 }
  settle(rejectAtClaim)
  assert.deepEqual(publishedReject, ['fork refused by Host (gateway/internal)'],
    'the same rejection is suppressed after a later navigation advance (N+2)')
  void t
})

// ── PR3-B B3 (finding C): an answerable Question under a REAL transition ────
//
// These witnesses boot the REAL composition root (`mountRunner` →
// `applyRunner` → `startRunner`, TSP opt-in over the scripted pane) and drive
// the REAL registered `/new`, `/fork` and `/resume` commands: the
// `SessionTransitionGate`, the session core, the owner mapping and the owner
// retirement (cancel → idle → drain → flush → dispose) are the production
// ones, and so is every currentness read they drive.
//
// The HOST BACKEND behind them is the suite's existing one-sided stand-in
// (`test/support/runner-harness.ts`): `fakeSession` (the in-memory Session log +
// header) and `fakeAgent` (status/whenIdle/cancel/followup/steer, with the
// `whenIdleGate` busy window this section uses), driven through the fake
// `persistence` / `sessionQuery` / `agents` / `sessions` / `agentDefaultModel` /
// `llm` / `commands` services the composition root resolves. On top of that this
// section installs the official interaction plane (`userQuestions` +
// `sessionProjections`) through the same Cordis provide path. Nothing here
// substitutes a session id, an owner, a publication or a retirement fact: the
// assertions read the pane WIRE (the `layer`/`dock` ops the real renderer
// committed) and the harness's real retirement log.

/** One official question payload the witnesses ask. */
interface B3Question {
  readonly id: string
  readonly question: string
  readonly options?: readonly { readonly label: string }[]
}

/** The one-sided official Host plane (see the section comment). */
interface B3HostPlane {
  readonly services: { readonly userQuestions: unknown; readonly sessionProjections: unknown }
  /**
   * Deliver one LIVE official request through the official waterfall (the Agent
   * is the dispatch scope, exactly like `UserQuestionService.ask`) and return
   * the answer promise the Host's tool call awaits.
   */
  ask(agent: unknown, sessionId: string, callId: string, questions: readonly B3Question[], signal: AbortSignal): Promise<unknown>
  /** Seed one CONTINUED call into the durable projection (the cold shape). */
  seedContinued(sessionId: string, callId: string, questions: readonly B3Question[]): void
  /** Fire the projection change subscription for one unit. */
  changed(sessionId: string, key: 'userQuestions' | 'inbox'): void
  /** The late answers the Host's own sink accepted. */
  readonly answers: readonly { readonly callId: string; readonly answer: unknown }[]
  /**
   * Every official projection read the port performed, by session id and unit
   * (external review P2-C): the commit-time withdrawal must produce NONE.
   */
  readonly projectionReads: readonly { readonly id: string; readonly key: string }[]
  /** Arm a THROW for one session id's projection reads (the commit-window probe). */
  failProjectionFor: string | undefined
  /** How many armed reads actually fired (must stay 0 for a state-only commit). */
  readonly projectionFailures: { value: number }
}

function b3HostPlane(
  waterfall: (agent: unknown, name: string, payload: unknown, fallback: () => Promise<unknown>) => Promise<unknown>,
): B3HostPlane {
  const states = new Map<string, { questions: { active: unknown[]; settled: unknown[] } }>()
  const callSessions = new Map<string, string>()
  const listeners = new Set<(session: unknown, key: string) => void>()
  const answers: { callId: string; answer: unknown }[] = []
  const projectionReads: { id: string; key: string }[] = []
  const projectionFailures = { value: 0 }
  const stateOf = (sessionId: string): { questions: { active: unknown[]; settled: unknown[] } } => {
    const existing = states.get(sessionId)
    if (existing !== undefined) return existing
    const created = { questions: { active: [] as unknown[], settled: [] as unknown[] } }
    states.set(sessionId, created)
    return created
  }
  const plane: B3HostPlane = {
    services: {
      userQuestions: {
        // These witnesses never claim a timed wait (the B3 L6 F6.1 suite owns
        // the claim/countdown semantics): a silent no-op here would fabricate a
        // Host wait, so the call fails loudly instead.
        attachWait: () => { throw new Error('the B3 navigation Host plane never claims a timed wait') },
        answer: (_agent: unknown, callId: string, answer: unknown) => {
          answers.push({ callId, answer })
          const sessionId = callSessions.get(callId)
          if (sessionId !== undefined) {
            stateOf(sessionId).questions.settled.push({
              callId,
              answers: (answer as { readonly answers: unknown }).answers,
            })
          }
          return true
        },
      },
      sessionProjections: {
        stateOf: (session: unknown, key: string) => {
          const id = (session as { readonly id?: unknown } | undefined)?.id
          if (typeof id !== 'string') return undefined
          projectionReads.push({ id, key })
          if (plane.failProjectionFor === id) {
            projectionFailures.value += 1
            throw new Error(`the armed projection read fired for ${id}`)
          }
          // The Inbox unit carries no queued `user-question-reply` in these
          // witnesses: the queued-reply fact has its own L6 coverage.
          if (key === 'inbox') return { 'next-step': [], 'next-turn': [] }
          if (key !== 'userQuestions') return undefined
          return stateOf(id)
        },
        onChanged: (listener: (session: unknown, key: string) => void) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      },
    },
    ask(agent, sessionId, callId, questions, signal) {
      callSessions.set(callId, sessionId)
      return waterfall(agent, 'user-questions/request', {
        agent,
        wait: { callId, timed: false },
        questions,
        signal,
      }, () => Promise.reject(new Error('no user-questions answerer accepted the request')))
    },
    seedContinued(sessionId, callId, questions) {
      callSessions.set(callId, sessionId)
      stateOf(sessionId).questions.active.push({ callId, questions, state: 'continued' })
    },
    changed(sessionId, key) {
      for (const listener of [...listeners]) listener({ id: sessionId }, key)
    },
    answers,
    projectionReads,
    failProjectionFor: undefined,
    projectionFailures,
  }
  return plane
}

/** The Cordis plane as the official `provide`/`emit` surface. */
function ctxOf(context: Context): B3CordisPlane & { provide(name: string, value: unknown): void } {
  return context as unknown as B3CordisPlane & { provide(name: string, value: unknown): void }
}

/** The Cordis plane the witnesses drive (the official event/waterfall API). */
interface B3CordisPlane {
  get(name: string): unknown
  emit(name: string, ...args: unknown[]): void
  waterfall(agent: unknown, name: string, payload: unknown, fallback: () => Promise<unknown>): Promise<unknown>
  /**
   * Register one official waterfall listener. `prepend` puts it BEFORE the
   * registered answerers, which is how a witness models a legal upstream
   * middleware that awaits before calling `next`.
   */
  on(name: string, listener: (...args: unknown[]) => unknown, options?: { readonly prepend?: boolean }): unknown
}

/** Boot the REAL runner with the TSP opt-in plus the official Host plane. */
async function bootB3Tsp(options: {
  readonly life: import('../support/temp-lifecycle.ts').TestLifecycle
  readonly home: string
  /** The standing sessions the Direct harness owns. */
  readonly standing: FakeSession | readonly FakeSession[]
  /** The session the runner RESUMES at startup. */
  readonly resume: string
  /** The Direct Agent's busy window, per session (see `ownTspBoot`). */
  readonly idleGates?: Map<string, Promise<void>>
  /** The raw idle gate (see `ownTspBoot`); it wins over `idleGates` when given. */
  readonly whenIdleGate?: (sessionId: string) => Promise<void>
  /** The Host session-create gate (see `ownTspBoot`): the opening-window hold. */
  readonly createGate?: () => Promise<unknown>
}): Promise<{ owned: OwnedTspRunner; plane: B3HostPlane; harness: RunnerHarness; ctx: B3CordisPlane }> {
  let plane: B3HostPlane | undefined
  let cordis: B3CordisPlane | undefined
  const owned = await ownTspBoot({
    life: options.life,
    home: options.home,
    logFile: join(options.home, 'diag.log'),
    session: options.standing as never,
    resumeId: options.resume,
    ...options.whenIdleGate !== undefined
      ? { whenIdleGate: options.whenIdleGate }
      : options.idleGates === undefined
        ? {}
        : { whenIdleGate: (sessionId: string) => options.idleGates?.get(sessionId) ?? Promise.resolve() },
    ...options.createGate === undefined ? {} : { createGate: options.createGate },
    provide: rawCtx => {
      const ctx = rawCtx as unknown as B3CordisPlane
      cordis = ctx
      plane = b3HostPlane((agent, name, payload, fallback) => ctx.waterfall(agent, name, payload, fallback))
      rawCtx.provide('userQuestions', plane.services.userQuestions)
      rawCtx.provide('sessionProjections', plane.services.sessionProjections)
    },
  })
  assert.ok(plane !== undefined && cordis !== undefined, 'the Host plane must be provided before the boot')
  return { owned, plane, harness: owned.harness as unknown as RunnerHarness, ctx: cordis }
}

/** The harness's REGISTERED command handler (the production command entry). */
function commandOf(owned: OwnedTspRunner, name: string): (...args: never[]) => unknown {
  const commands = (owned.harness as unknown as RunnerHarness).commands as {
    handler(name: string): ((...args: never[]) => unknown) | undefined
  }
  const handler = commands.handler(name)
  assert.ok(handler !== undefined, `the real runner must register /${name}`)
  return handler
}

/** The live `layer.modal-*` ids after replaying `frames` in order. */
function liveLayerModals(frames: readonly TspWireFrame[]): string[] {
  const live = new Set<string>()
  for (const frame of frames) {
    for (const op of frame.ops) {
      if (op[0] === 'add' && /^layer\.modal-\d+$/u.test(op[1])) live.add(op[1])
      else if (op[0] === 'del' && /^layer\.modal-\d+$/u.test(op[1])) live.delete(op[1])
    }
  }
  return [...live]
}

/** Whether the pane's CURRENT frame owns the dock's continued-Question line. */
function attentionLineLive(frames: readonly TspWireFrame[]): boolean {
  let live = false
  for (const frame of frames) {
    for (const op of frame.ops) {
      if (op[0] === 'add' && op[1] === 'dock.question-attention') live = true
      else if (op[0] === 'del' && op[1] === 'dock.question-attention') live = false
    }
  }
  return live
}

/** The live dock-notice texts of the pane's CURRENT frame (wire-read, not
 *  renderer state: a notice the next hydrate cleared is gone from the fold). */
function liveDockNotices(pane: TspPane): string[] {
  return wireNodes(pane)
    .filter(node => node.id.startsWith('dock.notice-'))
    .map(node => String(node.p.text ?? ''))
}

/**
 * The projection scope the pane presents RIGHT NOW (`s3`), or `undefined` while
 * Main holds the hydration frame or a subject that paints no scoped row.
 *
 * AUTHORITY: `src/tui/tsp/session.ts` accepts an incoming subject in ONE commit
 * that both lifts the hydration fence (`hydrating = false`) and re-keys every
 * transcript node under a fresh `s<epoch>-` prefix. So "the live wire presents a
 * different scope" IS "this subject became the presented main subject" — the
 * presentation fact the retired Dock welcome line was waited on. It names the
 * SUBJECT, never a Session id; the id authority stays the Host side
 * (`harness.createdSessions`, the real `agents.create` argument).
 */
function presentedScope(pane: TspPane): string | undefined {
  for (const node of wireNodes(pane)) {
    const match = /main\.(s\d+)-/u.exec(node.id)
    if (match !== null) return match[1]
  }
  return undefined
}

/** Whether the live Main is the hydration frame: a switch is in flight and its
 *  subject has NOT committed yet. */
function hydrationPending(pane: TspPane): boolean {
  return wireNodes(pane).some(node => node.id === 'main.loading')
}

/** The text the presented Main carries: the live scoped transcript rows, i.e.
 *  the subject's OWN folded history as the client really sees it. */
function presentedMainText(pane: TspPane): string {
  return wireNodes(pane)
    .filter(node => /^main\.s\d+/u.test(node.id))
    .map(node => (typeof node.p.text === 'string' ? node.p.text : ''))
    .join('\n')
}

/** Whether the wire has presented a subject OTHER than `retiredScope` (the
 *  hydration frame never counts: the switch has not committed in it). */
function replacementPresented(pane: TspPane, retiredScope: string | undefined): boolean {
  if (hydrationPending(pane)) return false
  const scope = presentedScope(pane)
  return scope !== undefined && scope !== retiredScope
}

/** Every projection scope the wire EVER presented a Main row for, in order. The
 *  frames are replayed into the LIVE node set (the shipped fold) because an
 *  `add` op carries its subtree nested, so a top-level op scan would miss the
 *  rows the first frame painted. A subject that was never presented never
 *  appears here — the negative the retired `DSH session <id>` line used to give. */
function presentedScopes(pane: TspPane): string[] {
  const frames = pane.frames()
  const seen: string[] = []
  for (let index = 0; index < frames.length; index += 1) {
    for (const node of foldWireNodes(frames.slice(0, index + 1))) {
      const match = /^main\.(s\d+)-/u.exec(node.id)
      if (match !== null && seen.at(-1) !== match[1]) seen.push(match[1])
    }
  }
  return seen
}

/**
 * Wait until the presented Main really carries `marker` — the subject's OWN
 * folded content, not a status line about it — and return the projection scope
 * it was painted under, for the later replacement witness.
 */
async function waitUntilMainPresents(pane: TspPane, marker: string, timeoutMs = 15_000): Promise<string> {
  let scope: string | undefined
  await waitUntil(`the Main to present ${JSON.stringify(marker)}`, () => {
    if (!presentedMainText(pane).includes(marker)) return false
    scope = presentedScope(pane)
    return scope !== undefined
  }, timeoutMs)
  return scope!
}

/**
 * Wait until the pane presents a subject OTHER than `retiredScope` — the
 * replacement's own publication — and return its scope.
 */
async function waitUntilReplacementPresented(
  pane: TspPane,
  retiredScope: string | undefined,
  label: string,
  timeoutMs = 15_000,
): Promise<string> {
  let scope: string | undefined
  await waitUntil(label, () => {
    if (!replacementPresented(pane, retiredScope)) return false
    scope = presentedScope(pane)
    return scope !== undefined
  }, timeoutMs)
  return scope!
}

/**
 * The live `layer.modal-*` ids at the FIRST frame that presents a subject other
 * than `retiredScope` — the replacement's own publication frame. `undefined`
 * when that frame never came, so a publication that never happened can never
 * satisfy the assertion. This is the frame marker the retired
 * `DSH session <id>` text used to give, taken now from the wire's own commit.
 * Each candidate state is the shipped fold of the frames up to that point, so a
 * row a later frame retired cannot satisfy it and a subtree delivered nested
 * still counts as presented.
 */
function liveLayerModalsAtReplacement(
  frames: readonly TspWireFrame[],
  retiredScope: string | undefined,
): string[] | undefined {
  for (let index = 0; index < frames.length; index += 1) {
    const live = foldWireNodes(frames.slice(0, index + 1))
    const mainIds = live.filter(node => node.id.startsWith('main.')).map(node => node.id)
    // The hydration frame is not a commit: the outgoing subject is already gone
    // and the incoming one has not been presented yet.
    if (mainIds.includes('main.loading')) continue
    if (!mainIds.some(id => /^main\.s\d+-/u.test(id) && !id.startsWith(`main.${retiredScope}-`))) continue
    return live.map(node => node.id).filter(id => /^layer\.modal-\d+$/u.test(id))
  }
  return undefined
}

/** The recorded outcome of one Host tool call (never a bare rejection). */
type B3RequestOutcome =
  | { readonly kind: 'answered'; readonly answer: unknown }
  | { readonly kind: 'rejected'; readonly error: unknown }

function outcomeOf(pending: Promise<unknown>): Promise<B3RequestOutcome> {
  return pending.then(
    answer => ({ kind: 'answered' as const, answer }),
    error => ({ kind: 'rejected' as const, error }),
  )
}

/** One live question payload the witnesses ask. */
const B3_QUESTION: readonly B3Question[] = [
  { id: 'q-c', question: 'Which target?', options: [{ label: 'alpha' }, { label: 'beta' }] },
]

test('the real /new stops a LIVE Question owner instead of parking until it is answered', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-b3-c-new-')
  const sessionA = fakeSession({
    id: 'b3-c-new-a',
    header: { id: 'b3-c-new-a', cwd: home, createdAt: 0, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('A standing state'),
  })
  // The Direct Agent's busy window is the HOST's own fact: an unanswered
  // question keeps the tool call open, so the Agent is not idle until that
  // request really settles. The test never releases the gate by hand.
  const idleGates = new Map<string, Promise<void>>()
  const releaseIdle = new Map<string, () => void>()
  const { owned, plane, harness } = await bootB3Tsp({ life, home, standing: sessionA, resume: sessionA.id, idleGates })
  const abort = new AbortController()
  try {
    // A is the presented main subject: the wire really paints A's OWN folded
    // history, and the scope it was painted under is the marker every later
    // replacement is measured against.
    const scopeA = await waitUntilMainPresents(owned.pane, 'A standing state')
    idleGates.set(sessionA.id, new Promise<void>(resolve => { releaseIdle.set(sessionA.id, resolve) }))
    // A held gate always has a fallback release: a failure path must never park
    // the Agent's `whenIdle` on a promise nobody resolves.
    life.defer(() => { releaseIdle.get(sessionA.id)?.() })
    // The Host's own tool call: the busy gate ends with the request, and the
    // outcome is recorded (never a bare rejection that could mask a later
    // assertion failure as an unhandled rejection).
    const delivered = outcomeOf(plane.ask(
      liveAgentOf(harness, sessionA.id), sessionA.id, 'call-c-new', B3_QUESTION, abort.signal,
    ))
    // This B3 plane is the TUI presentation witness only: it does NOT relay
    // Agent cancellation to the request. The official ASK_ABORTED settlement on
    // the REAL Host service is covered by the Direct TSP integration test
    // "a real ask_user_question tool call settles ASK_ABORTED ..."; here the question is
    // never answered, which is exactly what a navigation that does not DEPEND
    // on the answer must tolerate.
    life.defer(() => { abort.abort() })
    await waitUntil('the live form on the pane', () => liveLayerModals(owned.pane.frames()).length === 1, 15_000)
    assert.ok(owned.pane.output.text().includes('Which target?'), 'the official question text is rendered')

    // The REAL /new. The navigation admission sends ONE exact-owner stop of A
    // BEFORE the transition quiesce, so the fresh Session is created and A is
    // retired while the question is still unanswered: a user navigation never
    // depends on a modal answer to make progress.
    const transition = commandOf(owned, 'new')()
    await transition
    await waitUntil('the /new child', () => harness.createdSessions.length === 1, 15_000)
    const sessionB = harness.createdSessions[0]!.id
    await waitUntilReplacementPresented(owned.pane, scopeA, 'B publication')
    const events = harness.retirementEvents
    assert.equal(events.filter(event => event === `cancel:keepInbox:${sessionA.id}`).length, 1,
      'the navigation stop is ONE keepInbox user cancel of the exact captured owner')
    // The startup resume and the /new quiesce both awaited this owner; the
    // navigation stop must precede the SECOND (the pre-commit quiesce).
    const idleIndexes = events.flatMap((event, index) => event === `idle:${sessionA.id}` ? [index] : [])
    assert.ok(idleIndexes.length >= 2, `both quiesce waits must be recorded: ${JSON.stringify(events)}`)
    assert.ok(events.indexOf(`cancel:keepInbox:${sessionA.id}`) < idleIndexes[1]!,
      `the navigation stop must land BEFORE the pre-commit quiesce: ${JSON.stringify(events)}`)
    assert.ok(events.includes(`cancel:${sessionA.id}`), 'the committed switch still runs the close-order cancel')
    assert.ok(events.includes(`dispose:${sessionA.id}`), 'the committed switch disposes A without any answer')
    assert.deepEqual(liveLayerModals(owned.pane.frames()), [],
      'the replaced Question form must leave the modal seat at the owner publication')
    assert.deepEqual(plane.answers, [], 'the navigation stop never fabricates an official answer')
    // The never-answered official request settles through the TEST's abort
    // (this fake plane does not wire Agent cancellation to it): it must never
    // claim a user answer.
    abort.abort()
    assert.equal((await delivered).kind === 'answered', false,
      'the never-answered Host request must not claim a user answer')
    // F-UX-06 control: a real /new transition never announces a fork.
    assert.ok(!liveDockNotices(owned.pane).includes('Forked to a new session'),
      'a /new transition must not emit the /fork success notice')
  } finally {
    abort.abort()
    await owned.settle()
  }
})

test('the real /fork publication withdraws A\'s live modal while the Host cancellation is STILL in flight', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-b3-c-fork-')
  const sessionA = fakeSession({
    id: 'b3-c-fork-a',
    header: { id: 'b3-c-fork-a', cwd: home, createdAt: 0, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('A standing state'),
  })
  const { owned, plane, harness } = await bootB3Tsp({ life, home, standing: sessionA, resume: sessionA.id })
  try {
    // A is the presented main subject: the wire really paints A's OWN folded
    // history, and the scope it was painted under is the marker every later
    // replacement is measured against.
    const scopeA = await waitUntilMainPresents(owned.pane, 'A standing state')
    const abort = new AbortController()
    const aAgent = liveAgentOf(harness, sessionA.id) as { cancel: () => void }
    const originalCancel = aAgent.cancel
    // The official Agent cancel ENDS the in-flight tool call — but the Host's
    // cancellation is a real, asynchronous backend step: the Agent is cancelled
    // NOW while the request lifetime ends only when the cancellation COMPLETES.
    // The test holds that completion (never the abort itself), which is exactly
    // the window finding C is about: the presentation must already be gone.
    let completeCancellation: (() => void) | undefined
    const cancellationCompletion = new Promise<void>(resolve => { completeCancellation = resolve })
    let cancels = 0
    aAgent.cancel = () => {
      cancels += 1
      void cancellationCompletion.then(() => { abort.abort() })
      originalCancel.call(aAgent)
    }
    life.defer(() => { aAgent.cancel = originalCancel })
    // The held cancellation completion always has a fallback release: a failure
    // path must never leave the fake Host's cancel half-finished.
    life.defer(() => { completeCancellation?.() })
    let requestOutcome: B3RequestOutcome | undefined
    const delivered = outcomeOf(plane.ask(aAgent, sessionA.id, 'call-c-fork', B3_QUESTION, abort.signal))
    void delivered.then(outcome => { requestOutcome = outcome })
    await waitUntil('the live form on the pane', () => liveLayerModals(owned.pane.frames()).length === 1, 15_000)
    const aModal = liveLayerModals(owned.pane.frames())[0]

    const fork = commandOf(owned, 'fork')()
    await waitUntil('the fork child', () => harness.createdSessions.length === 1, 15_000)
    const sessionB = harness.createdSessions[0]!.id
    await waitUntilReplacementPresented(owned.pane, scopeA, 'B publication')

    // THE finding-C contract: B's OWN publication frame must not present A's
    // modal — and it must not be the Host cancellation that removed it.
    assert.deepEqual(liveLayerModalsAtReplacement(owned.pane.frames(), scopeA), [],
      'B\'s publication frame must not present the replaced subject\'s modal')
    assert.equal(requestOutcome, undefined,
      'A\'s Host request is still in flight: the withdrawal is presentation-only, never a fabricated settlement')

    // The REAL post-`command/done` source retirement ends the request as the
    // official Host abort — exactly once, never a user cancel.
    await fork
    // The /fork success notice rides the EXISTING dock notice sink on the SAME
    // renderer-neutral `notify` call the PiTui branch uses — no new TSP node,
    // frame owner or timer. It is read from the wire, so a notice the child's
    // own hydration had cleared could not satisfy this.
    await waitUntil('the fork success notice on the dock',
      () => liveDockNotices(owned.pane).includes('Forked to a new session'), 15_000)
    // …and it is still there once B's own frames settle: the child's hydration
    // ran BEFORE the notice, so nothing in the adoption repaints it away.
    await settle()
    assert.ok(liveDockNotices(owned.pane).includes('Forked to a new session'),
      'the notice must survive B\'s own frames, not be wiped by a later hydration')
    await waitUntil('A retirement', () => harness.retirementEvents.includes(`dispose:${sessionA.id}`), 15_000)
    assert.equal(cancels, 1, 'the replaced owner is cancelled exactly once by the real retirement')
    assert.equal(requestOutcome, undefined, 'the held cancellation has not completed yet, so the request still stands')
    completeCancellation!()
    const outcome = await delivered
    assert.equal(outcome.kind, 'rejected', 'the retired request must never resolve with answers')
    assert.equal((outcome as { readonly error?: { readonly code?: unknown } }).error?.code, 'ASK_ABORTED',
      'the completed Host cancellation classifies the request ASK_ABORTED')

    // A Question that arrives for the replacement subject gets a FRESH seat
    // identity and answers into ITS OWN request.
    const bAbort = new AbortController()
    const bDelivered = outcomeOf(plane.ask(liveAgentOf(harness, sessionB), sessionB, 'call-c-b',
      [{ id: 'q-b', question: 'B target?', options: [{ label: 'yes' }] }], bAbort.signal))
    await waitUntil('B\'s own form', () => liveLayerModals(owned.pane.frames()).length === 1, 15_000)
    const bModal = liveLayerModals(owned.pane.frames())[0]
    assert.notEqual(bModal, aModal, 'the replacement subject gets a fresh seat identity')
    assert.ok(owned.pane.output.text().includes('B target?'), 'B\'s own question is presented')
    owned.pane.key('\r')
    owned.pane.key('\r')
    assert.deepEqual(await bDelivered, { kind: 'answered', answer: { answers: [{ id: 'q-b', selected: ['yes'] }] } },
      'the replacement subject\'s request settles with its own answer')
    await waitUntil('the answered modal leaves the seat', () => liveLayerModals(owned.pane.frames()).length === 0, 15_000)
  } finally {
    await owned.settle()
  }
})

test('a real publication withdraws a MOUNTED continued form and re-scopes its attention', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-b3-c-switch-')
  const sessionA = fakeSession({
    id: 'b3-c-switch-a',
    header: { id: 'b3-c-switch-a', cwd: home, createdAt: 0, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('A standing state'),
  })
  const { owned, plane, harness, ctx } = await bootB3Tsp({ life, home, standing: sessionA, resume: sessionA.id })
  try {
    // A is the presented main subject: the wire really paints A's OWN folded
    // history, and the scope it was painted under is the marker every later
    // replacement is measured against.
    const scopeA = await waitUntilMainPresents(owned.pane, 'A standing state')
    // The Host's durable projection lists one CONTINUED call for A, and a REAL
    // routed event re-derives reachability (the production trigger).
    plane.seedContinued(sessionA.id, 'call-c-switch',
      [{ id: 'q-switch', question: 'Late answer?', options: [{ label: 'yes' }, { label: 'no' }] }])
    ctx.emit('session/event', sessionA, event('model/selection', { provider: 'p', model: 'm' }, sessionA.snapshotEvents().length))
    await waitUntil('the parked count', () => attentionLineLive(owned.pane.frames()), 15_000)
    assert.ok(owned.pane.output.text().includes('Continued questions: 1 · Alt+Q'), 'the dock presents the parked count')
    assert.deepEqual(liveLayerModals(owned.pane.frames()), [], 'a cold discovery mounts no form')

    // Alt+Q (the real CSI-u sequence the pane sends) → the transient list →
    // Enter reopens the SAME logical call through the controller's own recheck.
    owned.pane.key('\u001b[113;3u')
    await waitUntil('the continued list', () => liveLayerModals(owned.pane.frames()).length === 1, 15_000)
    const listModal = liveLayerModals(owned.pane.frames())[0]
    owned.pane.key('\r')
    await waitUntil('the mounted late-answer form', () => {
      const live = liveLayerModals(owned.pane.frames())
      return live.length === 1 && live[0] !== listModal
    }, 15_000)
    const aModal = liveLayerModals(owned.pane.frames())[0]
    assert.ok(owned.pane.output.text().includes('Late answer?'), 'the official continued question is on the form')

    // The REAL publication of a replacement Session. The TSP renderer has no
    // session picker in this build (its `/sessions`/`/resume` overlay needs the
    // PiTui app), so the registered `/new` entry is the production switch path
    // the modal seat leaves free — the composer is fenced while the form is up.
    const transition = commandOf(owned, 'new')()
    await waitUntil('the replacement Session', () => harness.createdSessions.length === 1, 15_000)
    const sessionB = harness.createdSessions[0]!.id
    await waitUntilReplacementPresented(owned.pane, scopeA, 'B publication')
    assert.deepEqual(liveLayerModalsAtReplacement(owned.pane.frames(), scopeA), [],
      'the replacement publication frame must not present the continued form')
    assert.equal(attentionLineLive(owned.pane.frames()), false,
      'the replaced subject\'s parked count leaves the dock with its form')
    // The official side is untouched: the local model was dropped, the Host's
    // call stays answerable, and no answer was dispatched for the replacement.
    assert.deepEqual(plane.answers, [], 'a session switch never dispatches an official answer')
    await transition
    await waitUntil('A retirement', () => harness.retirementEvents.includes(`dispose:${sessionA.id}`), 15_000)
    assert.notEqual(aModal, undefined, 'the withdrawn form owned the seat before the switch')
  } finally {
    await owned.settle()
  }
})

test('switching away and BACK restores the continued entry from the official projection', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-b3-c-return-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })
  const sessionA = fakeSession({
    id: 'b3-c-return-a',
    header: { id: 'b3-c-return-a', cwd: home, createdAt: 0, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('A standing state'),
  })
  const sessionB = fakeSession({
    id: 'b3-c-return-b',
    header: { id: 'b3-c-return-b', cwd: home, createdAt: 0, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('session b content'),
  })
  const harness = makeHarness(home, [sessionA, sessionB])
  context = new Context()
  const plane = b3HostPlane((agent, name, payload, fallback) => ctxOf(context!).waterfall(agent, name, payload, fallback))
  ctxOf(context).provide?.('userQuestions', plane.services.userQuestions)
  ctxOf(context).provide?.('sessionProjections', plane.services.sessionProjections)
  fiber = await mountRunner(context, home, harness, { sessionId: sessionA.id }, { sessionId: sessionA.id })
  await settle()

  // The TSP renderer has no session picker in this build, so the ordinary
  // switch/return half of finding C runs on the PiTui mount — the renderer whose
  // `/resume` picker IS production-complete. The withdrawn form half is proven on
  // the TSP pane by witness (3); this witness proves the OTHER half: the entry is
  // dropped on the way out and RESTORED from the official projection on return.
  plane.seedContinued(sessionA.id, 'call-c-return',
    [{ id: 'q-return', question: 'Late answer?', options: [{ label: 'yes' }, { label: 'no' }] }])
  ctxOf(context).emit('session/event', sessionA, event('model/selection', { provider: 'p', model: 'm' }, sessionA.snapshotEvents().length))
  await waitUntil('the parked count', () => probe.capturedQuestionAttention.at(-1) === 1, 15_000)

  const app = probe.apps.at(-1)
  assert.ok(app, 'the production runner must mount a TuiApp')
  const submit = app as unknown as { setDraft(text: string): void; submitDraft(): void }
  const shown = (): string => JSON.stringify(probe.capturedMessages ?? [])
  submit.setDraft(`/resume ${sessionB.id}`)
  submit.submitDraft()
  await waitUntil('B switched in', () => shown().includes('session b content'), 15_000)
  assert.equal(probe.capturedQuestionAttention.at(-1), 0,
    'the replaced subject\'s parked entry leaves the presentation with it')
  assert.deepEqual(plane.answers, [], 'a session switch never dispatches an official answer')

  // Back to A: the OFFICIAL projection is the restore source (a fresh parked
  // entry), never a retained local form.
  submit.setDraft(`/resume ${sessionA.id}`)
  submit.submitDraft()
  await waitUntil('A switched back', () => shown().includes('A standing state') && !shown().includes('session b content'), 15_000)
  await waitUntil('the restored parked count', () => probe.capturedQuestionAttention.at(-1) === 1, 15_000)
  assert.deepEqual(plane.answers, [], 'the restore dispatches no answer either')
})

test('a real publication withdraws A\'s live APPROVAL prompt while its request is still in flight', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-b3-c-approval-')
  const sessionA = fakeSession({
    id: 'b3-c-approval-a',
    header: { id: 'b3-c-approval-a', cwd: home, createdAt: 0, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('A standing state'),
  })
  const { owned, harness, ctx } = await bootB3Tsp({ life, home, standing: sessionA, resume: sessionA.id })
  try {
    // A is the presented main subject: the wire really paints A's OWN folded
    // history, and the scope it was painted under is the marker every later
    // replacement is measured against.
    const scopeA = await waitUntilMainPresents(owned.pane, 'A standing state')
    const aAgent = liveAgentOf(harness, sessionA.id) as { cancel: () => void }
    const originalCancel = aAgent.cancel
    // The official Agent cancel ends the in-flight approval request (its signal
    // aborts) — held here until the test completes it, exactly like the LIVE
    // Question witness: the withdrawal must not depend on this cancellation.
    let completeCancellation: (() => void) | undefined
    const cancellationCompletion = new Promise<void>(resolve => { completeCancellation = resolve })
    const approvalAbort = new AbortController()
    let cancels = 0
    aAgent.cancel = () => {
      cancels += 1
      void cancellationCompletion.then(() => { approvalAbort.abort() })
      originalCancel.call(aAgent)
    }
    life.defer(() => { aAgent.cancel = originalCancel })
    life.defer(() => { completeCancellation?.() })
    // The official approval waterfall (the Direct adapter derives the Session
    // identity from the request's OWN Agent, exactly like dsh's `ask`).
    let approvalOutcome: string | undefined
    void ctx.waterfall(
      aAgent,
      'approval/request',
      { agent: aAgent, callId: 'call-c-approval', toolName: 'bash', reason: 'C needs the shell', signal: approvalAbort.signal },
      () => Promise.resolve('unavailable'),
    ).then(
      value => { approvalOutcome = String(value) },
      (error: unknown) => { approvalOutcome = `rejected:${String(error)}` },
    )
    await waitUntil('the approval prompt', () => liveLayerModals(owned.pane.frames()).length === 1, 15_000)
    assert.ok(owned.pane.output.text().includes('C needs the shell'), 'the official approval reason is rendered')
    const aModal = liveLayerModals(owned.pane.frames())[0]

    const fork = commandOf(owned, 'fork')()
    await waitUntil('the fork child', () => harness.createdSessions.length === 1, 15_000)
    const sessionB = harness.createdSessions[0]!.id
    await waitUntilReplacementPresented(owned.pane, scopeA, 'B publication')
    assert.deepEqual(liveLayerModalsAtReplacement(owned.pane.frames(), scopeA), [],
      'B\'s publication frame must not present the replaced subject\'s approval prompt')
    assert.equal(approvalOutcome, undefined,
      'the approval request is still in flight: the withdrawal is presentation-only, never an implicit allow')

    // The REAL post-`command/done` retirement completes the Host cancellation.
    await fork
    await waitUntil('A retirement', () => harness.retirementEvents.includes(`dispose:${sessionA.id}`), 15_000)
    assert.equal(cancels, 1, 'the replaced owner is cancelled exactly once by the real retirement')
    assert.equal(approvalOutcome, undefined, 'the held cancellation has not completed yet')
    completeCancellation!()
    await waitUntil('the approval settled fail-closed', () => approvalOutcome !== undefined, 15_000)
    assert.equal(approvalOutcome, 'cancelled',
      'the Host cancellation settles the withdrawn approval `cancelled` — never an allow')

    // The replacement subject's own approval takes a FRESH seat identity and is
    // answered explicitly.
    const bAbort = new AbortController()
    let bOutcome: string | undefined
    void ctx.waterfall(
      liveAgentOf(harness, sessionB),
      'approval/request',
      { agent: liveAgentOf(harness, sessionB), callId: 'call-c-b-approval', toolName: 'bash', reason: 'B needs the shell', signal: bAbort.signal },
      () => Promise.resolve('unavailable'),
    ).then(value => { bOutcome = String(value) })
    await waitUntil('B\'s own approval prompt', () => liveLayerModals(owned.pane.frames()).length === 1, 15_000)
    assert.notEqual(liveLayerModals(owned.pane.frames())[0], aModal, 'the replacement subject gets a fresh seat identity')
    assert.ok(owned.pane.output.text().includes('B needs the shell'), 'B\'s own approval is presented')
    owned.pane.key('y')
    await waitUntil('the explicit allow', () => bOutcome === 'allowed-once', 15_000)
    await waitUntil('the answered prompt leaves the seat', () => liveLayerModals(owned.pane.frames()).length === 0, 15_000)
  } finally {
    await owned.settle()
  }
})

test('a replaced subject\'s request that arrives AFTER the publication is never mounted (production path)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-b3-c-late-')
  const sessionA = fakeSession({
    id: 'b3-c-late-a',
    header: { id: 'b3-c-late-a', cwd: home, createdAt: 0, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('A standing state'),
  })
  const { owned, harness, ctx } = await bootB3Tsp({ life, home, standing: sessionA, resume: sessionA.id })
  try {
    // A is the presented main subject: the wire really paints A's OWN folded
    // history, and the scope it was painted under is the marker every later
    // replacement is measured against.
    const scopeA = await waitUntilMainPresents(owned.pane, 'A standing state')
    const aAgent = liveAgentOf(harness, sessionA.id) as { cancel: () => void }
    const originalCancel = aAgent.cancel
    let completeCancellation: (() => void) | undefined
    const cancellationCompletion = new Promise<void>(resolve => { completeCancellation = resolve })
    const approvalAbort = new AbortController()
    aAgent.cancel = () => {
      void cancellationCompletion.then(() => { approvalAbort.abort() })
      originalCancel.call(aAgent)
    }
    life.defer(() => { aAgent.cancel = originalCancel })
    life.defer(() => { completeCancellation?.() })

    // A LEGAL upstream waterfall middleware that awaits before calling `next`:
    // A's request exists while A is still the owner, but reaches this answerer
    // only after B has been published (its cancellation has not completed).
    let releaseMiddleware: (() => void) | undefined
    const middlewareHold = new Promise<void>(resolve => { releaseMiddleware = resolve })
    life.defer(() => { releaseMiddleware?.() })
    let admitted = false
    ctx.on(
      'approval/request',
      (...args: unknown[]) => {
        const next = args[1] as () => unknown
        return middlewareHold.then(() => {
          admitted = true
          return next()
        })
      },
      { prepend: true },
    )

    let approvalOutcome: string | undefined
    void ctx.waterfall(
      aAgent,
      'approval/request',
      { agent: aAgent, callId: 'call-c-late', toolName: 'bash', reason: 'late request', signal: approvalAbort.signal },
      () => Promise.resolve('unavailable'),
    ).then(
      value => { approvalOutcome = String(value) },
      (error: unknown) => { approvalOutcome = `rejected:${String(error)}` },
    )
    await settle()
    assert.deepEqual(liveLayerModals(owned.pane.frames()), [],
      'the held request has not reached the answerer yet: nothing is presented')

    // B is published BEFORE the request is admitted.
    const fork = commandOf(owned, 'fork')()
    await waitUntil('the fork child', () => harness.createdSessions.length === 1, 15_000)
    const sessionB = harness.createdSessions[0]!.id
    await waitUntilReplacementPresented(owned.pane, scopeA, 'B publication')

    // The delayed request is admitted now: the proof is the REAL admission (not a
    // timer), and it must NEVER be mounted.
    releaseMiddleware!()
    await waitUntil('the delayed request reached the answerer', () => admitted, 15_000)
    await Promise.resolve()
    await Promise.resolve()
    assert.deepEqual(liveLayerModalsAtReplacement(owned.pane.frames(), scopeA), [],
      'B\'s publication frame presents nothing of the replaced subject')
    assert.deepEqual(liveLayerModals(owned.pane.frames()), [],
      'the late request is never mounted into the replacement')
    assert.equal(approvalOutcome, undefined, 'it keeps its own lifetime (no fabricated settlement)')

    // Only the Host's own (real, held) cancellation settles it, fail-closed.
    await fork
    await waitUntil('A retirement', () => harness.retirementEvents.includes(`dispose:${sessionA.id}`), 15_000)
    assert.equal(approvalOutcome, undefined, 'the held cancellation has not completed yet')
    completeCancellation!()
    await waitUntil('the late request settled fail-closed', () => approvalOutcome !== undefined, 15_000)
    assert.equal(approvalOutcome, 'cancelled', 'the Host cancellation settles it `cancelled` — never an allow')

    // POSITIVE CONTROL: the CURRENT subject's own approval is still answered.
    const bAbort = new AbortController()
    let bOutcome: string | undefined
    void ctx.waterfall(
      liveAgentOf(harness, sessionB),
      'approval/request',
      {
        agent: liveAgentOf(harness, sessionB),
        callId: 'call-c-late-b',
        toolName: 'bash',
        reason: 'B needs the shell',
        signal: bAbort.signal,
      },
      () => Promise.resolve('unavailable'),
    ).then(value => { bOutcome = String(value) })
    await waitUntil('B\'s own approval prompt', () => liveLayerModals(owned.pane.frames()).length === 1, 15_000)
    owned.pane.key('y')
    await waitUntil('the explicit allow', () => bOutcome === 'allowed-once', 15_000)
  } finally {
    await owned.settle()
  }
})

test('the DEFAULT PiTui branch still forwards a foreign-session request to the app (the new policy is renderer-owned only)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-b3-c-pitui-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })
  const sessionA = fakeSession({
    id: 'b3-c-pitui-a',
    header: { id: 'b3-c-pitui-a', cwd: home, createdAt: 0, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('A standing state'),
  })
  const sessionB = fakeSession({
    id: 'b3-c-pitui-b',
    header: { id: 'b3-c-pitui-b', cwd: home, createdAt: 0, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('session b content'),
  })
  const harness = makeHarness(home, [sessionA, sessionB])
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: sessionA.id }, { sessionId: sessionA.id })
  await settle()
  assert.ok(probe.apps.at(-1), 'the default branch mounts the real TuiApp')

  // A request whose Session is NOT the one this surface shows — the same shape the
  // renderer-owned branch refuses at admission. On the DEFAULT branch it must be
  // forwarded to the app exactly as before this slice (the new policy is scoped to
  // the TSP renderer mount; there is no authority scope adjustment for PiTui).
  context.emit('approval/request', {
    agent: { session: { id: sessionB.id } },
    callId: 'call-c-pitui-foreign',
    toolName: 'bash',
    reason: 'foreign-session request',
  } as never, undefined as never)
  await settle()
  assert.equal(probe.capturedApproval?.toolName, 'bash',
    'the default branch delegated the foreign-session request to the app')
})

test('a REAL opening rollback retires the opening target\'s presentation with NO extra trigger', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-b3-c-rollback-')
  const sessionA = fakeSession({
    id: 'b3-c-rollback-a',
    header: { id: 'b3-c-rollback-a', cwd: home, createdAt: 0, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('A standing state'),
  })
  // The Host's create is HELD inside the transition's opening window, then made to
  // FAIL: the real rollback path (the transition's own `clearOpening`).
  let releaseCreate: (() => void) | undefined
  const createHeld = new Promise<void>(resolve => { releaseCreate = resolve })
  let refuseCreate = false
  const { owned, harness, ctx } = await bootB3Tsp({
    life, home, standing: sessionA, resume: sessionA.id,
    createGate: async () => {
      await createHeld
      if (refuseCreate) throw new Error('the Host refused to create the session')
    },
  })
  let releaseMiddleware: (() => void) | undefined
  try {
    // A is the presented main subject: the wire really paints A's OWN folded
    // history, and the scope it was painted under is the marker every later
    // replacement is measured against.
    const scopeA = await waitUntilMainPresents(owned.pane, 'A standing state')
    // Discover the opening target's id from the production create call itself (the
    // journal already opened it at admission, before this call).
    const agents = harness.agents as { create: (options: { sessionId: string }) => Promise<unknown> }
    const originalCreate = agents.create
    let target: string | undefined
    agents.create = options => {
      target = options.sessionId
      return originalCreate.call(agents, options)
    }
    life.defer(() => { agents.create = originalCreate })

    const transition = commandOf(owned, 'new')()
    await waitUntil('the opening target', () => target !== undefined, 15_000)
    // The target's own requests are ADMITTED while the journal is opening it.
    const questionAbort = new AbortController()
    let questionOutcome: string | undefined
    const targetId = target as string
    void ctx.waterfall(
      { session: { id: targetId } },
      'user-questions/request',
      {
        agent: { session: { id: targetId } },
        wait: { callId: 'call-rollback' },
        questions: [{ id: 'q-rollback', question: 'Opening target?', options: [{ label: 'yes' }] }],
        signal: questionAbort.signal,
      },
      () => Promise.reject(new Error('no answerer')),
    ).then(
      () => { questionOutcome = 'answered' },
      (error: unknown) => { questionOutcome = String((error as { readonly code?: unknown }).code) },
    )
    const approvalAbort = new AbortController()
    let approvalOutcome: string | undefined
    void ctx.waterfall(
      { session: { id: targetId } },
      'approval/request',
      { agent: { session: { id: targetId } }, callId: 'call-rollback-approval', toolName: 'bash', reason: 'opening approval', signal: approvalAbort.signal },
      () => Promise.resolve('unavailable'),
    ).then(value => { approvalOutcome = String(value) })
    await waitUntil('the opening target\'s own presentation', () => liveLayerModals(owned.pane.frames()).length === 1, 15_000)
    assert.equal(harness.createdSessions.length, 0, 'the create is still held inside the opening window')

    // The create FAILS: the real transition rolls the opening back. NO session
    // event, NO manual reconcile and NO other presentation trigger is issued by
    // the test.
    refuseCreate = true
    releaseCreate!()
    await transition
    // The scripted pane's SDK loop advances on terminal input, so the witness
    // PUMPS it with one neutral event: that only lets an already-committed frame
    // land (the same withdrawal lands unpumped in the L6 harness, and the real
    // pane paints continuously) — it is never a presentation trigger.
    owned.pane.event({ ev: 'focus' })
    await waitUntil('the rolled-back target\'s presentation left the surface',
      () => liveLayerModals(owned.pane.frames()).length === 0, 15_000)
    assert.equal(harness.createdSessions.length, 0, 'no session was created (the opening was rolled back)')
    // Presentation-only: both official requests keep their OWN lifetimes.
    assert.equal(questionOutcome, undefined, 'the question is still in flight')
    assert.equal(approvalOutcome, undefined, 'the approval is still in flight')
    questionAbort.abort()
    approvalAbort.abort()
    await waitUntil('the Host ends settle them', () => questionOutcome !== undefined && approvalOutcome !== undefined, 15_000)
    assert.equal(questionOutcome, 'ASK_ABORTED', 'the Host end classifies the retired flow ASK_ABORTED')
    assert.equal(approvalOutcome, 'cancelled', 'the retired approval settles fail-closed')
  } finally {
    releaseMiddleware?.()
    releaseCreate?.()
    await owned.settle()
  }
})

test('signal-less live requests are settled by the REAL retirement, not by TUI exit', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-b3-nosig-')
  const sessionA = fakeSession({
    id: 'b3-nosig-a',
    header: { id: 'b3-nosig-a', cwd: home, createdAt: 0, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('A standing state'),
  })
  const { owned, harness, ctx } = await bootB3Tsp({ life, home, standing: sessionA, resume: sessionA.id })
  try {
    // A is the presented main subject: the wire really paints A's OWN folded
    // history, and the scope it was painted under is the marker every later
    // replacement is measured against.
    const scopeA = await waitUntilMainPresents(owned.pane, 'A standing state')
    const aAgent = liveAgentOf(harness, sessionA.id)
    // The official signal is OPTIONAL for both kinds — these requests have no
    // lifetime of their own, so a real subject replacement is their only owner.
    let questionOutcome: string | undefined
    let approvalOutcome: string | undefined
    void ctx.waterfall(
      aAgent,
      'user-questions/request',
      {
        agent: aAgent,
        wait: { callId: 'call-nosig' },
        questions: [{ id: 'q-nosig', question: 'No signal?', options: [{ label: 'yes' }] }],
      },
      () => Promise.reject(new Error('no answerer')),
    ).then(
      () => { questionOutcome = 'answered' },
      (error: unknown) => { questionOutcome = String((error as { readonly code?: unknown }).code) },
    )
    void ctx.waterfall(
      aAgent,
      'approval/request',
      { agent: aAgent, callId: 'call-nosig-approval', toolName: 'bash', reason: 'no signal' },
      () => Promise.resolve('unavailable'),
    ).then(value => { approvalOutcome = String(value) })
    await waitUntil('A\'s signal-less presentation', () => liveLayerModals(owned.pane.frames()).length === 1, 15_000)

    const fork = commandOf(owned, 'fork')()
    await waitUntil('the fork child', () => harness.createdSessions.length === 1, 15_000)
    const sessionB = harness.createdSessions[0]!.id
    await waitUntilReplacementPresented(owned.pane, scopeA, 'B publication')
    assert.deepEqual(liveLayerModalsAtReplacement(owned.pane.frames(), scopeA), [],
      'B\'s publication frame must not present the replaced subject\'s signal-less request')

    await fork
    await waitUntil('both signal-less requests settled',
      () => questionOutcome !== undefined && approvalOutcome !== undefined, 15_000)
    assert.equal(questionOutcome, 'ASK_ABORTED', 'a session-driven end, never a user cancel')
    assert.equal(approvalOutcome, 'cancelled', 'the approval stays fail-closed, never an allow')
    assert.deepEqual(liveLayerModals(owned.pane.frames()), [], 'no stale slot survives the replacement')
  } finally {
    await owned.settle()
  }
})

test('an open Alt+Q list does not survive a real Session replacement', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-b3-altq-switch-')
  const sessionA = fakeSession({
    id: 'b3-altq-switch-a',
    header: { id: 'b3-altq-switch-a', cwd: home, createdAt: 0, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('A standing state'),
  })
  const { owned, harness, ctx, plane } = await bootB3Tsp({ life, home, standing: sessionA, resume: sessionA.id })
  try {
    // A is the presented main subject: the wire really paints A's OWN folded
    // history, and the scope it was painted under is the marker every later
    // replacement is measured against.
    const scopeA = await waitUntilMainPresents(owned.pane, 'A standing state')
    // One parked continued call, then the transient list opens over it.
    plane.seedContinued(sessionA.id, 'call-altq-switch',
      [{ id: 'q-altq', question: 'Parked?', options: [{ label: 'yes' }] }])
    ctx.emit('session/event', sessionA, event('model/selection', { provider: 'p', model: 'm' }, sessionA.snapshotEvents().length))
    await waitUntil('the parked count', () => attentionLineLive(owned.pane.frames()), 15_000)
    owned.pane.key('\u001b[113;3u')
    await waitUntil('the transient list', () => liveLayerModals(owned.pane.frames()).length === 1, 15_000)

    // A REAL replacement (the composer is fenced by the modal seat, so the
    // registered command entry is the production path).
    const transition = commandOf(owned, 'new')()
    await waitUntil('the replacement Session', () => harness.createdSessions.length === 1, 15_000)
    const sessionB = harness.createdSessions[0]!.id
    await waitUntilReplacementPresented(owned.pane, scopeA, 'B publication')
    await transition
    assert.deepEqual(liveLayerModalsAtReplacement(owned.pane.frames(), scopeA), [],
      'the transient list must not cross the replacement')
    assert.deepEqual(liveLayerModals(owned.pane.frames()), [], 'no overlay left the replacement seat')
    // The replacement owns the INPUT again: the last caret request the renderer
    // committed is the composer (never the vanished list).
    owned.pane.event({ ev: 'focus' })
    await waitUntil('the composer owns the caret again', () => {
      const focuses = owned.pane.frames().flatMap(frame => frame.ops).filter(op => op[0] === 'focus')
      return focuses.length > 0 && focuses[focuses.length - 1]?.[1] === 'dock.composer'
    }, 15_000)
  } finally {
    await owned.settle()
  }
})

async function expectPublicationWindowCurrentness(
  t: import('vitest').TestContext,
  command: 'fork' | 'new',
): Promise<void> {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-b3-pubwindow-')
  const sessionA = fakeSession({
    id: 'b3-pubwindow-a',
    header: { id: 'b3-pubwindow-a', cwd: home, createdAt: 0, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('A standing state'),
  })
  // The CHILD's idle gate is HELD: the transition parks in its post-commit child
  // quiesce, i.e. B is already the published owner while its initialization
  // (hydration, the later reconcile) has NOT run — the exact window the review
  // named.
  let releaseChildIdle: (() => void) | undefined
  const childIdle = new Promise<void>(resolve => { releaseChildIdle = resolve })
  let childGateEntered = false
  const { owned, harness, ctx } = await bootB3Tsp({
    life, home, standing: sessionA, resume: sessionA.id,
    whenIdleGate: sessionId => {
      if (sessionId === sessionA.id) return Promise.resolve()
      childGateEntered = true
      return childIdle
    },
  })
  try {
    // A is the presented main subject: the wire really paints A's OWN folded
    // history, and the scope it was painted under is the marker every later
    // replacement is measured against.
    const scopeA = await waitUntilMainPresents(owned.pane, 'A standing state')
    const aAgent = liveAgentOf(harness, sessionA.id) as { cancel: () => void }
    const originalCancel = aAgent.cancel
    const approvalAbort = new AbortController()
    const questionAbort = new AbortController()
    // The Host's cancellation of the replaced owner is HELD: A's requests stay in
    // flight through the whole window, so the modal's absence there can only be
    // the presentation currentness at publication — never a settlement.
    let completeCancellation: (() => void) | undefined
    const cancellationCompletion = new Promise<void>(resolve => { completeCancellation = resolve })
    aAgent.cancel = () => {
      void cancellationCompletion.then(() => {
        approvalAbort.abort()
        questionAbort.abort()
      })
      originalCancel.call(aAgent)
    }
    life.defer(() => { aAgent.cancel = originalCancel })
    life.defer(() => { completeCancellation?.() })
    life.defer(() => { releaseChildIdle?.() })

    // A's own modal: a live approval (answered by `y`) and a live Question
    // (answered by Enter).
    let approvalOutcome: string | undefined
    let questionOutcome: string | undefined
    void ctx.waterfall(
      aAgent,
      'approval/request',
      { agent: aAgent, callId: 'call-window-approval', toolName: 'bash', reason: 'A window approval', signal: approvalAbort.signal },
      () => Promise.resolve('unavailable'),
    ).then(value => { approvalOutcome = String(value) })
    void ctx.waterfall(
      aAgent,
      'user-questions/request',
      {
        agent: aAgent,
        wait: { callId: 'call-window-question' },
        questions: [{ id: 'q-window', question: 'A window question?', options: [{ label: 'yes' }] }],
        signal: questionAbort.signal,
      },
      () => Promise.reject(new Error('no answerer')),
    ).then(
      () => { questionOutcome = 'answered' },
      (error: unknown) => { questionOutcome = String((error as { readonly code?: unknown }).code) },
    )
    await waitUntil('A\'s modal', () => liveLayerModals(owned.pane.frames()).length === 1, 15_000)

    const transition = commandOf(owned, command)()
    await waitUntil('the child create', () => harness.createdSessions.length === 1, 15_000)
    const sessionB = harness.createdSessions[0]!.id
    // THE WINDOW: the commit published B and the transition is parked in the
    // post-commit child quiesce — nothing has been hydrated yet.
    await waitUntil('the post-commit child quiesce', () => childGateEntered, 15_000)
    assert.equal(replacementPresented(owned.pane, scopeA), false,
      'B is the published owner but not initialized yet (the window is real)')
    assert.equal(approvalOutcome, undefined, 'the held Host cancellation has not completed: A\'s approval is in flight')
    assert.equal(questionOutcome, undefined, 'the held Host cancellation has not completed: A\'s Question is in flight')

    // The commit-time withdrawal must already have left a committed frame — with
    // BOTH requests still pending, so this is presentation currentness alone.
    owned.pane.event({ ev: 'focus' })
    await waitUntil('the replaced modal left the seat AT publication',
      () => liveLayerModals(owned.pane.frames()).length === 0, 15_000)

    // Keys can no longer ANSWER A: `y`, Enter and Esc are no longer the modal
    // seat's (they belong to the composer and, for Esc, to the application's own
    // cancel intent — the correct owner once the modal is gone). Each key is sent
    // alone, so the witness shows the input ownership step by step.
    const settleKeys = async (): Promise<void> => {
      owned.pane.event({ ev: 'focus' })
      await new Promise<void>(resolve => { setTimeout(resolve, 50) })
    }
    owned.pane.key('y')
    await settleKeys()
    assert.notEqual(approvalOutcome, 'allowed-once', '`y` cannot answer the replaced subject\'s approval')
    assert.ok(owned.pane.output.text().includes('y'), 'the key reached the composer instead of a modal seat')
    owned.pane.key('\r')
    await settleKeys()
    assert.notEqual(questionOutcome, 'answered', 'Enter cannot answer the replaced subject\'s question')
    owned.pane.key('\u001b')
    await settleKeys()
    assert.equal(approvalOutcome, undefined, 'none of `y`/Enter/Esc can settle the replaced subject\'s approval')
    assert.equal(questionOutcome, undefined, 'none of `y`/Enter/Esc can settle the replaced subject\'s Question')

    // Release the child quiesce: the transition completes, and A's requests are
    // still owned by their own Host lifetimes.
    releaseChildIdle!()
    await transition
    await waitUntilReplacementPresented(owned.pane, scopeA, 'B hydrated')
    await waitUntil('A retired', () => harness.retirementEvents.includes(`dispose:${sessionA.id}`), 15_000)
    completeCancellation!()
    await waitUntil('A\'s requests settled by their own lifetimes',
      () => approvalOutcome !== undefined && questionOutcome !== undefined, 15_000)
    assert.equal(approvalOutcome, 'cancelled', 'the Host cancellation settles the approval fail-closed')
    assert.equal(questionOutcome, 'ASK_ABORTED', 'the Host cancellation ends the question ASK_ABORTED')
  } finally {
    releaseChildIdle?.()
    await owned.settle()
  }
}

test('the replaced modal leaves the seat AT the owner publication, before the new owner is initialized (fork and /new)', async (t) => {
  await expectPublicationWindowCurrentness(t, 'fork')
  await expectPublicationWindowCurrentness(t, 'new')
})

test('the commit-time withdrawal performs NO Host projection read (a throwing read cannot reach it)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-b3-commitread-')
  const sessionA = fakeSession({
    id: 'b3-commitread-a',
    header: { id: 'b3-commitread-a', cwd: home, createdAt: 0, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('A standing state'),
  })
  // Two holds: the CREATE gate (so the child's id is known and its projection read
  // can be ARMED before the commit) and the child's post-commit idle gate (the
  // publication window).
  let releaseCreate: (() => void) | undefined
  const createHeld = new Promise<void>(resolve => { releaseCreate = resolve })
  let releaseChildIdle: (() => void) | undefined
  const childIdle = new Promise<void>(resolve => { releaseChildIdle = resolve })
  let childGateEntered = false
  let target: string | undefined
  const { owned, harness, ctx, plane } = await bootB3Tsp({
    life, home, standing: sessionA, resume: sessionA.id,
    createGate: () => createHeld,
    whenIdleGate: sessionId => {
      if (sessionId === sessionA.id) return Promise.resolve()
      childGateEntered = true
      return childIdle
    },
  })
  try {
    // A is the presented main subject: the wire really paints A's OWN folded
    // history, and the scope it was painted under is the marker every later
    // replacement is measured against.
    const scopeA = await waitUntilMainPresents(owned.pane, 'A standing state')
    // A MOUNTED continued form for A: the commit-time drop must have real work to
    // do (the path that used to publish attention, i.e. read the Host).
    plane.seedContinued(sessionA.id, 'call-commit-read',
      [{ id: 'q-commit-read', question: 'Parked?', options: [{ label: 'yes' }] }])
    ctx.emit('session/event', sessionA, event('model/selection', { provider: 'p', model: 'm' }, sessionA.snapshotEvents().length))
    await waitUntil('the parked count', () => attentionLineLive(owned.pane.frames()), 15_000)
    owned.pane.key('\u001b[113;3u')
    await waitUntil('the continued list', () => liveLayerModals(owned.pane.frames()).length === 1, 15_000)
    owned.pane.key('\r')
    await waitUntil('the mounted continued form', () => owned.pane.output.text().includes('Parked?'), 15_000)

    // Discover the child's id from the production create call, then hold the create.
    const agents = harness.agents as { create: (options: { sessionId: string }) => Promise<unknown> }
    const originalCreate = agents.create
    agents.create = options => {
      target = options.sessionId
      return originalCreate.call(agents, options)
    }
    life.defer(() => { agents.create = originalCreate })
    const transition = commandOf(owned, 'new')()
    await waitUntil('the create hold', () => target !== undefined, 15_000)
    // ARM the child's projection reads BEFORE the commit: a state-only commit
    // never triggers one, and a read that DOES reach the commit would throw there.
    plane.failProjectionFor = target
    releaseCreate!()
    await waitUntil('the publication window', () => childGateEntered, 15_000)

    const childReads = plane.projectionReads.filter(read => read.id === target && read.key === 'userQuestions')
    assert.deepEqual(childReads, [],
      'the commit-time withdrawal performed NO Host projection read for the new owner')
    assert.equal(plane.projectionFailures.value, 0, 'the armed read never fired inside the commit')
    // The replaced subject's mounted continued form left the interactive seat.
    owned.pane.event({ ev: 'focus' })
    await waitUntil('the replaced continued form left the seat',
      () => liveLayerModals(owned.pane.frames()).length === 0, 15_000)

    // Disarm and finish: the transition completes normally (the commit bookkeeping
    // was never disturbed) and the new owner is published.
    plane.failProjectionFor = undefined
    releaseChildIdle!()
    await transition
    await waitUntil('the new owner published', () => harness.createdSessions.length === 1, 15_000)
    const sessionB = harness.createdSessions[0]!.id
    await waitUntilReplacementPresented(owned.pane, scopeA, 'B publication')
    assert.ok(harness.retirementEvents.includes(`dispose:${sessionA.id}`), 'the replaced owner was retired exactly once')
  } finally {
    releaseCreate?.()
    releaseChildIdle?.()
    await owned.settle()
  }
})

// ── duplicate `/new` intents: ONE semantic create per in-flight intent ─────

test('two overlapping /new intents admit exactly ONE create; the duplicate is refused and a settled /new still creates', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-b3-c-new-duplicate-')
  const sessionA = fakeSession({
    id: 'b3-c-new-dup-a',
    header: { id: 'b3-c-new-dup-a', cwd: home, createdAt: 0, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('A standing state'),
  })
  // Hold the FIRST create: both intents are admitted before either commits, so
  // this is a genuine overlap (the Host command plane can be driven by another
  // surface while the TUI is starting a fresh Session). The composer alone
  // cannot produce this overlap: its submit FIFO serializes the intents.
  let releaseCreate!: () => void
  const createGate = new Promise<void>(resolve => { releaseCreate = resolve })
  let createStarted!: () => void
  const createStartedPromise = new Promise<void>(resolve => { createStarted = resolve })
  const { owned, harness } = await bootB3Tsp({
    life,
    home,
    standing: sessionA,
    resume: sessionA.id,
    createGate: () => { createStarted(); return createGate },
  })
  try {
    // A is the presented main subject: the wire really paints A's OWN folded
    // history, and the scope it was painted under is the marker every later
    // replacement is measured against.
    const scopeA = await waitUntilMainPresents(owned.pane, 'A standing state')
    const execute = (agent: unknown): Promise<{ result: { kind: string; text?: string } } | undefined> =>
      (harness.commands as { execute(agent: unknown, line: string): Promise<{ result: { kind: string; text?: string } } | undefined> })
        .execute(agent, '/new')
    const agentOf = (sessionId: string): unknown => liveAgentOf(harness, sessionId)
    const first = execute(agentOf(sessionA.id))
    const duplicate = execute(agentOf(sessionA.id))
    // The duplicate is refused BEFORE Host dispatch/create: it never reuses the
    // first result and never fabricates a Session.
    const duplicateResult = await duplicate
    assert.equal(duplicateResult?.result.kind, 'error', 'the second concurrent /new must be a refusal')
    assert.match(duplicateResult?.result.text ?? '', /a fresh session is already starting/,
      'the refusal says the operation is already pending')
    await createStartedPromise
    assert.equal(harness.createdSessions.length, 0, 'neither intent has committed yet')
    releaseCreate()
    assert.equal((await first)?.result.kind, 'success', 'the first intent commits')
    await waitUntil('exactly one fresh Session', () => harness.createdSessions.length === 1, 15_000)
    const sessionB = harness.createdSessions[0]!.id
    const scopeB = await waitUntilReplacementPresented(owned.pane, scopeA, 'B publication')
    assert.equal(harness.createdSessions.length, 1, 'the overlap produced exactly ONE child Session')
    assert.ok(!liveDockNotices(owned.pane).includes('already starting'),
      'the refusal belongs to the duplicate command card, never a success notice')

    // A LATER, settled /new starts normally: the in-flight marker was released
    // at the true terminal settlement.
    const retry = await execute(agentOf(sessionB))
    assert.equal(retry?.result.kind, 'success', 'a settled /new still creates')
    await waitUntil('the second fresh Session', () => harness.createdSessions.length === 2, 15_000)
    const sessionC = harness.createdSessions[1]!.id
    assert.notEqual(sessionC, sessionB)
    await waitUntilReplacementPresented(owned.pane, scopeB, 'C publication')
  } finally {
    releaseCreate()
    // Bounded fixture teardown (the owned runner is closed, not a timing window).
    await owned.settle()
  }
})

test('a failed /new releases the in-flight marker, reports the stopped old Turn, and a retry commits', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-b3-c-new-retry-')
  const sessionA = fakeSession({
    id: 'b3-c-new-retry-a',
    header: { id: 'b3-c-new-retry-a', cwd: home, createdAt: 0, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('A standing state'),
  })
  // A RUNNING old owner: the navigation stop is accepted AND its quiesce
  // completes before the create, so the later create failure may say the old
  // Turn was stopped and cannot be resumed.
  const idleGates = new Map<string, Promise<void>>()
  const releaseIdle = new Map<string, () => void>()
  const { owned, harness } = await bootB3Tsp({ life, home, standing: sessionA, resume: sessionA.id, idleGates })
  try {
    // A is the presented main subject: the wire really paints A's OWN folded
    // history, and the scope it was painted under is the marker every later
    // replacement is measured against.
    const scopeA = await waitUntilMainPresents(owned.pane, 'A standing state')
    idleGates.set(sessionA.id, new Promise<void>(resolve => { releaseIdle.set(sessionA.id, resolve) }))
    life.defer(() => { releaseIdle.get(sessionA.id)?.() })
    const agents = harness.agents as { create: (options: { sessionId: string }) => Promise<unknown> }
    const originalCreate = agents.create
    let failOnce = true
    agents.create = async options => {
      if (failOnce) {
        failOnce = false
        throw new Error('controlled create failure')
      }
      return originalCreate.call(agents, options)
    }
    life.defer(() => { agents.create = originalCreate })
    const execute = (agent: unknown): Promise<{ result: { kind: string; text?: string } } | undefined> =>
      (harness.commands as { execute(agent: unknown, line: string): Promise<{ result: { kind: string; text?: string } } | undefined> })
        .execute(agent, '/new')

    const failed = await execute(liveAgentOf(harness, sessionA.id))
    assert.equal(failed?.result.kind, 'error', 'a failed create is a failure, never a silent success')
    assert.match(failed?.result.text ?? '', /controlled create failure/)
    assert.match(failed?.result.text ?? '', /old turn stopped \(cannot resume\)/,
      'the failure must state that the quiesced old Turn is not rolled back')
    assert.doesNotMatch(failed?.result.text ?? '', /turn stop requested \(not yet confirmed\)/,
      'the quiesce completed before the failure, so the stronger claim is the true one')
    assert.equal(harness.createdSessions.length, 0, 'no child was published')
    await waitUntil('A stays the presented Main', () =>
      !hydrationPending(owned.pane) && presentedScope(owned.pane) === scopeA, 15_000)
    assert.equal(harness.retirementEvents.filter(event => event === `dispose:${sessionA.id}`).length, 0,
      'a pre-create failure must not retire the still-current old owner')

    // The marker was released by the true terminal settlement: the retry works.
    const retry = await execute(liveAgentOf(harness, sessionA.id))
    assert.equal(retry?.result.kind, 'success', 'the retry after a failed /new starts normally')
    await waitUntil('the retry child', () => harness.createdSessions.length === 1, 15_000)
    const sessionB = harness.createdSessions[0]!.id
    await waitUntilReplacementPresented(owned.pane, scopeA, 'B publication')
    assert.equal(harness.retirementEvents.filter(event => event === `dispose:${sessionA.id}`).length, 1,
      'the committed retry retires A exactly once')
  } finally {
    releaseIdle.get(sessionA.id)?.()
    // Bounded fixture teardown (the owned runner is closed, not a timing window).
    await owned.settle()
  }
})

test('an accepted stop whose quiesce fails reports "requested, not confirmed" — never a stopped Turn', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-b3-c-new-quiesce-fail-')
  const sessionA = fakeSession({
    id: 'b3-c-new-quiesce-fail-a',
    header: { id: 'b3-c-new-quiesce-fail-a', cwd: home, createdAt: 0, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('A standing state'),
  })
  const { owned, harness } = await bootB3Tsp({ life, home, standing: sessionA, resume: sessionA.id })
  try {
    // A is the presented main subject: the wire really paints A's OWN folded
    // history, and the scope it was painted under is the marker every later
    // replacement is measured against.
    const scopeA = await waitUntilMainPresents(owned.pane, 'A standing state')
    const agent = liveAgentOf(harness, sessionA.id) as unknown as { whenIdle: () => Promise<void> }
    const originalWhenIdle = agent.whenIdle
    // The Host ACCEPTED the cancellation (committed) but the pre-commit
    // quiesce fails: the old Turn's completion is NOT confirmed.
    agent.whenIdle = async () => { throw new Error('controlled quiesce failure') }
    life.defer(() => { agent.whenIdle = originalWhenIdle })
    const result = await commandOf(owned, 'new')() as { kind: string; text?: string }
    assert.equal(result.kind, 'error', 'the transition failure is reported')
    assert.match(result.text ?? '', /controlled quiesce failure/)
    assert.match(result.text ?? '', /turn stop requested \(not yet confirmed\)/,
      'an accepted stop is only a request until the quiesce completes')
    assert.doesNotMatch(result.text ?? '', /old turn stopped \(cannot resume\)/,
      'the failure must not claim the old Turn already stopped')
    assert.equal(harness.createdSessions.length, 0, 'no child is published on a quiesce failure')
    // "A stays current" as two wire facts: the wire never painted any other
    // subject's Main, and A's own scope is still what it presents.
    assert.deepEqual(presentedScopes(owned.pane), [scopeA], 'no replacement subject was ever painted')
    assert.equal(presentedScope(owned.pane), scopeA, 'A stays current')
  } finally {
    // Bounded fixture teardown (the owned runner is closed, not a timing window).
    await owned.settle()
  }
})

// ── WS-2: the Host Workspace pre-selection precedes /new's navigation stop ──

test('a refused /new Host Workspace preflight never stops the old owner, creates no Session, and keeps the draft', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-ws2-new-preflight-')
  const sessionA = fakeSession({
    id: 'ws2-new-preflight-a',
    // A historical Session with neither membership nor a persisted directory:
    // the pre-selection cannot name a Host Workspace, so it must refuse BEFORE
    // the navigation stop.
    header: { id: 'ws2-new-preflight-a', cwd: '', createdAt: 0, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('A standing state'),
  })
  const { owned, harness } = await bootB3Tsp({ life, home, standing: sessionA, resume: sessionA.id })
  try {
    const scopeA = await waitUntilMainPresents(owned.pane, 'A standing state')
    const result = await commandOf(owned, 'new')() as { kind: string; text?: string }
    assert.equal(result.kind, 'error', 'an unresolvable Host Workspace is a reported failure')
    assert.match(result.text ?? '', /no Host recorded workspace directory/u)
    assert.equal(harness.createdSessions.length, 0, 'no Session was dispatched')
    assert.equal(harness.retirementEvents.some(event =>
      event === `cancel:${sessionA.id}` || event === `flush:${sessionA.id}` || event === `dispose:${sessionA.id}`), false,
    'the old owner was never stopped, flushed or retired')
    // "A stays current" as wire facts: no replacement was ever painted.
    assert.deepEqual(presentedScopes(owned.pane), [scopeA], 'no replacement subject was ever painted')
    assert.equal(presentedScope(owned.pane), scopeA, 'A stays current')
  } finally {
    // Bounded fixture teardown (the owned runner is closed, not a timing window).
    await owned.settle()
  }
})

test('the real /new uses the captured Session Host Workspace membership, never the launch cwd', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-ws2-new-membership-')
  const sessionA = fakeSession({
    id: 'ws2-new-membership-a',
    header: { id: 'ws2-new-membership-a', cwd: home, createdAt: 0, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('A standing state'),
  })
  const { owned, harness, ctx } = await bootB3Tsp({ life, home, standing: sessionA, resume: sessionA.id })
  try {
    const scopeA = await waitUntilMainPresents(owned.pane, 'A standing state')
    // A LEGAL Host membership: the Workspace's canonical path equals the
    // Session's persisted header cwd (the real registry rejects any other
    // combination). The Client launch directory is a DIFFERENT directory, so a
    // `/new` that used `runner.cwd`/the launch cwd would create the child
    // elsewhere; the cross-Workspace launch-vs-membership case is covered on the
    // real OS wire by the split-process lane (Client cwd C -> Session A -> /new).
    const workspaceDir = home
    const registry = ctx.get('workspaceRegistry') as {
      create(path: string): Promise<{
        readonly id: string
        readonly path: string
        readonly sessionIds: string[]
        attachSession(sessionId: unknown): Promise<void>
      }>
    }
    const workspaceY = await registry.create(workspaceDir)
    await workspaceY.attachSession(sessionA.id)
    const before = [...workspaceY.sessionIds]
    assert.notEqual(process.cwd(), home, 'the launch directory must differ from the Workspace path')

    const result = await commandOf(owned, 'new')() as { kind: string; text?: string }
    assert.equal(result.kind, 'success', `the /new must commit: ${result.text ?? ''}`)
    await waitUntil('the fresh Session', () => harness.createdSessions.length === 1, 15_000)
    const child = harness.createdSessions[0]!
    assert.equal(child.header.cwd, workspaceY.path,
      'the durable cwd is the captured Session’s Host membership, never the Client launch directory')
    assert.notEqual(child.header.cwd, process.cwd(),
      'the /new Session must not inherit the Client launch directory')
    await waitUntilReplacementPresented(owned.pane, scopeA, 'B publication')
    assert.deepEqual(workspaceY.sessionIds, [child.id, ...before],
      'the fresh Session is attached to the SAME Workspace as its source')
  } finally {
    // Bounded fixture teardown (the owned runner is closed, not a timing window).
    await owned.settle()
  }
})

// ── command-backed /new: the replaced Session's own settlement must land ────

test('/new keeps the replaced Session attached until the command executor appends command/done', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-new-command-settlement-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  const source = fakeSession({
    id: 'new-command-settlement-source',
    header: { id: 'new-command-settlement-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('source answer'),
  })
  const harness = makeHarness(home, source)
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const app = probe.apps.at(-1)
  assert.ok(app, 'the production runner must create a TuiApp')

  // The REAL TUI submission path (not the bare registered handler): the Direct
  // command plane owns `/new`, so the official executor appends `command/run`
  // to A before the handler and `command/done` to the SAME A after it settles.
  app.setDraft('/new')
  ;(app as unknown as { submitDraft(): void }).submitDraft()
  await waitUntil('the /new child Session', () => harness.createdSessions.length === 1, 15_000)
  const child = harness.createdSessions[0]!
  assert.notEqual(child.id, source.id, '/new publishes a DIFFERENT Session')
  await waitUntil('the source command/done append', () =>
    harness.commandSettlements.some(entry => entry.sessionId === source.id && entry.phase === 'done'), 15_000)
  await waitUntil('the replaced owner retirement', () =>
    harness.retirementEvents.includes(`dispose:${source.id}`), 15_000)

  // The executor's `command/done` must land while A still owns its Session
  // store: retiring A inside the `/new` handler detaches it first, and the
  // append then throws "cannot append outside a SessionStore".
  const settlements = harness.commandSettlements.filter(entry => entry.sessionId === source.id)
  assert.deepEqual(settlements.map(entry => entry.phase), ['run', 'done'],
    `the replaced Session keeps exactly one run/done pair: ${JSON.stringify(harness.commandSettlements)}`)
  assert.equal(settlements.at(-1)?.ownerLive, true,
    'the replaced owner must stay attached through the command/done append')

  // The REAL durable pairing on A: same commandId, success, run before done.
  const log = source.snapshotEvents() as unknown as Array<{ type: string; seq: number; data: Record<string, unknown> }>
  const runs = log.filter(entry => entry.type === 'command/run')
  const dones = log.filter(entry => entry.type === 'command/done')
  assert.equal(runs.length, 1, `A must persist exactly one command/run: ${JSON.stringify(log.map(entry => entry.type))}`)
  assert.equal(dones.length, 1, `A must persist exactly one command/done: ${JSON.stringify(log.map(entry => entry.type))}`)
  assert.equal(dones[0]!.data.commandId, runs[0]!.data.commandId, 'the done appends must name the run command')
  assert.equal(dones[0]!.data.kind, 'success', 'the /new command settled successfully')
  assert.ok(runs[0]!.seq < dones[0]!.seq, 'the run appends before the done')

  // The ONE causal timeline (the harness records the executor appends and the
  // retirement phases into the same array): A is retired only AFTER its own
  // command/done, exactly once.
  const events = harness.retirementEvents
  assert.ok(events.indexOf(`dispose:${source.id}`) > events.indexOf(`command-done:${source.id}`),
    `A must be retired after its command/done: ${JSON.stringify(events)}`)
  assert.equal(events.filter(event => event === `dispose:${source.id}`).length, 1,
    'the replaced owner is disposed exactly once')
  assert.equal((harness.agents as { get(id: string): unknown }).get(source.id), undefined,
    'no live owner may remain for the replaced Session')
})

test('a teardown during /new\'s command/done window waits for the replaced Session retirement', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-new-command-teardown-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  let releaseSettlement!: () => void
  let signalSettlementReached!: () => void
  const settlementReached = new Promise<void>(resolve => { signalSettlementReached = resolve })
  const source = fakeSession({
    id: 'new-command-teardown-source',
    header: { id: 'new-command-teardown-source', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('source answer'),
  })
  const harness = makeHarness(home, source)
  // Hold the executor's post-handler `command/done` append open: the fresh
  // Session is already committed, A's own settlement is not.
  ;(harness.commands as { settlementGate?: () => Promise<void> }).settlementGate = async () => {
    signalSettlementReached()
    await new Promise<void>(resolve => { releaseSettlement = resolve })
  }
  // A held gate always has a fallback release: a failed assertion must never
  // park the teardown's command-settlement wait forever.
  life.defer(() => { releaseSettlement?.() })
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const app = probe.apps.at(-1)
  assert.ok(app, 'the production runner must create a TuiApp')

  app.setDraft('/new')
  ;(app as unknown as { submitDraft(): void }).submitDraft()
  await settlementReached
  // Bounded observation window: the fresh Session must be committed here.
  await settle()
  assert.equal(harness.createdSessions.length, 1, 'the fresh Session is committed before its window closes')
  const child = harness.createdSessions[0]!
  assert.equal(harness.retirementEvents.filter(event => event === `dispose:${source.id}`).length, 0,
    'the replaced owner must not be retired while its command/done is pending')

  // Tear the surface down in that exact window: the exit waits for the pending
  // command settlement, so it cannot dispose A first.
  const disposal = fiber.dispose()
  // Bounded observation window: the blocked teardown must not dispose A here.
  await settle()
  assert.equal(harness.retirementEvents.filter(event => event === `dispose:${source.id}`).length, 0,
    'teardown must not retire the replaced owner before its own command/done')

  releaseSettlement()
  await disposal
  // Bounded observation window: the deferred retirement settles before teardown ends.
  await settle()

  const settlements = harness.commandSettlements.filter(entry => entry.sessionId === source.id)
  assert.deepEqual(settlements.map(entry => entry.phase), ['run', 'done'],
    'the executor still settles the replaced Session command')
  assert.equal(settlements.at(-1)?.ownerLive, true,
    'teardown must not detach the replaced Session before its command/done')
  assert.equal(harness.retirementEvents.filter(event => event === `dispose:${source.id}`).length, 1,
    'the replaced owner is retired exactly once at the command settlement')
  assert.equal(harness.retirementEvents.filter(event => event === `dispose:${child.id}`).length, 1,
    'teardown then retires the committed current Session exactly once')
})

// ── the deferred window cannot re-wake the replaced Agent ───────────────────

test('a prompt queued while the replaced owner awaits command/done is delivered to the committed child, never to A', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-new-deferred-no-wake-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  let releaseSettlement!: () => void
  let signalSettlementReached!: () => void
  const settlementReached = new Promise<void>(resolve => { signalSettlementReached = resolve })
  const source = fakeSession({
    id: 'new-deferred-no-wake-a',
    header: { id: 'new-deferred-no-wake-a', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('A standing state'),
  })
  const harness = makeHarness(home, source)
  // PR-acceptance ON: the fake Direct agent COMMITS prompts, so a delivery
  // assertion is positive evidence about the writer's Agent resolution — not
  // the vacuous negative a rejecting fixture produces.
  harness.promptAcceptance.value = true
  ;(harness.commands as { settlementGate?: () => Promise<void> }).settlementGate = async () => {
    signalSettlementReached()
    await new Promise<void>(resolve => { releaseSettlement = resolve })
  }
  // A held gate always has a fallback release: a failed assertion must never
  // park the teardown's command-settlement wait forever.
  life.defer(() => { releaseSettlement?.() })
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const app = probe.apps.at(-1)
  assert.ok(app, 'the production runner must create a TuiApp')

  app.setDraft('/new')
  ;(app as unknown as { submitDraft(): void }).submitDraft()
  await settlementReached
  // Bounded observation window: the fresh Session is committed here.
  await settle()
  const child = harness.createdSessions[0]!
  assert.equal(harness.retirementEvents.includes(`dispose:${source.id}`), false,
    'the replaced owner is in the deferred window')

  // A prompt typed against the SAME surface while the settlement is held.
  // The submit FIFO serializes it behind the in-flight command, so it is
  // admitted only after the settlement — the Direct writer then resolves the
  // Agent through the ownership core's CURRENT owner (B). If that fence were
  // broken (resolving the still-attached A), the delivery below would land on
  // A and wake it: exactly the reviewed hazard.
  app.setDraft('hello after /new')
  ;(app as unknown as { submitDraft(): void }).submitDraft()
  // Bounded observation window: the queued prompt is parked behind the FIFO here.
  await settle()
  assert.equal(harness.delivered.length, 0,
    `nothing is delivered while the command settlement holds the FIFO: ${JSON.stringify(harness.delivered)}`)
  const runMarkers = harness.retirementEvents.filter(event => event.startsWith('command-run:'))
  assert.deepEqual(runMarkers, [`command-run:${source.id}`],
    `only the /new command itself may start in this window: ${JSON.stringify(harness.retirementEvents)}`)

  releaseSettlement()
  // Bounded drain: the FIFO releases, the deferred retirement runs.
  await waitUntil('the queued prompt is delivered', () => harness.delivered.length === 1, 15_000)
  await waitUntil('the deferred retirement', () =>
    harness.retirementEvents.includes(`dispose:${source.id}`), 15_000)
  // THE routing assertion: the real writer delivered the queued prompt to the
  // CURRENT owner B — never to the still-attached-but-replaced A.
  assert.equal(harness.delivered[0]!.sessionId, child.id,
    `the queued prompt must be delivered to the committed child, never the replaced Session: ${JSON.stringify(harness.delivered)}`)
  const aLog = source.snapshotEvents() as unknown as Array<{ type: string }>
  assert.ok(!aLog.some(entry => entry.type === 'user/message'),
    "A's durable log carries no user message from the deferred window")
  // The keepInbox navigation cancel precedes the window and is the ONLY
  // cancel: A was never re-woken and never re-driven inside it.
  assert.equal(harness.retirementEvents.filter(event => event === `cancel:keepInbox:${source.id}`).length, 1,
    'exactly the one navigation stop, never a retirement cancel inside the window')
})

// ── the deferred source release blocks a reopen of the replaced Session ────

test('a reopen of the Session a /new command replaced waits for its deferred release', async () => {
  const events: string[] = []
  const diagnostics: Array<{ readonly message: string; readonly fields?: Record<string, unknown> }> = []
  const diag: Diag = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: (message, fields) => { diagnostics.push({ message, fields }) },
    dispose: () => {},
  }
  /** One Direct-shaped attachment: the Agent identity plus its handle. */
  const attach = (sessionId: string): SessionHandle => {
    const session = fakeSession({
      id: sessionId,
      header: { id: sessionId, cwd: '/workspace', createdAt: 0, version: SESSION_FORMAT_VERSION },
      events: sessionEvents(`${sessionId} answer`),
    })
    const agent = fakeAgent(session, undefined, events)
    return {
      session,
      direct: { agent, ownerHandle: { dispose: async () => { events.push(`dispose:${sessionId}`) } } },
    } as unknown as SessionHandle
  }

  let disposed = false
  const core = createSessionOwnershipCore({
    isSurfaceDisposed: () => disposed,
    resetForGeneration: () => {},
  })
  const registry = createDirectOwnerRegistry(() => core.owner())
  const retirement = createDirectOwnerRetirement({
    owners: registry,
    diag,
    isLifecycleAborted: () => false,
    drainContinuableDescendants: async () => {},
    flushSession: async () => {},
    parkHandle: () => {},
    takeAllParkedOwners: () => [],
  })
  const lifecycle: SessionLifecycle = {
    resolveWorkspace: async intent => ({ workspaceId: 'ws', path: intent.kind === 'host-path' ? intent.path : '/workspace' }),
    create: async request => {
      if (request.capture !== undefined || request.sessionId === undefined) throw new Error('fixture expects a fresh create')
      return { ownership: 'current', outcome: { kind: 'created', handle: attach(request.sessionId) } }
    },
    // The Direct adapter's own open shape: the pending owner release is awaited
    // through the SAME ledger seam bootstrap wires as the Direct pool's
    // `waitForRelease` (`ownership.waitForOwnerRelease`). The real adapter's
    // wait/cancel behavior is covered by the Direct lifecycle tests.
    open: async request => {
      await core.waitForOwnerRelease(request.sessionId)
      events.push(`resume:${request.sessionId}`)
      return { ownership: 'current', outcome: { kind: 'opened', handle: attach(request.sessionId) } }
    },
    fork: async () => ({ ownership: 'current', outcome: { kind: 'unavailable', message: 'fork is not used by this fixture' } }),
  }
  const surface: SessionRuntimeSurface = {
    warnRetirement: () => {},
    warnRetirementSkipped: () => {},
    isSurfaceDisposed: () => disposed,
    beginOpening: () => undefined,
    clearOpening: () => {},
    settlePendingQueueRecalls: () => {},
    settleLocalSubmitAck: () => {},
    resetSubmitLatency: () => {},
    setCompletionOwner: () => {},
    initLiveSession: async owner => { events.push(`init:${registry.sessionId(owner)}`) },
    refreshLiveCatalog: async owner => { events.push(`catalog:${registry.sessionId(owner)}`) },
    reportSwitch: (from, to) => { events.push(`switch:${from ?? '(none)'}->${registry.sessionId(to)}`) },
    clearUnpinnedDrafts: () => {},
    dropOutgoingActiveDraft: () => {},
    withdrawReplacedPresentation: () => {},
    beginInputHistoryScope: () => {},
    bindInputRecallScope: () => {},
    retireStaleModelPicker: () => {},
    retireStaleHistorySeat: () => {},
    reportSwitchFailure: () => {},
    warnCommittedDurability: () => {},
    launchComposition: async () => ({ composition: {} }),
    setResumeFailure: () => {},
    clearResumeFailure: () => {},
    reportFirstSessionCreateFailure: () => {},
    notifyResumeFailure: () => {},
    awaitPendingDefaultWrite: async () => {},
    newSessionId: () => 'session-first',
    initialWorkspaceIntent: () => ({ kind: 'host-path', path: '/workspace' }),
    currentOpening: () => undefined,
    resetOpening: () => {},
  }
  const runtime = bindSessionRuntime(core, {
    owners: registry,
    retirement,
    lifecycle,
    lifecycleSignal: new AbortController().signal,
    surface,
    isScopeCurrent: () => true,
    archiveEligibility: () => 'current',
    captureScope: () => ({ sessionId: core.currentSessionId() }) as SessionScope,
    diag,
  })

  // A is the live Session; the command window is open (the DSH executor still
  // owns A's `command/done` append), and the ordinary transition commits B.
  runtime.publishResumedOwner(attach('session-a'), () => undefined)
  runtime.beginCommandSettlement()
  const handleB = attach('session-b')
  const transition = await runtime.transitionTo({
    target: { id: 'session-b' },
    create: async () => handleB,
  })
  assert.equal(transition.ok, true, `the ordinary transition still commits: ${JSON.stringify(transition)}`)
  assert.equal(core.currentSessionId(), 'session-b')
  assert.equal(events.includes('dispose:session-a'), false,
    'a command-window transition defers the replaced owner’s physical retirement')

  // The reopen of A must wait for the EXACT deferred release: the adapter open
  // cannot resume A before A is disposed, and it must not create a second live
  // owner for the same id.
  const opening = lifecycle.open({ sessionId: 'session-a' })
  // Bounded observation window: the open has reached its release wait here.
  await settle()
  assert.equal(events.includes('resume:session-a'), false,
    `the reopen must not resume the replaced Session while its release is pending: ${JSON.stringify(events)}`)
  assert.equal(events.includes('dispose:session-a'), false,
    'the release is only settled by the command settlement')

  await runtime.settleCommandSettlement()
  const opened = await opening
  assert.equal(opened.outcome.kind, 'opened', 'the reopen completes once the release settles')
  assert.equal(events.filter(event => event === 'dispose:session-a').length, 1,
    'the replaced owner is retired exactly once')
  assert.ok(events.indexOf('dispose:session-a') < events.indexOf('resume:session-a'),
    `A must be disposed BEFORE its reopen resumes it: ${JSON.stringify(events)}`)
  assert.deepEqual(diagnostics, [], 'a clean deferred retirement emits no failure diagnostic')
  disposed = true
})

// ── the deferred retirement of a command-backed /new fails honestly ────────

test('/new reports a deferred old-owner retirement failure with both Session identities and still releases the pin', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-new-deferred-dispose-fail-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const diagFile = join(home, 'diag.log')
  process.env.DSH_PI_TUI_LOG = diagFile
  life.defer(() => { delete process.env.DSH_PI_TUI_LOG })
  const probe = installProbe()
  life.defer(probe.restore)
  let context: Context | undefined
  let fiber: { dispose: () => Promise<unknown> } | undefined
  life.defer(() => { if (context !== undefined) return disposeContext(context) })
  life.defer(() => { if (fiber !== undefined) return fiber.dispose() })

  const source = fakeSession({
    id: 'new-deferred-dispose-fail-a',
    header: { id: 'new-deferred-dispose-fail-a', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('A standing state'),
  })
  const harness = makeHarness(home, source)
  // The /new-created child is a DIFFERENT Session: failing only A's dispose
  // keeps the failure injected exactly at the deferred old-owner retirement.
  harness.disposeFailures.add(source.id)
  context = new Context()
  fiber = await mountRunner(context, home, harness, { sessionId: source.id }, { sessionId: source.id })
  const app = probe.apps.at(-1)
  assert.ok(app, 'the production runner must create a TuiApp')

  app.setDraft('/new')
  ;(app as unknown as { submitDraft(): void }).submitDraft()
  await waitUntil('the fresh Session', () => harness.createdSessions.length === 1, 15_000)
  const child = harness.createdSessions[0]!
  await waitUntil('A\'s failed dispose attempt', () =>
    harness.retirementEvents.includes(`dispose:${source.id}`), 15_000)

  // The command still settled completely: A's run/done pair landed (the done
  // append needed A attached), and the settlement completed despite the
  // deferred retirement failure — a failed phase never hangs the FIFO.
  const settlements = harness.commandSettlements.filter(entry => entry.sessionId === source.id)
  assert.deepEqual(settlements.map(entry => entry.phase), ['run', 'done'],
    'the replaced Session command must still settle')
  assert.equal(settlements.at(-1)?.ownerLive, true,
    'the replaced owner stayed attached through its command/done')

  // The failure keeps BOTH Session identities and the child-committed fact; a
  // contained retirement failure is never rewritten as a clean success.
  const diagText = existsSync(diagFile) ? readFileSync(diagFile, 'utf8') : ''
  assert.match(diagText, /ERROR[^\n]*old-owner retirement failed \(child committed\)/u,
    `the deferred retirement failure must be diagnosed: ${JSON.stringify(diagText.slice(-800))}`)
  assert.ok(diagText.includes(source.id) && diagText.includes(child.id),
    `the diagnostic names BOTH the replaced and the committed Session: ${JSON.stringify(diagText.slice(-800))}`)

  // The pin was released with the contained failure: a reopen of A proceeds
  // instead of waiting forever (the handle leaked, but the ledger settled).
  app.setDraft(`/resume ${source.id}`)
  ;(app as unknown as { submitDraft(): void }).submitDraft()
  await waitUntil('the reopen resume attempt', () => harness.resumeSessionIds.includes(source.id), 15_000)
})
