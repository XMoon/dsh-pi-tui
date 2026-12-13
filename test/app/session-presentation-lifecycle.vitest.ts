/**
 * Presentation lifecycle safety: the REAL `createSessionPresentation` owner's
 * generation reset is an INVALIDATION signal (the first-session creation bumps
 * it; a pre-publication failure bumps it while the old owner still stands), so
 * it must NEVER drop the user's active draft — the drop's real production
 * positions are the session runtime's committed post-publication sites (pinned
 * by `test/app/session-runtime-remote-owner-handoff.vitest.ts`).
 *
 * This witness exists because the surrounding owner-handoff suite only injects
 * a MOCK `resetForGeneration` (it cannot observe the real presentation reset),
 * and the Tern suites drive the renderer's hydration/clear seam directly. Only
 * this test calls the production `resetForGeneration` and observes the real
 * `clearActiveDraft` seam.
 * @module @xmoon76/dsh-pi-tui/session-presentation-lifecycle.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { sessionEvents } from '../support/runner-harness.ts'
import { createSessionPresentation, type RemoteHydrationOutcome, type SessionPresentationEvent } from '../../src/app/surface/session-presentation.ts'
import { displaySeamStub } from '../support/display-seam-stub.ts'
import { createEventRouting } from '../../src/app/surface/event-routing.ts'
import { toolSummaryKeys } from '../../src/tui/transcript/tool-presentation.ts'
import { createOpeningJournal } from '../../src/app/surface/opening-journal.ts'
import type { PresentationReadSnapshot } from '../../src/runtime/presentation-read-port.ts'
import type { Diag } from '../../src/runtime/process/diagnostics.ts'

/**
 * The REAL Remote-branch presentation owner over a controlled window and
 * generation, recording every active-draft clear the presentation issues.
 */
function harness(options: {
  /** S3-R0: the controllable read→commit proof (undefined = superseded). */
  readonly refoldProof?: (
    sessionId: string,
    revision: number,
  ) => { readonly generation: unknown; readonly binding: unknown; readonly revision: number } | undefined
  /** S3-R0: a deterministic read gate (no sleeps). The read captures the
   *  CURRENT window at start and awaits this before returning it. */
  readonly readGate?: () => Promise<void> | undefined
  /** RFL-007: the official `running` bit the working fold defers to. */
  readonly running?: () => boolean | undefined
  /** Observe a transport replacement inside the committed presentation sink. */
  readonly duringCommit?: () => void
  /** RFL-007: the projected plan authority. */
  readonly plan?: () => boolean
  /** S3-R0: the transport identity seams (a stale token during the read is what
   *  makes `initLiveRemoteSession` return undefined). */
  readonly transport?: {
    readonly capture: (sessionId: string) => unknown
    readonly current: (sessionId: string, token: unknown) => boolean
  }
} = {}): {
  setWindow(events: readonly Record<string, unknown>[], hasMore: boolean, revision?: number): void
  /** The hydrate outcome: undefined means the commit was fenced out. */
  coldHydrate(): Promise<RemoteHydrationOutcome | undefined>
  /** S3-R0: the committed proof (or undefined when the read was superseded). */
  rehydrate(options?: { readonly measure?: boolean }): Promise<{
     readonly proof: { readonly generation: unknown; readonly binding: unknown; readonly revision: number }
     readonly hasMore: boolean
   } | undefined>
  resetForGeneration(): void
  draftClears(): number
  /** The live presentation bridge (fold identity is the commit witness). */
  presentation: ReturnType<typeof createSessionPresentation<SessionPresentationEvent>>
  /** Every `applyResumedCompaction` commit (external review RFL-001 witness). */
  resumedCompactions(): ReadonlyArray<{ id: string | undefined; active: boolean; phase?: string; baselineWorking?: boolean }>
  /** Every working-fold seed the reconcile published (RFL-007). */
  workingSeeds(): ReadonlyArray<{ sessionId: string; transportToken: unknown; fold: boolean; proven: boolean }>
  /** Every deferred context measurement (RFL-007). */
  initialMeasurements(): readonly string[]
  /** How many times the reconcile marked the context dirty (RFL-009). */
  contextDirty(): number
  /** Every explicit measurement reason the reconcile requested (RFL-009). */
  contextRefreshes(): readonly string[]
  /** Every status-fact commit (RFL-007 planMode witness). */
  statusFacts(): ReadonlyArray<Record<string, unknown>>
  searchCoverage(): readonly string[]
} {
  let window: PresentationReadSnapshot | undefined
  let generation = 0
  const app = {
    setBusy: () => {}, setWorking: () => {}, setPlanMode: () => {},
    setSessionTitle: () => {}, setTodoSummary: () => {}, clearLocalMessages: () => {},
    clearNotify: () => {}, clearExitConfirmation: () => {}, setSearchResult: () => {},
    clearSessionOverrides: () => {}, resetInputHistory: () => {},
  }
  const journal = createOpeningJournal<Record<string, unknown>>()
  /** The active-draft drop seam: every call is a dropped user draft. */
  let draftClears = 0
  /** RFL-001 (external review): every resumed-compaction commit the surface saw. */
  const resumedCompactions: Array<{ id: string | undefined; active: boolean; phase?: string; baselineWorking?: boolean }> = []
  /** RFL-007 (internal review): every working-fold seed the commit published. */
  const workingSeeds: Array<{ sessionId: string; transportToken: unknown; fold: boolean; proven: boolean }> = []
  /** RFL-007: every deferred context measurement the tail scheduled. */
  const initialMeasurements: string[] = []
  /** RFL-009: the live `compaction/end` measurement contract (dirty -> measure). */
  let contextDirty = 0
  const contextRefreshes: string[] = []
  /** Every status-fact commit (planMode and friends). */
  const statusFacts: Array<Record<string, unknown>> = []
  const searchCoverage: string[] = []
  const surface = {
    app,
    openingJournal: journal,
    display: displaySeamStub({
      clearActiveDraft: () => { draftClears += 1 },
      commitStatusFacts: (facts: Record<string, unknown>) => { statusFacts.push(facts) },
    }),
    resetSearchPresentation: () => {}, resetTasks: () => {}, resetPendingPresentation: () => {},
    setTranscriptSearchCoverage: (coverage: string) => { searchCoverage.push(coverage) },
    applyResumedCompaction: (id: string | undefined, active: boolean, phase: string | undefined, baselineWorking: boolean) => {
      // The REAL aggregate call carries the working baseline: the reconcile's
      // working/busy facts are published through this ONE settle, not as a
      // separate status-facts commit.
      resumedCompactions.push({ id, active, phase, baselineWorking })
    },
    repaint: () => {}, refreshPendingInput: () => { options.duringCommit?.() },
    refreshTasks: () => {}, refreshAgents: () => {},
  }
  const diag: Diag = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, dispose: () => {} } as unknown as Diag
  const presentation = createSessionPresentation<SessionPresentationEvent>({
    surface: surface as never,
    diag,
    summaryKeys: toolSummaryKeys,
    isCleanedUp: () => false,
    refreshStatusCheap: () => {},
    folds: { title: () => undefined },
    direct: {
      installModelSelection: () => {},
      assistantStreamBaselineFor: () => [],
      planActive: () => false,
      effectiveCwd: (agent) => agent.session.header.cwd,
    },
    status: {
      setGoalText: () => {}, refresh: () => {}, refreshTerminalTitle: () => {}, refreshTerminalCwd: () => {},
      updateWelcomeCard: () => {}, scheduleInitialMeasurement: (sessionId: string) => { initialMeasurements.push(sessionId) },
      markContextDirty: () => { contextDirty += 1 }, refreshContextMeasurement: (reason: string) => { contextRefreshes.push(reason) },
    },
    history: {
      rememberCwd: () => {}, currentCwd: () => '/c', records: () => [], setLastContent: () => {},
      readSessionRecall: async () => ({ entries: [], writeIds: [] }),
    },
    currentness: { captureGeneration: () => generation, isStillCurrent: () => true },
    commands: { register: () => {} },
    submission: { clearPending: () => {} },
    viewer: { resetAutoPop: () => {}, teardownForSessionSwap: () => {} },
    remote: {
      read: async () => {
        // The snapshot is captured at READ START, exactly like the official
        // reader: a held read answers the revision it started on.
        const captured = window
        const gate = options.readGate?.()
        if (gate !== undefined) await gate
        return captured
      },
      running: () => options.running === undefined ? false : options.running(),
      plan: () => {
        const active = options.plan?.() ?? false
        return active === undefined ? undefined : { active, pending: false }
      },
      isStillCurrent: (_sessionId, captured) => captured === generation,
      captureGeneration: () => generation,
      facts: () => ({}),
      ...(options.refoldProof === undefined ? {} : { windowRefoldProof: options.refoldProof }),
      ...(options.transport === undefined ? {} : {
        captureTransportToken: (sessionId: string) => options.transport!.capture(sessionId),
        isTransportTokenCurrent: (sessionId: string, token: unknown) => options.transport!.current(sessionId, token),
      }),
      seedWindowWorkingFold: input => { workingSeeds.push(input) },
    },
  })
  return {
    setWindow: (events, hasMore, revision = 1) => {
      window = {
        sessionId: 's',
        durableEvents: events as never,
        liveInputs: [],
        revision,
        coverage: hasMore ? 'bounded' : 'full',
        hasMore,
        loadingOlder: false,
        openState: 'open',
      }
    },
    coldHydrate: () => presentation.initLiveRemoteSession('s'),
    rehydrate: (options?: { readonly measure?: boolean }) => presentation.rehydrateFromWindow('s', options),
    resetForGeneration: () => {
      generation += 1
      presentation.resetForGeneration()
    },
    draftClears: () => draftClears,
    resumedCompactions: () => resumedCompactions,
    workingSeeds: () => workingSeeds,
    initialMeasurements: () => initialMeasurements,
    contextDirty: () => contextDirty,
    contextRefreshes: () => contextRefreshes,
    statusFacts: () => statusFacts,
    searchCoverage: () => searchCoverage,
    presentation,
  }
}

test('Remote search coverage follows only the official current Reader snapshot', async () => {
  const h = harness({ refoldProof: (_sessionId, revision) => ({ generation: 1, binding: {}, revision }) })
  h.setWindow([], false, 1)
  const cold = await h.coldHydrate() as { hasMore: boolean } | undefined
  assert.equal(cold?.hasMore, false,
    'the committed cold-hydrate outcome carries the official Reader hasMore=false fact')

  h.setWindow([], true, 2)
  const outcome = await h.rehydrate() as { proof: { revision: number }; hasMore: boolean } | undefined
  assert.equal(outcome?.proof.revision, 2)
  assert.equal(outcome?.hasMore, true,
    'a fenced refold carries its own Reader hasMore=true fact')
  h.resetForGeneration()
  assert.deepEqual(h.searchCoverage().at(-1), 'loaded-history',
    'a new Remote subject retires the old coverage fact before its Reader snapshot commits')

  const stale = harness({ refoldProof: () => undefined })
  stale.setWindow([], false, 3)
  await stale.coldHydrate()
  stale.setWindow([], true, 4)
  assert.equal(await stale.rehydrate(), undefined,
    'a Reader window whose read→commit proof is stale publishes no coverage outcome')
})

test('a transport rollover while cold hydration reads cannot replace the committed fold', async (t) => {
  let transportCurrent = true
  let gate: Promise<void> | undefined
  let release: (() => void) | undefined
  const h = harness({
    transport: {
      capture: () => ({ generation: 1, binding: {} }),
      current: () => transportCurrent,
    },
    readGate: () => gate,
  })
  h.setWindow([], false, 7)
  assert.notEqual(await h.coldHydrate(), undefined)
  const before = h.presentation.mainFolder()
  gate = new Promise<void>(resolve => { release = resolve })
  t.onTestFinished(() => { release?.() })
  h.setWindow([{ type: 'turn/start', data: { turn: 1 } }], false, 8)
  const pending = h.coldHydrate()
  transportCurrent = false
  release?.()
  assert.equal(await pending, undefined)
  assert.equal(h.presentation.mainFolder(), before)
})

test('cold hydration prefers complete durable history and otherwise uses the current running fact', async () => {
  const ended = [
    { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } },
    { type: 'turn/end', seq: 2, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  let running: boolean | undefined = true
  const h = harness({ running: () => running })
  const check = async (events: readonly Record<string, unknown>[], hasMore: boolean, working: boolean, proven: boolean) => {
    h.setWindow(events, hasMore)
    const outcome = await h.coldHydrate()
    assert.ok(outcome !== undefined)
    assert.equal(outcome.working, working)
    assert.equal(outcome.proven, proven)
    assert.equal(h.resumedCompactions().at(-1)?.baselineWorking, working)
  }
  await check(ended, false, false, true)
  await check(ended, true, true, false)
  running = false
  await check(ended.slice(0, 1), false, true, true)
  await check(ended.slice(0, 1), true, false, false)
  running = undefined
  await check([], true, false, false)
})

test('cold hydration cannot commit after a same-Session owner generation is replaced', async (t) => {
  let gate: Promise<void> | undefined
  let release: (() => void) | undefined
  const h = harness({ readGate: () => gate })
  h.setWindow([], false)
  assert.ok(await h.coldHydrate())
  gate = new Promise<void>(resolve => { release = resolve })
  t.onTestFinished(() => release?.())
  h.setWindow([{ type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } }], false)
  const pending = h.coldHydrate()
  h.resetForGeneration()
  const currentFold = h.presentation.mainFolder()
  const before = h.resumedCompactions().length
  release?.()
  assert.equal(await pending, undefined)
  assert.equal(h.presentation.mainFolder(), currentFold)
  assert.equal(h.resumedCompactions().length, before)
  gate = undefined
  assert.ok(await h.coldHydrate(), 'the current owner can still hydrate')
})

test('a transport change during the committed sink cannot restamp the hydrate outcome', async () => {
  const original = { generation: 1, binding: {} }
  const replacement = { generation: 2, binding: {} }
  let current = original
  const h = harness({
    transport: {
      capture: () => current,
      current: (_sessionId, token) => token === current,
    },
    duringCommit: () => { current = replacement },
  })
  h.setWindow([{ type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } }], false)
  const outcome = await h.coldHydrate()
  assert.ok(outcome !== undefined)
  assert.equal(current, replacement, 'the transport really changed in the sink')
  assert.equal(outcome.transportToken, original, 'the returned fold belongs to the captured transport')
  assert.equal(outcome.working, true)
})

test('a window reconcile re-derives the compaction routing state from the committed window', async (t) => {
  // External review RFL-001: the replace path used to run the full cold hydrate,
  // which also reset `compactingId` and the phase/busy/working presentation from
  // the log (`applyResumedCompaction`). The in-place reconcile must restore that
  // same state FROM THE SAME COMMITTED WINDOW, under the same fences.
  const h = harness({
    refoldProof: (_sessionId, revision) => ({ generation: 1, binding: {}, revision }),
  })
  h.setWindow([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'compaction/start', data: { compactionId: 'compact-1' } },
  ], false, 11)
  await h.coldHydrate()
  const afterCold = h.resumedCompactions().at(-1)
  assert.deepEqual(afterCold, { id: 'compact-1', active: true, phase: 'summarizing', baselineWorking: true },
    'the cold hydrate derives the live bracket with the same-event working baseline')

  // A reconcile whose window still carries the live bracket keeps it.
  h.setWindow([{ type: 'turn/start', data: { turn: 1 } }, { type: 'compaction/start', data: { compactionId: 'compact-1' } }], false, 12)
  const committed = await h.rehydrate()
  assert.notEqual(committed, undefined)
  assert.deepEqual(h.resumedCompactions().at(-1), { id: 'compact-1', active: true, phase: 'summarizing', baselineWorking: true },
    'the reconcile re-derives the still-live bracket from the committed window')

  // A reconcile whose window carries the END must clear the stale id.
  h.setWindow([
    { type: 'compaction/start', data: { compactionId: 'compact-1' } },
    { type: 'compaction/end', data: { compactionId: 'compact-1' } },
  ], false, 13)
  await h.rehydrate()
  assert.deepEqual(h.resumedCompactions().at(-1), { id: undefined, active: false, phase: 'idle', baselineWorking: false },
    'a compaction that ended during the outage is cleared, never left stale')

  // A REFUSED reconcile (superseded read) must not touch the state at all.
  let stale = false
  const refused = harness({
    refoldProof: (_sessionId, revision) => (
      stale ? undefined : { generation: 1, binding: {}, revision }
    ),
  })
  refused.setWindow([{ type: 'compaction/start', data: { compactionId: 'compact-3' } }], false, 21)
  assert.notEqual(await refused.coldHydrate(), undefined)
  const before = refused.resumedCompactions().length
  assert.ok(before > 0)
  stale = true
  refused.setWindow([{ type: 'compaction/end', data: { compactionId: 'compact-3' } }], false, 22)
  assert.equal(await refused.rehydrate(), undefined, 'a superseded read commits nothing')
  assert.equal(refused.resumedCompactions().length, before,
    'a refused reconcile never touches the compaction routing state')
})

test('the reconcile publishes the proven working fold, the plan projection and the compaction-end measurement', async (t) => {
  // The replace path used to run the full cold hydrate, which published the
  // working/busy fold, the projected plan mode and (via the event path) the
  // context measurement after a compaction end. The in-place reconcile must
  // publish the same side effects from the SAME committed window/facts.
  let running = false
  let plan = false
  const h = harness({
    refoldProof: (_sessionId, revision) => ({ generation: 1, binding: {}, revision }),
    running: () => running,
    plan: () => plan,
  })
  // A COMPLETE window with an open turn proves the fold from the log.
  h.setWindow([{ type: 'turn/start', data: { turn: 1 } }], false, 31)
  await h.coldHydrate()
  plan = true
  assert.notEqual(await h.rehydrate(), undefined)
  assert.deepEqual(h.workingSeeds().at(-1), {
    sessionId: 's',
    transportToken: { generation: 1, binding: {} },
    fold: true,
    proven: true,
  }, 'a complete window publishes the PROVEN log fold under the committed transport identity')
  assert.ok(h.statusFacts().some(facts => facts.planMode === true),
    'the projected plan authority is committed, never folded from the window')

  // A TRUNCATED window defers to the official `running` bit (never a guess).
  running = false
  h.setWindow([{ type: 'turn/start', data: { turn: 1 } }], true, 32)
  await h.rehydrate()
  assert.deepEqual(h.workingSeeds().at(-1), {
    sessionId: 's',
    transportToken: { generation: 1, binding: {} },
    fold: false,
    proven: false,
  }, 'a truncated window publishes the official running fallback as UNPROVEN')

  // A boundary that did NOT move (a compaction start alone is not a measure
  // event) stays measurement-free.
  const dirtyBeforeStart = h.contextDirty()
  h.setWindow([{ type: 'compaction/start', data: { compactionId: 'c1' } }], false, 33)
  await h.rehydrate()
  assert.equal(h.contextDirty(), dirtyBeforeStart, 'a compaction START alone does not measure')

  // RFL-009/011: a bracket whose START and END both landed during the outage
  // leaves the committed `active` flag unchanged (inactive -> inactive); the
  // measure-event identity is what notices it, and the reconcile runs the live
  // `compaction/end` contract (mark dirty -> measure).
  h.setWindow([
    { type: 'compaction/start', data: { compactionId: 'c1' } },
    { type: 'compaction/end', data: { compactionId: 'c1' } },
  ], false, 34)
  await h.rehydrate()
  assert.equal(h.contextDirty(), dirtyBeforeStart + 1, 'the swallowed bracket marks the context dirty')
  assert.deepEqual(h.contextRefreshes().at(-1), 'compaction-end',
    'and measures it through the live compaction-end contract')

  // RFL-009: a TURN that ended with no compaction at all is a measure boundary too.
  h.setWindow([
    { type: 'compaction/start', data: { compactionId: 'c1' } },
    { type: 'compaction/end', data: { compactionId: 'c1' } },
    { type: 'turn/start', data: { turn: 2 } },
  ], false, 35)
  await h.rehydrate()
  h.setWindow([
    { type: 'compaction/start', data: { compactionId: 'c1' } },
    { type: 'compaction/end', data: { compactionId: 'c1' } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ], false, 36)
  await h.rehydrate()
  assert.equal(h.contextDirty(), dirtyBeforeStart + 2, 'a turn that ended during the outage measures too')

  // Measure parity with the live fold, on a FRESH owner so the baseline is
  // unambiguous: a STALE end for an older compaction is not a measure boundary
  // (the live routing only measures a MATCHED settle), and the matched end then
  // measures exactly once.
  const parity = harness({ refoldProof: (_sessionId, revision) => ({ generation: 1, binding: {}, revision }) })
  parity.setWindow([{ type: 'turn/start', data: { turn: 1 } }], false, 81)
  await parity.coldHydrate()
  const parityBase = parity.contextDirty()
  parity.presentation.noteLiveMeasureEvent('s', { type: 'compaction/start', data: { compactionId: 'A2' } })
  parity.presentation.noteLiveMeasureEvent('s', { type: 'compaction/start', data: { compactionId: 'B2' } })
  parity.presentation.noteLiveMeasureEvent('s', { type: 'compaction/end', data: { compactionId: 'A2' } })
  parity.setWindow([
    { type: 'compaction/start', data: { compactionId: 'A2' } },
    { type: 'compaction/start', data: { compactionId: 'B2' } },
    { type: 'compaction/end', data: { compactionId: 'A2' } },
  ], false, 82)
  await parity.rehydrate()
  assert.equal(parity.contextDirty(), parityBase,
    'a stale end for A2 does not measure while B2 is in flight')
  parity.setWindow([
    { type: 'compaction/start', data: { compactionId: 'A2' } },
    { type: 'compaction/start', data: { compactionId: 'B2' } },
    { type: 'compaction/end', data: { compactionId: 'A2' } },
    { type: 'compaction/end', data: { compactionId: 'B2' } },
  ], false, 83)
  // The outage swallowed this matched end (no live note): the reconcile measures it.
  await parity.rehydrate()
  assert.equal(parity.contextDirty(), parityBase + 1,
    'the matched end B2 measures exactly once')
  // The tracker must follow a bracket the COLD HYDRATE restored: a later live
  // matched end then advances the baseline, so the next reconcile measures
  // nothing (no double measurement).
  const hydrated = harness({ refoldProof: (_sessionId, revision) => ({ generation: 1, binding: {}, revision }) })
  hydrated.setWindow([{ type: 'compaction/start', data: { compactionId: 'B3' } }], false, 91)
  await hydrated.coldHydrate()
  const hydratedBase = hydrated.contextDirty()
  hydrated.presentation.noteLiveMeasureEvent('s', { type: 'compaction/end', data: { compactionId: 'B3' } })
  hydrated.setWindow([
    { type: 'compaction/start', data: { compactionId: 'B3' } },
    { type: 'compaction/end', data: { compactionId: 'B3' } },
  ], false, 92)
  await hydrated.rehydrate()
  assert.equal(hydrated.contextDirty(), hydratedBase,
    'a live end for the bracket the COLD HYDRATE restored never measures twice')

  // The same parity for a bracket a RECONCILE committed.
  const recommitted = harness({ refoldProof: (_sessionId, revision) => ({ generation: 1, binding: {}, revision }) })
  // The cold hydrate must NOT already carry the bracket, or the cold seed alone
  // would satisfy this witness (it has to die when the RECONCILE seed is gone).
  recommitted.setWindow([{ type: 'turn/start', data: { turn: 1 } }], false, 93)
  await recommitted.coldHydrate()
  recommitted.setWindow([{ type: 'compaction/start', data: { compactionId: 'B4' } }], false, 94)
  await recommitted.rehydrate()
  const recommittedBase = recommitted.contextDirty()
  recommitted.presentation.noteLiveMeasureEvent('s', { type: 'compaction/end', data: { compactionId: 'B4' } })
  recommitted.setWindow([
    { type: 'compaction/start', data: { compactionId: 'B4' } },
    { type: 'compaction/end', data: { compactionId: 'B4' } },
  ], false, 94)
  await recommitted.rehydrate()
  assert.equal(recommitted.contextDirty(), recommittedBase,
    'a live end for the bracket a RECONCILE committed never measures twice')

  // And once the live path HAS handled it, a later page reconcile measures nothing.
  parity.presentation.noteLiveMeasureEvent('s', { type: 'compaction/end', data: { compactionId: 'B2' } })
  await parity.rehydrate()
  assert.equal(parity.contextDirty(), parityBase + 1,
    'a live-handled matched end never measures a second time')

  // A boundary the LIVE routing already measured keeps an ordinary page
  // reconcile measurement-free (no false positive on paging).
  h.setWindow([
    { type: 'compaction/start', data: { compactionId: 'c9' } },
    { type: 'compaction/end', data: { compactionId: 'c9' } },
  ], false, 38)
  // A real session saw the START live too (the routing's bracket needs it to
  // recognise the matched end).
  h.presentation.noteLiveMeasureEvent('s', { type: 'compaction/start', data: { compactionId: 'c9' } })
  h.presentation.noteLiveMeasureEvent('s', { type: 'compaction/end', data: { compactionId: 'c9' } })
  const dirtyBeforePrepend = h.contextDirty()
  h.setWindow([
    { type: 'turn/start', data: { turn: 0 } },
    { type: 'compaction/start', data: { compactionId: 'c9' } },
    { type: 'compaction/end', data: { compactionId: 'c9' } },
  ], true, 39)
  await h.rehydrate()
  assert.equal(h.contextDirty(), dirtyBeforePrepend,
    'a page reconcile after a LIVE-measured boundary does not measure again')

  // An unchanged measure boundary keeps the reconcile measurement-free
  // (history/rolling paging).
  // The SAME boundary (an older page joined at the front) stays measurement-free.
  const stableEvents = [
    { type: 'turn/start', data: { turn: 0 } },
    { type: 'compaction/start', data: { compactionId: 'c9' } },
    { type: 'compaction/end', data: { compactionId: 'c9' } },
  ]
  h.setWindow([
    { type: 'turn/start', data: { turn: -1 } },
    ...stableEvents,
  ], true, 40)
  await h.rehydrate()
  assert.equal(h.contextDirty(), dirtyBeforePrepend,
    'a page reconcile whose newest measure boundary is unchanged stays measurement-free')

  // RFL-010: the COLD window is the baseline — a compaction live at hydrate time
  // that ends during the outage must be detected on the FIRST reconcile.
  const cold = harness({
    refoldProof: (_sessionId, revision) => ({ generation: 1, binding: {}, revision }),
  })
  cold.setWindow([{ type: 'compaction/start', data: { compactionId: 'c2' } }], false, 41)
  await cold.coldHydrate()
  assert.equal(cold.contextDirty(), 0)
  cold.setWindow([
    { type: 'compaction/start', data: { compactionId: 'c2' } },
    { type: 'compaction/end', data: { compactionId: 'c2' } },
  ], false, 42)
  await cold.rehydrate()
  assert.equal(cold.contextDirty(), 1,
    'a compaction live at the cold hydrate and ended during the outage measures on the first reconcile')

  // The working/busy BASELINE is published by the RECONCILE itself (the cold
  // hydrate's order), not only by the cold hydrate and not only into the cache:
  // scope the assertion to the facts the reconcile just added.
  const settleBeforeReconcile = h.resumedCompactions().length
  h.setWindow([{ type: 'turn/start', data: { turn: 4 } }], false, 61)
  await h.rehydrate()
  assert.deepEqual(h.resumedCompactions().slice(settleBeforeReconcile), [
    { id: undefined, active: false, phase: 'idle', baselineWorking: true },
  ], 'the RECONCILE publishes the working baseline through the ONE resumed-compaction settle')
  // The prior-true -> turn/end direction: the reconcile must publish false too
  // (an inactive compaction alone never rewrites these fields).
  const settleBeforeEnd = h.resumedCompactions().length
  const dirtyBeforeEnd = h.contextDirty()
  h.setWindow([
    { type: 'turn/start', data: { turn: 4 } },
    { type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } },
  ], false, 62)
  await h.rehydrate()
  assert.deepEqual(h.resumedCompactions().slice(settleBeforeEnd), [
    { id: undefined, active: false, phase: 'idle', baselineWorking: false },
  ], 'a reconciled turn end settles working=false/busy=false, never the stale true')
  assert.equal(h.contextDirty(), dirtyBeforeEnd + 1, 'the reconciled turn end re-measures the context')

  // A `step/start` boundary is a measure event of the SAME classifier class.
  const dirtyBeforeStep = h.contextDirty()
  h.setWindow([
    { type: 'turn/start', data: { turn: 5 } },
    { type: 'step/start', data: { turn: 5, step: 1 } },
  ], false, 63)
  await h.rehydrate()
  assert.equal(h.contextDirty(), dirtyBeforeStep + 1, 'a step/start boundary re-measures the context too')


})

test('compaction window fold uses the LIVE compactionId-matched semantics', async (t) => {
  // The window rebuild must agree with `foldCompactionEvent`: a stale end for an
  // older compaction never settles a newer one, and a matched summary resumes
  // the Applying phase (a history prepend must not regress it to Summarizing).
  const proof = (_sessionId: string, revision: number) => ({ generation: 1, binding: {}, revision })
  const h = harness({ refoldProof: proof })

  // start A -> start B -> end A: B is STILL the live bracket.
  h.setWindow([
    { type: 'compaction/start', data: { compactionId: 'A' } },
    { type: 'compaction/start', data: { compactionId: 'B' } },
    { type: 'compaction/end', data: { compactionId: 'A' } },
  ], false, 71)
  assert.notEqual(await h.rehydrate(), undefined)
  assert.deepEqual(h.resumedCompactions().at(-1), { id: 'B', active: true, phase: 'summarizing', baselineWorking: false },
    'a stale end for A never settles the newer bracket B')

  // ...then end B settles it.
  h.setWindow([
    { type: 'compaction/start', data: { compactionId: 'A' } },
    { type: 'compaction/start', data: { compactionId: 'B' } },
    { type: 'compaction/end', data: { compactionId: 'A' } },
    { type: 'compaction/end', data: { compactionId: 'B' } },
  ], false, 72)
  await h.rehydrate()
  assert.deepEqual(h.resumedCompactions().at(-1), { id: undefined, active: false, phase: 'idle', baselineWorking: false },
    'the matching end settles the bracket')

  // start B -> summary B -> PREPEND: the Applying phase survives the re-fold.
  h.setWindow([
    { type: 'compaction/start', data: { compactionId: 'B' } },
    { type: 'compaction/summary', data: { compactionId: 'B' } },
  ], false, 73)
  await h.rehydrate()
  assert.deepEqual(h.resumedCompactions().at(-1), { id: 'B', active: true, phase: 'applying', baselineWorking: false },
    'a matched summary rebuilds the Applying phase')
  h.setWindow([
    { type: 'turn/start', data: { turn: 0 } },
    { type: 'compaction/start', data: { compactionId: 'B' } },
    { type: 'compaction/summary', data: { compactionId: 'B' } },
  ], true, 74)
  await h.rehydrate()
  assert.deepEqual(h.resumedCompactions().at(-1), { id: 'B', active: true, phase: 'applying', baselineWorking: false },
    'an ordinary history prepend does NOT regress Applying to Summarizing')

  // ...and a stale summary for another compaction never flips the phase.
  h.setWindow([
    { type: 'compaction/start', data: { compactionId: 'B' } },
    { type: 'compaction/summary', data: { compactionId: 'A' } },
  ], false, 75)
  await h.rehydrate()
  assert.deepEqual(h.resumedCompactions().at(-1), { id: 'B', active: true, phase: 'summarizing', baselineWorking: false },
    'a summary for a DIFFERENT compaction does not advance the phase')
})

test('compaction paging: widening the bounded window never re-measures the context', async () => {
  // External review: the bounded window can PROVE a boundary only because
  // `loadOlder` made older history visible; that is not a new model-visible
  // event, so a paging reconcile must not measure — while a recovery reconcile
  // of the same content must.
  const proof = (_sessionId: string, revision: number) => ({ generation: 1, binding: {}, revision })
  const paging = harness({ refoldProof: proof })
  paging.setWindow([{ type: 'compaction/end', data: { compactionId: 'B' } }], true, 51)
  await paging.coldHydrate()
  const base = paging.contextDirty()
  // The prepend makes the matching `start B` visible: the key moves none -> end:B.
  paging.setWindow([
    { type: 'compaction/start', data: { compactionId: 'B' } },
    { type: 'compaction/end', data: { compactionId: 'B' } },
  ], true, 52)
  await paging.rehydrate({ measure: false })
  assert.equal(paging.contextDirty(), base,
    'a pure prepend reconcile does NOT measure the newly visible old boundary')
  // The SAME content change through a RECOVERY reconcile (a fresh owner) DOES
  // measure — the fix must not blanket-disable reconcile measurement.
  const recovery = harness({ refoldProof: proof })
  recovery.setWindow([{ type: 'compaction/end', data: { compactionId: 'B' } }], true, 53)
  await recovery.coldHydrate()
  const recoveryBase = recovery.contextDirty()
  recovery.setWindow([
    { type: 'compaction/start', data: { compactionId: 'B' } },
    { type: 'compaction/end', data: { compactionId: 'B' } },
  ], true, 54)
  await recovery.rehydrate()
  assert.equal(recovery.contextDirty(), recoveryBase + 1,
    'the same boundary through a RECOVERY reconcile still measures once')
})

test('read A already in flight → window B commits → A settles last and writes nothing', async (t) => {
  // RFL-003 owner-level barrier through the PRODUCTION rehydrate consumer:
  // A STARTS (captures revision 41), the official window advances to 42 and B
  // commits while A is still awaiting, then A settles last. A must not write and
  // B's fold must survive. The PROOF SEAM here is test-provided and
  // revision-sensitive (the same decision the bootstrap's ingress eligibility
  // makes); the real source→sink path over the official wire is the L6 lane, so
  // this witness is the read→commit fence, not the whole L6 chain. Deterministic
  // gate, no sleeps.
  let officialRevision = 41
  let releaseA: (() => void) | undefined
  let gateA: Promise<void> | undefined
  const h = harness({
    refoldProof: (_sessionId, revision) => (
      revision === officialRevision ? { generation: 1, binding: {}, revision } : undefined
    ),
    readGate: () => (gateA === undefined ? undefined : gateA),
  })
  h.setWindow(sessionEvents('initial window answer'), false, 41)
  await h.coldHydrate()
  const before = h.presentation.mainFolder()
  assert.ok(before.messages().some(message => message.kind === 'assistant' && message.text === 'initial window answer'))
  assert.equal(h.presentation.mainStats().snapshot().inputTokens, 10)
  assert.equal(h.presentation.mainStats().snapshot().outputTokens, 2)
  // Read A STARTS while the official window is 41; it is held.
  gateA = new Promise<void>(resolve => { releaseA = resolve })
  // AGENTS.local: a held gate always has a fallback release, so a failing
  // assertion in B cannot leave A pending and poison the process.
  t.onTestFinished(() => { releaseA?.() })
  const aInFlight = h.rehydrate()
  // The official window advances and B commits while A is still in flight.
  officialRevision = 42
  gateA = undefined
  const replacement = sessionEvents('replacement window answer')
  replacement.push({ type: 'request/context', seq: 6, time: 1_700_000_007_000, data: { provider: 'p', model: 'm', contextWindow: 1000 } } as never)
  h.setWindow(replacement, false, 42)
  const proofB = await h.rehydrate()
  assert.notEqual(proofB, undefined, 'B (the current revision) commits')
  const afterB = h.presentation.mainFolder()
  assert.ok(!Object.is(afterB, before), 'B replaced the fold')
  // A settles LAST: it answers revision 41, which the window no longer is.
  releaseA?.()
  assert.equal(await aInFlight, undefined, 'A cannot commit after B')
  assert.ok(Object.is(h.presentation.mainFolder(), afterB), 'A wrote nothing; B remains visible')
  assert.ok(afterB.messages().some(message => message.kind === 'assistant' && message.text === 'replacement window answer'))
  assert.ok(!afterB.messages().some(message => message.kind === 'assistant' && message.text === 'initial window answer'))
  const stats = h.presentation.mainStats().snapshot()
  assert.equal(stats.inputTokens, 10)
  assert.equal(stats.outputTokens, 2)
  assert.equal(stats.contextWindow, 1000, 'the same committed replacement window owns both projections')
})

test('the generation reset NEVER drops the active draft (the drop moved to the committed switch)', async () => {
  // The round-6 review's F1 correction witness: the generation reset is an
  // INVALIDATION signal (the first-session creation bumps it; a
  // pre-publication failure bumps it while the old owner stands), so the
  // draft drop must NOT live there. This presentation-level witness pins
  // that `resetForGeneration` never calls the drop seam; the drop's REAL
  // production positions (the session runtime's committed post-publication
  // sites) are pinned by session-runtime-remote-owner-handoff.vitest.ts.
  const h = harness()
  h.setWindow([], false)
  await h.coldHydrate()
  assert.equal(h.draftClears(), 0, 'an ordinary cold hydrate never drops the draft')
  await h.rehydrate()
  assert.equal(h.draftClears(), 0, 'a same-session window rehydrate never drops the draft')
  h.resetForGeneration()
  assert.equal(h.draftClears(), 0,
    'the generation reset alone NEVER drops the draft (an invalidation, not a confirmed switch — the first-session shape bumps it too)')
  h.resetForGeneration()
  assert.equal(h.draftClears(), 0, 'repeated invalidations keep the draft')
})

// ── The plan/mode event re-derives the official plan projection ──────────

/** The narrow routed-event shape the real event router consumes here. */
interface RoutedEvent {
  readonly type: string
  readonly data: unknown
}

test('a plan/mode event commits the bit AND re-derives the official plan projection', () => {
  const facts: Array<{ planMode?: boolean; planPending?: boolean }> = []
  let refreshes = 0
  const noop = () => {}
  const folder = { apply: noop } as never
  const source = {
    isCleanedUp: () => false,
    isAttachedSession: () => true,
    currentSessionId: () => 'main-session',
    hasLiveAgent: () => true,
    observeMainEvent: () => ({ refreshAgents: false }),
    appendOpeningViewerEvent: () => false,
    main: () => ({
      setTranscript: noop, setStreamingToolPreviews: noop, setTurnActivity: noop,
      applyToolPreview: noop, applyTurnActivity: noop, setStats: noop,
      folder, stats: folder,
    }),
    viewedChildId: () => undefined,
    mainFolder: () => folder,
    viewedChildFolder: () => folder,
    applyGoalChange: noop,
    refreshStatusCheap: () => { refreshes += 1 },
  }
  const routing = createEventRouting<RoutedEvent>({
    source: () => source as never,
    mounted: () => ({
      commitStatusFacts: (next: { planMode?: boolean; planPending?: boolean }) => { facts.push(next) },
    }) as never,
    openingJournal: createOpeningJournal<RoutedEvent>(),
    reconcileQuestions: noop,
    refreshAgents: noop,
    refreshAgentRuntimeOnly: noop,
    hasTaskChild: () => false,
    feedCompletionStatus: noop,
    setMainAgentProgress: noop,
    observeMainTurnStart: noop,
    observeMainTurnEnd: noop,
    mainProgressAuthority: 'local-events',
    refreshPendingInput: noop,
    schedulePaint: noop,
    paintNow: noop,
  })
  routing.routeSessionEvent({ id: 'main-session' }, { type: 'plan/mode', data: { active: true } })
  assert.deepEqual(facts, [{ planMode: true }],
    'the durable event bit is published immediately (the badge never waits)')
  assert.equal(refreshes, 1,
    'the official plan projection is re-read for the pending selection the event cannot carry')
})

/**
 * A focused owner-level harness for the asynchronous history read fence: the
 * REAL `createSessionPresentation` owner over a controllable `readSessionRecall`
 * promise and exact currentness tokens. `mode` selects the Direct hydrate or
 * the Remote (transport-token) hydrate.
 */
function historyFenceHarness(mode: 'direct' | 'remote') {
  const resets: Array<{ entries: readonly string[]; owner?: string; writeIds?: readonly (string | undefined)[] }> = []
  const reads: Array<{
    resolve(seed: { entries: readonly string[]; writeIds: readonly (string | undefined)[] }): void
    reject(error: unknown): void
  }> = []
  const readSignals: Array<AbortSignal | undefined> = []
  const notifications: string[] = []
  let fallbackRecords: import('../../src/client/history/store.ts').ParsedHistoryRecord[] = []
  const lastContents: Array<string | undefined> = []
  let generation = 0
  let currentSessionId: string | undefined
  let transportCurrent = true
  const transportToken = { id: 1 }
  let initialized = false
  const noop = (): void => {}
  const app = {
    setBusy: noop, setWorking: noop, setPlanMode: noop, setSessionTitle: noop, setTodoSummary: noop,
    clearLocalMessages: noop, clearNotify: noop, clearExitConfirmation: noop, setSearchResult: noop,
    clearSessionOverrides: noop,
  }
  const surface = {
    app,
    openingJournal: createOpeningJournal<Record<string, unknown>>(),
    display: displaySeamStub({
      resetInputHistory: (entries, owner, writeIds) => resets.push({ entries: [...entries], owner, writeIds }),
      notify: text => { notifications.push(text) },
    }),
    resetSearchPresentation: noop, resetTasks: noop, resetPendingPresentation: noop,
    setTranscriptSearchCoverage: noop,
    applyResumedCompaction: noop, repaint: noop, refreshPendingInput: noop,
    refreshTasks: noop, refreshAgents: noop,
  }
  const diag: Diag = { info: noop, warn: noop, error: noop, debug: noop, dispose: noop } as unknown as Diag
  const presentation = createSessionPresentation<SessionPresentationEvent>({
    surface: surface as never,
    diag,
    summaryKeys: toolSummaryKeys,
    isCleanedUp: () => false,
    refreshStatusCheap: noop,
    folds: { title: () => undefined },
    direct: {
      installModelSelection: noop,
      assistantStreamBaselineFor: () => [],
      planActive: () => false,
      effectiveCwd: () => '/c',
    },
    status: {
      setGoalText: noop, refresh: noop, refreshTerminalTitle: noop, refreshTerminalCwd: noop,
      updateWelcomeCard: noop, scheduleInitialMeasurement: noop, markContextDirty: noop, refreshContextMeasurement: noop,
    },
    history: {
      rememberCwd: noop,
      currentCwd: () => '/c',
      records: () => fallbackRecords,
      setLastContent: (content) => lastContents.push(content),
      readSessionRecall: (_sessionId, signal) => new Promise((resolve, reject) => {
        // The fixture deliberately ignores abort (keeps the promise pending):
        // the ownership fence must ALSO protect a reader that does not honour
        // cancellation, exactly like a scan that completed just before abort.
        readSignals.push(signal)
        reads.push({ resolve, reject })
      }),
    },
    currentness: {
      captureGeneration: () => generation,
      isStillCurrent: (sessionId, captured) => currentSessionId === sessionId && generation === captured,
    },
    commands: { register: noop },
    submission: { clearPending: noop },
    viewer: { resetAutoPop: noop, teardownForSessionSwap: noop },
    ...(mode === 'remote'
      ? {
          remote: {
            read: async () => ({
              sessionId: 's', durableEvents: [], liveInputs: [], revision: 1,
              coverage: 'full' as const, hasMore: false, loadingOlder: false, openState: 'open' as const,
            }),
            running: () => false,
            plan: () => ({ active: false, pending: false }),
            facts: () => ({}),
            captureGeneration: () => generation,
            isStillCurrent: (sessionId: string, captured: number) => currentSessionId === sessionId && generation === captured,
            captureTransportToken: () => transportToken,
            isTransportTokenCurrent: () => transportCurrent,
          },
        }
      : {}),
  })
  const agent = (id: string) => ({ session: { id, header: {}, snapshotEvents: () => [] } }) as never
  return {
    presentation,
    resets,
    reads,
    readSignals,
    notifications,
    lastContents,
    setFallbackRecords(records: import('../../src/client/history/store.ts').ParsedHistoryRecord[]): void {
      fallbackRecords = records
    },
    init(id: string): Promise<unknown> {
      if (initialized) presentation.resetForGeneration()
      initialized = true
      currentSessionId = id
      generation += 1
      return mode === 'direct' ? presentation.initLiveSession(agent(id)) : presentation.initLiveRemoteSession(id)
    },
    /** Change the exact current owner WITHOUT the production generation reset
     * (that reset aborts the controller); used to isolate the final fence. */
    advanceOwner(sessionId: string): void {
      currentSessionId = sessionId
      generation += 1
    },
    bumpTo(sessionId: string): void {
      currentSessionId = sessionId
      generation += 1
      presentation.resetForGeneration()
    },
  }
}

/** Let the detached cold-recall continuation run to its commit/discard. */
async function flushDetached(): Promise<void> {
  await new Promise(resolve => setImmediate(resolve))
}

test('an owner publication between the read settlement and the commit drops the Direct seed', async () => {
  const h = historyFenceHarness('direct')
  const hydrated = h.init('session-a')
  await flushDetached()
  assert.equal(h.reads.length, 1)
  h.reads[0]!.resolve({ entries: ['late stale seed'], writeIds: [] })
  // This microtask is queued AFTER the read's continuation but BEFORE the
  // caller's post-await commit continuation: exactly the two-microtask gap.
  queueMicrotask(() => h.advanceOwner('session-b'))
  await hydrated
  await flushDetached()
  assert.equal(h.resets.some(reset => reset.entries.includes('late stale seed')), false,
    'the final synchronous fence re-check rejects a seed whose owner changed before the commit')
})

test('a stale Direct cold recall read never overwrites a newer same-id generation', async () => {
  const h = historyFenceHarness('direct')
  const first = h.init('session-a')
  await flushDetached()
  assert.equal(h.reads.length, 1, 'the first hydrate started its cold recall read')
  const second = h.init('session-b')
  await flushDetached()
  assert.equal(h.reads.length, 2)
  assert.equal(h.readSignals[0]?.aborted, true, 'the replaced owner aborts the old scan')
  h.reads[1]!.resolve({ entries: ['b new seed'], writeIds: [] })
  await second
  await flushDetached()
  assert.ok(h.resets.some(reset => reset.entries.includes('b new seed')), 'B committed its own seed')
  const third = h.init('session-a')
  await flushDetached()
  assert.equal(h.reads.length, 3)
  h.reads[2]!.resolve({ entries: ['a re-opened seed'], writeIds: [] })
  await third
  await flushDetached()
  assert.ok(h.resets.some(reset => reset.entries.includes('a re-opened seed')), 'the reopened A committed')
  const beforeStale = h.resets.length
  // The ORIGINAL A read finally answers, captured under the retired generation.
  h.reads[0]!.resolve({ entries: ['a STALE seed'], writeIds: [] })
  await first
  await flushDetached()
  assert.equal(h.resets.length, beforeStale, 'the stale read commits no reset at all')
  assert.equal(h.resets.some(reset => reset.entries.includes('a STALE seed')), false,
    'the old generation seed never reaches the newer same-id Session')
})

test('the Remote hydrate performs no cold recall read, reset or fallback (process memory owns recall)', async () => {
  // Feature History PR2-A: the Split Client's ↑/↓ authority is the process
  // memory, so its hydration must not schedule the Direct cold cross-cwd read,
  // commit a reseed, or take the current-cwd fallback. The reader is still
  // INJECTED here on purpose: if the branch ever consumed it, the count below
  // would fire. The anchor read (records → setLastContent) is the one file
  // touch that must remain (the legacy Ctrl+R writer needs it).
  const h = historyFenceHarness('remote')
  const hydrated = h.init('s')
  await hydrated
  await flushDetached()
  assert.equal(h.reads.length, 0, 'the Remote hydrate never starts the Direct cold cross-cwd read')
  assert.equal(h.resets.length, 0, 'the Remote hydrate never reseeds the renderer recall')
  assert.deepEqual(h.notifications, [], 'no cold-recall fallback notice exists on the Remote branch')
  assert.deepEqual(h.lastContents, [undefined],
    'the current-cwd records are still read for the persistence dedupe anchor')
})

test('a global cold-read failure warns and falls back to the current cwd session rows', async () => {
  const h = historyFenceHarness('direct')
  h.setFallbackRecords([
    { content: 'fallback older', cwd: '/c', ts: 1, sessionId: 'session-a', version: 2 },
    { content: 'foreign row', cwd: '/c', ts: 2, sessionId: 'session-b', version: 2 },
    { content: 'fallback newer', cwd: '/c', ts: 3, sessionId: 'session-a', version: 2, writeId: 'w-f' },
  ])
  const hydrated = h.init('session-a')
  await Promise.resolve()
  assert.equal(h.reads.length, 1)
  h.reads[0]!.reject(new Error('user-history is unreadable'))
  await hydrated
  await flushDetached()
  assert.deepEqual(h.resets.at(-1), {
    entries: ['fallback newer', 'fallback older'],
    owner: 'session-a',
    writeIds: ['w-f', undefined],
  }, 'the fallback is the SAME session filtered to the current cwd, newest first, writeIds aligned')
  assert.ok(h.notifications.some(text => text.includes('could not read every directory')),
    'the failure is stated, never silently presented as complete history')
})
