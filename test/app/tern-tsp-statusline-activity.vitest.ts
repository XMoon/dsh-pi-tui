/**
 * TSP-7 PR-B: the rich native statusline's activity projection.
 *
 * The PR-A file proves the six frozen items and the ONE committed snapshot;
 * THIS file proves the facts PR-B adds reach the store and the wire through the
 * REAL producers — never a hand-built `StatusPatch`:
 *
 * 1. STORE LEVEL: the surface's ONE activity projection turns a producer's
 *    machine fact into `StatusSnapshot.activity` in the correct display subject.
 * 2. WIRE LEVEL: the SAME commit paints the native row through the production
 *    `commitStatus` → `commitDisplaySubject` path.
 * 3. SCOPE/RESET: a session switch, a child subject and a disposal never let an
 *    outgoing subject's activity ride an incoming frame.
 *
 * Every case names its authoritative input, the exact producer callback it
 * fires and the assertion's evidence level.
 *
 * @module @xmoon76/dsh-pi-tui/app/tern-tsp-statusline-activity
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { Node } from '@stencil-hq/tern'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createSurfaceRuntime, type SurfaceRendererMount } from '../../src/app/surface/runtime.ts'
import { createStatusRuntime, type StatusRuntimeDeps } from '../../src/app/surface/status-runtime.ts'
import { StatsFolder } from '../../src/domain/status/stats.ts'
import type { SessionStatusProjection } from '../../src/runtime/session-reader-port.ts'
import { emptyStatusSnapshot, type StatusSnapshot } from '../../src/domain/status/types.ts'
import { mountTspRenderer } from '../../src/tui/tsp/session.ts'
import { nativeStatuslineRows } from '../../src/tui/tsp/statusline-view.ts'
import { deriveActivityStatus } from '../../src/domain/status/derive-activity.ts'
import { TranscriptFolder } from '../../src/domain/transcript/folder.ts'
import { TranscriptWindowController } from '../../src/domain/transcript/window.ts'
import type { SurfaceEventRoutingSource } from '../../src/app/surface/event-routing.ts'
import type { TaskSurfaceSource } from '../../src/app/surface/task-runtime.ts'
import type { TaskBrowserJobInput } from '../../src/domain/task/browser.ts'
import type { TaskSubagentEntry } from '../../src/runtime/task-read-port.ts'
import type { QuestionSurfaceSnapshot, QuestionInteractionPort, UserQuestionProvider, ApprovalRequestListener, QuestionRequestView, ApprovalRequestLike } from '../../src/runtime/interaction-port.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { createPluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { installTspPane, type TspPane } from '../support/tsp-terminal-fixture.ts'
import { wireNodes } from '../support/tsp-picker-wire.ts'
import { waitUntil } from '../support/tsp-runner-harness.ts'

const SESSION_ID = 'session-tsp7-prb'
const T0 = 1_700_000_000_000

// ── Helpers ─────────────────────────────────────────────────────────────────

function props(node: Node): Record<string, unknown> {
  return node.props as Record<string, unknown>
}

function children(node: Node): readonly Node[] {
  return node.children
}

function segTexts(rows: readonly Node[]): string[] {
  return rows.flatMap(row => children(row).map(node => String(props(node).text ?? '')))
}

/**
 * Wait until the wire actually shows the expected state (the SDK coalesces
 * frames, so a fixed sleep would either overshoot or race).
 */
const drawn = async (label: string, predicate: () => boolean): Promise<void> => { await waitUntil(label, predicate, 5_000) }

async function openOn(pane: TspPane): Promise<NonNullable<Awaited<ReturnType<typeof connect>>>> {
  const { connect } = await import('@stencil-hq/tern')
  const session = await connect({ env: {}, input: pane.input, output: pane.output, exitHooks: false, timeout: 500 })
  assert.ok(session !== null, 'the scripted pane is accepted by the shipped SDK')
  return session
}

const nullPresentation = {
  handleFocusReport: () => {},
  markFocused: () => {},
  focusState: () => 'focused' as const,
  notify: () => {},
  enableFocusReporting: () => {},
  disableFocusReporting: () => {},
}

interface Harness {
  readonly surface: ReturnType<typeof createSurfaceRuntime<SessionEvent>>
  readonly pane: TspPane
  /** The ONE shared store's current snapshot (the authority under test). */
  snapshot(): StatusSnapshot
  readonly statusRuntime: ReturnType<typeof createStatusRuntime>
  readonly renderer: ReturnType<typeof mountTspRenderer>
  /** Route ONE durable session event through the REAL application router. */
  route(type: string, data?: Record<string, unknown>): void
  /** The settle's log-end working fact the router reads. */
  setWorkingFromLog(value: boolean): void
  /** Every committed activity projection, in store order. */
  activityCommits(): ReadonlyArray<{ readonly phase: string; readonly busy: boolean }>
  /** Every display notify the router reached. */
  notifications(): ReadonlyArray<{ readonly text: string; readonly kind: string }>
  contextMeasures(): readonly string[]
  contextDirty(): number
  setSessionStatus(status: SessionStatusProjection | undefined): void
  setChildViewer(viewer: { id: string; label: string } | undefined): void
  /**
   * Attach the REAL Task Center owner (its own `TaskBrowserRuntime` + catalog
   * fence) onto this surface, so a Summary reaches the store through the
   * production `commitSummary` — never a hand-written patch.
   */
  attachTaskSource(source: TaskSurfaceSource): void
  dispose(): Promise<void>
}

/** Mount the REAL surface + the REAL TSP renderer on the scripted pane. */
async function mountActivityHarness(interactive = false): Promise<Harness> {
  const pane = installTspPane({ kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool', 'status', 'seg', ...(interactive ? ['overlay', 'row', 'text', 'questions', 'input', 'button', 'scroll'] : [])] })
  const session = await openOn(pane)
  let workingFromLog = false
  const activityCommits: Array<{ phase: string; busy: boolean }> = []
  const notifications: Array<{ text: string; kind: string }> = []
  const contextMeasures: string[] = []
  let contextDirty = 0
  const folder = new TranscriptFolder()
  const controller = new TranscriptWindowController({ windowTurns: 20, stepTurns: 10 })
  const source: SurfaceEventRoutingSource<SessionEvent> = {
    isCleanedUp: () => false,
    isAttachedSession: session => session.id === SESSION_ID,
    currentSessionId: () => SESSION_ID,
    hasLiveAgent: () => true,
    completionOwnerId: () => undefined,
    observeMainEvent: () => ({ refreshAgents: false }),
    appendOpeningViewerEvent: () => false,
    main: () => ({
      folder: { apply: (events: readonly SessionEvent[]) => folder.apply(events) },
      stats: { apply: () => {} },
      get window() { return controller },
      previews: new Map(),
      applyToolPreview: () => {},
      refreshRecentPerformanceAvailability: () => {},
    }),
    viewedChildId: () => undefined,
    viewedChild: () => { throw new Error('no viewer in this harness') },
    mainFolder: () => folder,
    viewedChildFolder: () => { throw new Error('no viewer in this harness') },
    pendingSubjectId: () => undefined,
    pendingSnapshot: () => undefined,
    submissionEchoes: () => undefined,
    queueTextOf: () => '',
    exitView: () => {},
    refreshStatusCheap: () => {},
    refreshStatusAndWelcome: () => {},
    refreshWorkspaceFacts: () => {},
    applyGoalChange: () => {},
    sessionTitleOf: () => undefined,
    extendLoadedHistory: () => false,
    settleLocalSubmitAck: () => {},
    markSubmitLatency: () => {},
    observeDurableSubmission: () => {},
    observeDirectPendingSubmissionEvent: () => false,
    markContextDirty: () => { contextDirty += 1 },
    refreshContextMeasurement: (reason: string) => { contextMeasures.push(reason) },
    currentWorkingFromLog: () => workingFromLog,
    flushTurn: () => {},
    registeredAgentIs: () => false,
    isCurrentOwnerAgent: () => false,
    viewedChildAgent: () => undefined,
    setViewedChildAgent: () => {},
    setViewedQueueAgent: () => {},
    agentForSession: () => undefined,
    applyViewedChildAssistantInput: () => { throw new Error('no viewer in this harness') },
    applyMainAssistantInput: input => folder.applyLiveInput(input),
  }

  const surface = createSurfaceRuntime<SessionEvent>({
    tuiVersion: '0.0.0-test',
    notificationPresentation: nullPresentation,
    notificationMode: undefined,
    notificationMethod: undefined,
    mainProgressAuthority: 'local-events',
    terminalProgress: undefined,
    createPluginManagerPanel: createPluginManagerWorkspacePanel,
  })
  surface.attachEventRouting(source)

  const sessionStatuses = new Map<string, SessionStatusProjection>()
  let childViewer: { id: string; label: string } | undefined
  const mainStats = new StatsFolder()
  mainStats.hydrate([
    { type: 'turn/start', seq: 0, time: T0, data: { turn: 1 } },
    { type: 'request/context', seq: 1, time: T0 + 1, data: { turn: 1, step: 0, contextWindow: 1_000_000 } },
  ] as never)
  const statusRuntime = createStatusRuntime({
    surface,
    updateTerminalTitle: () => {},
    isCleanedUp: () => false,
    liveAgent: () => undefined,
    generation: () => 1,
    currentSessionId: () => SESSION_ID,
    measureContext: () => 250_000,
    sessionStatus: (sessionId: string) => sessionStatuses.get(sessionId),
    model: {
      selection: () => undefined,
      currentOf: () => undefined,
      defaultSelection: () => undefined,
      marker: () => undefined,
      preset: () => undefined,
    },
    host: () => ({
      permissionPresets: undefined,
      sandboxPolicy: undefined,
      approval: undefined,
      planMode: undefined,
      sessionProjections: undefined,
    }),
    remote: { plan: () => undefined },
    presentation: { mainStats: () => mainStats },
    viewer: {
      read: () => (childViewer === undefined
        ? undefined
        : { ...childViewer, mode: 'continuable', activity: 'running', cwd: '/child', stats: new StatsFolder() }),
    },
    diag: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, dispose: () => {} },
    clientCwd: '/client/CLIENT_CWD',
  } as unknown as StatusRuntimeDeps)

  let mounted: ReturnType<typeof mountTspRenderer> | undefined
  const renderer: SurfaceRendererMount = {
    mount: (binding, statusReader) => {
      mounted = mountTspRenderer(session, { copyVisual: async () => false, requestExit: () => {} })
      mounted.bindStatusReader(statusReader)
      mounted.bindImages(binding)
      // Record the ONE notify sink while forwarding the real call unchanged.
      const originalNotify = mounted.display.notify
      mounted.display.notify = (text, kind) => {
        notifications.push({ text, kind: kind ?? 'info' })
        originalNotify(text, kind)
      }
      return mounted
    },
    releaseUnmounted: async () => { await mounted?.dispose() },
  }
  surface.start({
    events: { onSubmit: () => {}, onExit: () => {} },
    renderer,
    workspaceRoot: '/tmp',
    iconStyle: 'emoji',
    displayState: { preset: 'compact' },
    historySearchSource: { search: () => Promise.reject(new Error('not exercised')) },
    readImage: () => Promise.reject(new Error('not exercised')),
    imageScope: () => undefined,
    present: { call: () => undefined, result: () => undefined },
    sessionCwd: () => '/tmp',
    captureHistoryScope: () => ({ sessionId: SESSION_ID, isCurrent: () => true }),
    onTerminalResize: () => {},
    copySelection: async () => false,
    deliveredFiles: { snapshot: () => undefined, isCurrent: () => false },
    openExternalUrl: () => {},
    readClipboardText: async () => undefined,
    imageFallbackColor: text => text,
  })
  assert.ok(mounted !== undefined, 'the renderer mounted')
  const bound = mounted
  surface.status.subscribe(snapshot => {
    activityCommits.push({ phase: snapshot.activity.phase, busy: snapshot.activity.busy })
  })
  return {
    surface,
    pane,
    renderer: bound,
    statusRuntime,
    snapshot: () => surface.status.snapshot(),
    route(type, data = {}) {
      surface.routeSessionEvent({ id: SESSION_ID }, { type, seq: 1, time: T0, data } as SessionEvent)
    },
    setWorkingFromLog(value) { workingFromLog = value },
    activityCommits: () => activityCommits,
    notifications: () => notifications,
    contextMeasures: () => [...contextMeasures],
    contextDirty: () => contextDirty,
    setSessionStatus(status) {
      if (status === undefined) return
      sessionStatuses.set(status.sessionId, status)
    },
    setChildViewer(viewer) { childViewer = viewer },
    attachTaskSource(source) {
      surface.attachTasks(source, {
        diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
        isCleanedUp: () => false,
      })
    },
    async dispose() {
      try {
        surface.dispose()
        await surface.whenRendererReleased()
      } finally {
        pane.restore()
      }
      void bound
    },
  }
}

/** The live `status` nodes of the pane, with their `seg` children. */
function liveStatusRows(pane: TspPane): {
  key: string
  segs: { key: string; text: string; side?: string; priority?: number; tone?: string }[]
}[] {
  const out: { key: string; segs: { key: string; text: string; side?: string; priority?: number; tone?: string }[] }[] = []
  const nodes = wireNodes(pane)
  const ordered = nodes.slice().sort((a, b) => a.id.localeCompare(b.id))
  for (const node of ordered) {
    if (node.k !== 'status') continue
    const segs = nodes
      .filter(child => child.k === 'seg' && child.id.startsWith(`${node.id}.`))
      .map(child => ({
        key: String(child.p.key ?? ''),
        text: typeof child.p.text === 'string' ? child.p.text : '',
        ...(child.p.side === undefined ? {} : { side: String(child.p.side) }),
        ...(child.p.priority === undefined ? {} : { priority: Number(child.p.priority) }),
        ...(child.p.tone === undefined ? {} : { tone: String(child.p.tone) }),
      }))
    out.push({ key: String(node.p.key ?? ''), segs })
  }
  return out
}

/** One row-1 seg's text (or `undefined` when the seg is absent). */
function segText(pane: TspPane, key: string): string | undefined {
  for (const row of liveStatusRows(pane)) {
    const seg = row.segs.find(entry => entry.key === key)
    if (seg !== undefined) return seg.text
  }
  return undefined
}

// ── B-01: the REAL working producer reaches the store and the wire ──────────

test('the commitStatusFacts working producer drives the store activity and the native run row', async () => {
  const harness = await mountActivityHarness()
  try {
    await drawn('the initial dock frame', () => harness.pane.frames().length > 0)
    assert.equal(harness.snapshot().activity.phase, 'idle', 'the baseline phase is idle')

    // The REAL producer: the same `commitStatusFacts` contract the event routing
    // and the cold hydrate use. No patch is hand-built here.
    harness.surface.display.commitStatusFacts({ working: true, busy: true })
    assert.equal(harness.snapshot().activity.phase, 'working',
      'the working fact reached the ONE store through the surface projection')
    assert.equal(harness.snapshot().activity.busy, true, 'busy stays its own machine fact')

    // …and the SAME commit painted the native row (the store update alone paints
    // nothing — PR-A A-04's contract still holds).
    await drawn('the run seg on the wire', () => segText(harness.pane, 'status-r1-run') !== undefined)
    assert.ok(segText(harness.pane, 'status-r1-run')?.includes('work'),
      `the compact run phase is the builtin's: ${segText(harness.pane, 'status-r1-run')}`)

    // The LIFECYCLE end: `working:false` really clears it (presence is the
    // write authority), and the seg leaves the row.
    harness.surface.display.commitStatusFacts({ working: false, busy: false })
    assert.equal(harness.snapshot().activity.phase, 'idle', 'working:false ends the phase')
    await drawn('the run seg leaves the wire', () => segText(harness.pane, 'status-r1-run') === undefined)
  } finally {
    await harness.dispose()
  }
})

// ── B-03: compaction precedence over a still-true busy ──────────────────────

test('compacting and applying-compaction outrank working, and idle clears', async () => {
  const harness = await mountActivityHarness()
  try {
    await drawn('the initial dock frame', () => harness.pane.frames().length > 0)
    harness.surface.display.commitStatusFacts({ working: true, busy: true })
    assert.equal(harness.snapshot().activity.phase, 'working')

    // The compaction bracket opens: the SHARED precedence decides, so a still-busy
    // machine must not hide it.
    harness.surface.display.commitStatusFacts({ compactionPhase: 'summarizing', busy: true })
    assert.equal(harness.snapshot().activity.phase, 'compacting',
      'compacting outranks working (the shared derive, never a local rule)')
    await drawn('the compacting seg', () => segText(harness.pane, 'status-r1-run')?.includes('compact') === true)

    harness.surface.display.commitStatusFacts({ compactionPhase: 'applying' })
    assert.equal(harness.snapshot().activity.phase, 'applying-compaction')
    await drawn('the applying seg', () => segText(harness.pane, 'status-r1-run')?.includes('apply-compact') === true)

    // An explicit `idle` really CLEARS compaction (presence = the write authority).
    harness.surface.display.commitStatusFacts({ compactionPhase: 'idle', working: false, busy: false })
    assert.equal(harness.snapshot().activity.phase, 'idle', "compactionPhase:'idle' clears the phase")
    await drawn('the run seg is gone', () => segText(harness.pane, 'status-r1-run') === undefined)
  } finally {
    await harness.dispose()
  }
})

// ── B-13: a partial fact never clears the facts it does not name ────────────

test('a title/todo-only commit keeps working and the work counts', async () => {
  const harness = await mountActivityHarness()
  try {
    await drawn('the initial dock frame', () => harness.pane.frames().length > 0)
    harness.surface.display.commitStatusFacts({ working: true, busy: true, todos: [{ content: 'a', status: 'pending' }] })
    assert.equal(harness.snapshot().activity.phase, 'working')
    assert.equal(harness.snapshot().activity.todoCount, 1, 'the todo count is the display subject list length')

    // A PARTIAL commit that names neither working nor todos must not clear either.
    harness.surface.display.commitStatusFacts({ sessionTitle: 'a title' })
    assert.equal(harness.snapshot().activity.phase, 'working',
      'an unrelated partial commit never clears the run phase')
    assert.equal(harness.snapshot().activity.todoCount, 1, 'an unrelated partial commit never clears the todo count')
  } finally {
    await harness.dispose()
  }
})

// ── B-05/B-12: the child subject never borrows the main activity ────────────

test('a child subject drops the main-only run/task/projection facts', async () => {
  const harness = await mountActivityHarness()
  try {
    await drawn('the initial dock frame', () => harness.pane.frames().length > 0)
    // Establish the MAIN facts positively first: they are provably paintable.
    harness.surface.display.commitStatusFacts({ working: true, busy: true })
    await drawn('the main run seg', () => segText(harness.pane, 'status-r1-run') !== undefined)

    // The REAL display-subject selector moves to a child through the semantic
    // owner (never a hand-written `view` patch).
    harness.setChildViewer({ id: 'child-a', label: 'research' })
    harness.statusRuntime.refresh()
    assert.equal(harness.snapshot().view.subject.kind, 'subagent', 'the display subject is the child')
    assert.equal(harness.snapshot().activity.phase, 'idle',
      'the child does NOT borrow the main subject run phase')
    assert.equal(harness.snapshot().activity.taskCount, 0, 'no main job count on the child')
  } finally {
    await harness.dispose()
  }
})

// ── B-17: an equivalent repeat publishes nothing ────────────────────────────

test('an identical activity commit bumps no revision and adds no frame', async () => {
  const harness = await mountActivityHarness()
  try {
    await drawn('the initial dock frame', () => harness.pane.frames().length > 0)
    harness.surface.display.commitStatusFacts({ working: true, busy: true })
    await drawn('the run seg', () => segText(harness.pane, 'status-r1-run') !== undefined)
    const revision = harness.surface.status.revision()
    const frames = harness.pane.frames().length

    // The SAME fact again: the store's content-equality dedupe must absorb it.
    harness.surface.display.commitStatusFacts({ working: true, busy: true })
    assert.equal(harness.surface.status.revision(), revision,
      'an identical activity projection does not churn the store revision')
    assert.equal(harness.pane.frames().length, frames, 'no extra frame for an identical commit')
  } finally {
    await harness.dispose()
  }
})

// ── The pure projection: the PR-B item set ──────────────────────────────────

test('the run row and the attention row are the PR-B additions', () => {
  const base = emptyStatusSnapshot()
  const snapshot: StatusSnapshot = {
    ...base,
    activity: deriveActivityStatus(
      { working: true, compacting: false, applyingCompaction: false, approvalOpen: false, questionOpen: false },
      true,
      {
        queuedCount: 0,
        taskCount: 2,
        childAgentCount: 1,
        taskTotalCount: 4,
        childAgentTotalCount: 3,
        failedTaskCount: 1,
        questionAttentionCount: 1,
        todoCount: 0,
      },
    ),
  }
  const rows = nativeStatuslineRows(snapshot)
  assert.equal(rows.length, 2, 'both rows project when the run and attention facts exist')
  const rowOne = children(rows[0]!)
  const keys = rowOne.map(node => props(node).key)
  assert.ok(keys.includes('status-r1-run'), `row 1 carries the run seg: ${keys.join(',')}`)
  assert.ok(keys.includes('status-r1-attention'), `row 1 carries the attention seg: ${keys.join(',')}`)
  const texts = segTexts(rows)
  // The `!` failure, the agents/jobs pair and the `?` Question are the builtin's
  // own compact vocabulary — never a TSP re-implementation.
  const attention = texts.find(text => text.includes('!1')) ?? ''
  assert.ok(attention.includes('1/3a'), `the agents pair is the builtin's: ${attention}`)
  assert.ok(attention.includes('2/4j'), `the jobs pair is the builtin's: ${attention}`)
  assert.ok(attention.includes('?1'), `the parked Question is the builtin's: ${attention}`)
})

test('PR-B: an idle subject with no work shows no run seg and no empty badge', () => {
  const rows = nativeStatuslineRows(emptyStatusSnapshot())
  for (const row of rows) {
    for (const seg of children(row)) {
      assert.notEqual(props(seg).key, 'status-r1-run', 'idle never paints a run seg')
      assert.notEqual(props(seg).key, 'status-r1-attention', 'no empty attention badge')
    }
  }
})

// ── B-07/B-08: the REAL TaskBrowserRuntime GLOBAL summary ──────────────────

/** A real Task Center source over one scripted roster + one descendant set. */
function taskSourceOf(options: {
  readonly jobs: readonly TaskBrowserJobInput[]
  readonly descendants: readonly TaskSubagentEntry[]
}): TaskSurfaceSource {
  const subject = {}
  return {
    sessionId: () => SESSION_ID,
    captureSubject: () => subject as never,
    subjectMatches: candidate => candidate === subject,
    enterView: async () => {},
    interruptSubagent: async () => ({ kind: 'committed' } as never),
    rowSelectionDisposition: (_row, jobDetail) => jobDetail,
    subagentJobTranscriptId: () => undefined,
    subagentJobViewHint: status => status,
    jobObservation: { open: () => () => {}, stop: async () => ({ kind: 'requested' }) },
    jobs: { list: () => [...options.jobs], subscribe: () => () => {} },
    taskRead: {
      currentKey: () => `g1:${SESSION_ID}`,
      currentSessionId: () => SESSION_ID,
      readTask: async () => ({
        parentSessionId: SESSION_ID,
        parentAvailable: true,
        descendants: [...options.descendants],
        jobs: [...options.jobs],
      }),
      activityOf: (childId) => {
        const entry = options.descendants.find(candidate => candidate.id === childId)
        return entry?.kind === 'child' ? entry.activity : 'inactive'
      },
    },
  }
}

test('the GLOBAL TaskBrowserRuntime summary reaches the store and the native attention row', async () => {
  const harness = await mountActivityHarness()
  try {
    await drawn('the initial dock frame', () => harness.pane.frames().length > 0)
    // Jobs-only: 2 running of 4 tracked, no descendant catalog at all.
    harness.attachTaskSource(taskSourceOf({
      jobs: [
        { id: 'j1', kind: 'bash', label: 'build', status: 'running', startedAt: 1_000 },
        { id: 'j2', kind: 'bash', label: 'test', status: 'running', startedAt: 1_001 },
        { id: 'j3', kind: 'bash', label: 'lint', status: 'completed', startedAt: 1_002, finishedAt: 1_100 },
        { id: 'j4', kind: 'bash', label: 'docs', status: 'completed', startedAt: 1_003, finishedAt: 1_101 },
      ],
      descendants: [],
    }))
    harness.surface.refreshTasks()
    await drawn('the job summary published', () => harness.snapshot().activity.taskTotalCount === 4)

    const activity = harness.snapshot().activity
    assert.equal(activity.taskCount, 2, 'the running job count came from the real roster')
    assert.equal(activity.taskTotalCount, 4, 'the tracked total came from the real roster')
    assert.equal(activity.childAgentCount, 0, 'no descendant catalog means no agent count')
    // The GLOBAL summary here comes from `TaskBrowserRuntime`, the one owner
    // that DOES hold the failure-acknowledgement lifetime, so its
    // `failedAttention` is a real fact: this roster has no failed record, so the
    // count is 0 — present and truthful, never absent and never fabricated.
    assert.equal(activity.failedTaskCount, 0, 'the global summary carries its real failed-attention fact')

    // …and the SAME projection painted the native attention seg.
    await drawn('the attention seg on the wire', () => segText(harness.pane, 'status-r1-attention') !== undefined)
    const text = segText(harness.pane, 'status-r1-attention') ?? ''
    assert.ok(text.includes('2/4j'), `the jobs pair is the builtin's: ${text}`)
    assert.ok(!text.includes('a'), `an agents-only figure is NOT printed for a jobs-only session: ${text}`)
  } finally {
    await harness.dispose()
  }
})

test('an agents-only catalog paints the agent figure and no 0/0 jobs', async () => {
  const harness = await mountActivityHarness()
  try {
    await drawn('the initial dock frame', () => harness.pane.frames().length > 0)
    harness.attachTaskSource(taskSourceOf({
      jobs: [],
      descendants: [
        { kind: 'child', id: 'child-1', label: 'a', mode: 'continuable', activity: 'running', hasChildren: false, parentId: '', depth: 1 },
        { kind: 'child', id: 'child-2', label: 'b', mode: 'continuable', activity: 'running', hasChildren: false, parentId: '', depth: 1 },
        { kind: 'child', id: 'child-3', label: 'c', mode: 'continuable', activity: 'inactive', hasChildren: false, parentId: '', depth: 1 },
      ],
    }))
    harness.surface.refreshAgents()
    await drawn('the agent summary published', () => harness.snapshot().activity.childAgentTotalCount === 3)

    const activity = harness.snapshot().activity
    assert.equal(activity.childAgentCount, 2, 'the running agents came from the real catalog')
    assert.equal(activity.childAgentTotalCount, 3, 'the total came from the real catalog')
    assert.equal(activity.taskCount, 0, 'no job rows in this catalog')

    await drawn('the attention seg on the wire', () => segText(harness.pane, 'status-r1-attention') !== undefined)
    const text = segText(harness.pane, 'status-r1-attention') ?? ''
    assert.ok(text.includes('2/3a'), `the agents pair is the builtin's: ${text}`)
    assert.ok(!text.includes('j'), `a jobs-only figure is NOT printed for an agents-only catalog: ${text}`)
  } finally {
    await harness.dispose()
  }
})

test('a session reset drops the old session counts instead of inheriting them', async () => {
  const harness = await mountActivityHarness()
  try {
    await drawn('the initial dock frame', () => harness.pane.frames().length > 0)
    harness.attachTaskSource(taskSourceOf({
      jobs: [{ id: 'j1', kind: 'bash', label: 'build', status: 'running', startedAt: 1_000 }],
      descendants: [],
    }))
    harness.surface.refreshTasks()
    await drawn('the old job summary published', () => harness.snapshot().activity.taskCount === 1)
    assert.equal(harness.snapshot().activity.taskCount, 1, 'the old session has a job count')

    // The REAL generation-bump reset path.
    harness.surface.resetTasks()
    assert.equal(harness.snapshot().activity.taskCount, 0,
      'the new session never inherits the old session counts')
    assert.equal(harness.snapshot().activity.taskTotalCount, 0)
  } finally {
    await harness.dispose()
  }
})

// ── B-04: a PARKED Question is `?N`, never a waiting-question phase ─────────

/** Script only the Host-facing interaction port; the mounted TSP seat and status publisher are real. */
async function mountQuestionOwner() {
  const harness = await mountActivityHarness(true)
  let snapshot: QuestionSurfaceSnapshot = { sessionId: SESSION_ID, active: [], settled: [], queuedReplyCallIds: new Set() }
  const subscribers = new Set<() => void>()
  let approvalListener: ApprovalRequestListener | undefined
  let questionProvider: UserQuestionProvider | undefined
  let claimGate: Promise<void> | undefined
  let claimEntered: (() => void) | undefined
  const port: QuestionInteractionPort = {
    onRequest: provider => { questionProvider = provider; return true },
    subscribe: (_sessionId, listener) => { subscribers.add(listener); return () => { subscribers.delete(listener) } },
    snapshot: sessionId => sessionId === SESSION_ID ? snapshot : undefined,
    claimTimedWait: async () => {
      claimEntered?.()
      await claimGate
      return undefined
    },
    answerContinued: async () => 'queued',
  }
  harness.attachTaskSource(taskSourceOf({ jobs: [], descendants: [] }))
  harness.surface.bindRendererInput()
  harness.surface.attachInteraction({
    questions: port,
    onApprovalRequest: listener => { approvalListener = listener },
  }, { lookupCallArgs: () => undefined, dangerCommand: () => false })
  return {
    ...harness,
    setSnapshot: (next: QuestionSurfaceSnapshot) => {
      snapshot = next
      for (const listener of subscribers) listener()
    },
    holdClaim() {
      let release!: () => void
      claimGate = new Promise<void>(resolve => { release = resolve })
      const entered = new Promise<void>(resolve => { claimEntered = resolve })
      return { entered, release }
    },
    deliverQuestion(request: QuestionRequestView) {
      assert.ok(questionProvider, 'the real controller registered its live provider')
      return questionProvider(request, async () => ({ answers: [] }))
    },
    deliverApproval(request: ApprovalRequestLike) {
      assert.ok(approvalListener, 'the runtime registered its approval listener')
      return Promise.resolve(approvalListener(request, async () => 'unavailable'))
    },
    hasReloadBlockingInput: () => harness.surface.hasReloadBlockingInteraction(),
  }
}

const continuedQuestion = {
  sessionId: SESSION_ID,
  callId: 'c1',
  questions: [{ id: 'q1', question: 'Late answer?', options: [{ label: 'yes' }, { label: 'no' }] }],
  state: 'continued' as const,
}

test('parked Question attention is distinct from a presented waiting phase', async () => {
  const owner = await mountQuestionOwner()
  const approval = new AbortController()
  let settled: Promise<unknown> | undefined
  try {
    owner.setSnapshot({
      sessionId: SESSION_ID, active: [continuedQuestion], settled: [], queuedReplyCallIds: new Set(),
    })
    await drawn('parked attention reached the wire', () => segText(owner.pane, 'status-r1-attention')?.includes('?1') === true)
    assert.equal(owner.snapshot().activity.questionAttentionCount, 1)
    assert.equal(owner.snapshot().activity.phase, 'idle')
    assert.equal(segText(owner.pane, 'status-r1-run'), undefined)
    const attention = segText(owner.pane, 'status-r1-attention')!
    assert.doesNotMatch(attention, /\d+\/\d+[aj]/)

    owner.pane.key('\x1bq')
    await drawn('continued list showed the parked call', () => wireNodes(owner.pane).some(node => String(node.p.text ?? '').includes('c1')))
    owner.pane.key('\r')
    await drawn('reopened Question waiting phase', () => owner.snapshot().activity.phase === 'waiting-question')
    assert.equal(owner.snapshot().activity.questionAttentionCount, 0)
    await drawn('waiting-question reached the wire', () => segText(owner.pane, 'status-r1-run')?.includes('w-question') === true)
    assert.equal(segText(owner.pane, 'status-r1-attention')?.includes('?1') ?? false, false)
    settled = owner.deliverApproval({
      toolName: 'bash', reason: 'queued behind continued Question', sessionId: SESSION_ID, signal: approval.signal,
    })
    assert.equal(owner.snapshot().activity.phase, 'waiting-question')
    owner.setSnapshot({
      sessionId: SESSION_ID, active: [], settled: [{ sessionId: SESSION_ID, callId: 'c1', answers: [] }], queuedReplyCallIds: new Set(),
    })
    await drawn('the queued Approval owns the phase after authoritative Question settlement',
      () => owner.snapshot().activity.phase === 'waiting-approval')
    approval.abort()
    await settled
    await drawn('the waiting row disappeared', () => segText(owner.pane, 'status-r1-run') === undefined)
    assert.equal(owner.snapshot().activity.phase, 'idle')
  } finally {
    approval.abort()
    await settled
    await owner.dispose()
  }
})

// ── B-24/B-29: the navigation lifecycle owns the activity subject ──────────

test('a session switch drops the outgoing activity before the new subject commits', async () => {
  const harness = await mountActivityHarness()
  try {
    await drawn('the initial dock frame', () => harness.pane.frames().length > 0)
    harness.surface.display.commitStatusFacts({ working: true, busy: true })
    await drawn('the run seg on the wire', () => segText(harness.pane, 'status-r1-run') !== undefined)

    // The REAL hydration window (the generation-bump signal a committed switch
    // runs first): the outgoing subject's activity must go with its transcript.
    harness.surface.display.beginSessionHydration()
    await drawn('the hydration frame without a status row', () => liveStatusRows(harness.pane).length === 0)

    // The generation reset (the session-lifecycle owner's explicit clear).
    harness.surface.resetSubjectStatus()
    assert.equal(harness.snapshot().activity.phase, 'idle',
      'the outgoing subject working fact does not survive the generation bump')
    assert.equal(harness.snapshot().activity.taskCount, 0)
  } finally {
    await harness.dispose()
  }
})

test('a disposed surface publishes nothing from a late owner callback', async () => {
  const harness = await mountActivityHarness()
  try {
    await drawn('the initial dock frame', () => harness.pane.frames().length > 0)
    harness.surface.display.commitStatusFacts({ working: true, busy: true })
    assert.equal(harness.snapshot().activity.phase, 'working')
    const revision = harness.surface.status.revision()
    await harness.dispose()

    // A LATE producer callback on the retained seam: the mount it belonged to is
    // gone, so it must not write the store and must not render.
    harness.surface.display.commitStatusFacts({ working: false, busy: false })
    assert.equal(harness.surface.status.revision(), revision,
      'a disposed surface commits no further activity')
  } finally {
    await harness.pane.restore()
  }
})

// ── B-14/B-15/B-16: absent statistics paint nothing ────────────────────────

test('an absent TTFB/R5/All sample paints no zero statistic', () => {
  const rows = nativeStatuslineRows(emptyStatusSnapshot())
  for (const row of rows) {
    for (const seg of children(row)) {
      assert.notEqual(props(seg).key, 'status-r2-ttfb', 'no latency sample means no latency seg')
      assert.notEqual(props(seg).key, 'status-r2-speed', 'no rate sample means no rate seg')
      assert.notEqual(props(seg).key, 'status-r2-cache', 'no cache fact means no cache seg')
    }
  }
})

test('a partial performance projection renders only the facts it has', () => {
  const base = emptyStatusSnapshot()
  const withR5: StatusSnapshot = {
    ...base,
    usage: { ...base.usage, performance: { llmMs: 0, tokensPerSec: 116 } },
  }
  const keys = nativeStatuslineRows(withR5).flatMap(row => children(row).map(node => props(node).key))
  assert.ok(keys.includes('status-r2-speed'), 'the R5 fact paints the rate seg')
  assert.ok(!keys.includes('status-r2-ttfb'), 'no latency sample means no latency seg')

  const withLatency: StatusSnapshot = {
    ...base,
    usage: { ...base.usage, performance: { llmMs: 0, firstTokenMs: 2_600 } },
  }
  const latencyKeys = nativeStatuslineRows(withLatency).flatMap(row => children(row).map(node => props(node).key))
  assert.ok(latencyKeys.includes('status-r2-ttfb'), 'the latency fact paints the latency seg')
  assert.ok(!latencyKeys.includes('status-r2-speed'), 'no rate sample means no rate seg')
})

// ── B-22: a read-only seg never advertises an action ───────────────────────

test('the attention seg never advertises a Task Center the renderer cannot open', () => {
  const base = emptyStatusSnapshot()
  const snapshot: StatusSnapshot = {
    ...base,
    activity: deriveActivityStatus(
      { working: false, compacting: false, applyingCompaction: false, approvalOpen: false, questionOpen: false },
      false,
      { queuedCount: 0, taskCount: 1, childAgentCount: 0, taskTotalCount: 2, todoCount: 0 },
    ),
  }
  const rows = nativeStatuslineRows(snapshot)
  const attention = rows
    .flatMap(row => children(row))
    .find(node => props(node).key === 'status-r1-attention')
  assert.ok(attention !== undefined, 'the attention seg is painted')
  // `NO_SURFACE_HINTS.taskBrowserAvailable === false` is the projection's only
  // truth: the builtin therefore omits its `↓ view` hint, and the seg carries
  // NO click action of its own (a native tone/icon never grants a business act).
  const text = String(props(attention).text)
  assert.ok(!text.includes('↓'), `no view hint is advertised: ${text}`)
  assert.equal(props(attention).actions, undefined, 'the seg declares no action')
})

// ── RFL-001: an inadmissible live flow never paints waiting-question ────────

test('a foreign live Question keeps its Host lifetime without publishing a waiting phase', async () => {
  const owner = await mountQuestionOwner()
  const hostLifetime = new AbortController()
  let flow: Promise<unknown> | undefined
  try {
    let ended = false
    flow = owner.deliverQuestion({
      sessionId: 'retired-session', callId: 'c1', timed: false,
      questions: continuedQuestion.questions, signal: hostLifetime.signal,
    }).then(() => { ended = true }, () => { ended = true })
    await Promise.resolve()
    assert.equal(ended, false, 'the Host still owns the live invocation')
    assert.equal(owner.snapshot().activity.phase, 'idle')
    assert.equal(owner.activityCommits().some(facts => facts.phase === 'waiting-question'), false)
  } finally {
    hostLifetime.abort()
    await flow
    await owner.dispose()
  }
})

test('the presented seat owns the waiting phase while a queued approval still blocks reload', async () => {
  const owner = await mountQuestionOwner()
  const question = new AbortController()
  const approval = new AbortController()
  let deliveredQuestion: Promise<unknown> | undefined
  let deliveredApproval: Promise<unknown> | undefined
  try {
    assert.equal(owner.hasReloadBlockingInput(), false)
    deliveredQuestion = owner.deliverQuestion({
      sessionId: SESSION_ID, callId: 'call-live', timed: false,
      questions: continuedQuestion.questions, signal: question.signal,
    }).catch(() => undefined)
    await drawn('live Question owns the seat', () => owner.snapshot().activity.phase === 'waiting-question')
    await drawn('live Question waiting row', () => segText(owner.pane, 'status-r1-run')?.includes('w-question') === true)
    assert.equal(owner.hasReloadBlockingInput(), true)

    deliveredApproval = owner.deliverApproval({
      toolName: 'bash', reason: 'queued approval', sessionId: SESSION_ID, signal: approval.signal,
    })
    assert.equal(owner.snapshot().activity.phase, 'waiting-question')
    assert.equal(owner.hasReloadBlockingInput(), true)

    question.abort()
    await deliveredQuestion
    await drawn('promoted Approval owns the waiting phase', () => owner.snapshot().activity.phase === 'waiting-approval')
    await drawn('Approval waiting row', () => segText(owner.pane, 'status-r1-run')?.includes('w-approval') === true)
    assert.equal(owner.hasReloadBlockingInput(), true)
    approval.abort()
    await deliveredApproval
    await drawn('the seat released its waiting phase', () => owner.snapshot().activity.phase === 'idle')
    assert.equal(owner.hasReloadBlockingInput(), false)
    await drawn('the waiting row disappeared', () => segText(owner.pane, 'status-r1-run') === undefined)
  } finally {
    question.abort()
    approval.abort()
    await Promise.allSettled([deliveredQuestion, deliveredApproval])
    await owner.dispose()
  }
})

test('an Approval admitted to a free seat publishes waiting-approval until settlement', async () => {
  const owner = await mountQuestionOwner()
  const lifetime = new AbortController()
  let settled: Promise<unknown> | undefined
  try {
    settled = owner.deliverApproval({ toolName: 'bash', reason: 'probe', sessionId: SESSION_ID, signal: lifetime.signal })
    await drawn('direct Approval waiting row', () => segText(owner.pane, 'status-r1-run')?.includes('w-approval') === true)
    assert.equal(owner.snapshot().activity.phase, 'waiting-approval')
    lifetime.abort()
    await settled
    await drawn('direct Approval released waiting row', () => segText(owner.pane, 'status-r1-run') === undefined)
    assert.equal(owner.snapshot().activity.phase, 'idle')
  } finally {
    lifetime.abort()
    await settled
    await owner.dispose()
  }
})

// ── RFL-003: a main todo write mid-view never touches the child ─────────────

test('a child subject keeps its own todo count; main todo writes do not leak', async () => {
  const harness = await mountActivityHarness()
  try {
    await drawn('the initial dock frame', () => harness.pane.frames().length > 0)
    // MAIN has 2 todos.
    harness.surface.display.commitStatusFacts({ todos: [{ content: 'a', status: 'pending' }, { content: 'b', status: 'pending' }] })
    assert.equal(harness.snapshot().activity.todoCount, 2)

    // The child commits with its OWN presentation (1 todo) through the REAL
    // semantic owner.
    harness.setChildViewer({ id: 'child-a', label: 'research' })
    harness.setSessionStatus({
      sessionId: 'child-a',
      title: 'child',
      todos: [{ content: 'child todo', status: 'pending' }],
      goal: undefined,
    } as never)
    harness.statusRuntime.refresh()
    assert.equal(harness.snapshot().view.subject.kind, 'subagent')
    assert.equal(harness.snapshot().activity.todoCount, 1,
      'the child todo count came from the child presentation, not the main mirror')

    // A MAIN todo/write lands while the child is displayed: the child's
    // activity must not move (the main mirror is not the child's authority).
    harness.surface.display.commitStatusFacts({ todos: [{ content: 'main only', status: 'pending' }] })
    assert.equal(harness.snapshot().activity.todoCount, 1,
      'a main todo write mid-view never leaks into the child activity')
    assert.equal(harness.snapshot().activity.queuedCount, 0, 'no main queue borrow either')
  } finally {
    await harness.dispose()
  }
})

// ── EXT-F1: a registered flow whose Host claim is still opening does NOT
// paint waiting-question; the phase arrives only when the form is presented ──

test('a blocked timed claim publishes waiting-question only when the form presents', async () => {
  const owner = await mountQuestionOwner()
  const hostLifetime = new AbortController()
  const claim = owner.holdClaim()
  let flow: Promise<unknown> | undefined
  try {
    flow = owner.deliverQuestion({
      sessionId: SESSION_ID, callId: 'c1', timed: true,
      questions: continuedQuestion.questions, signal: hostLifetime.signal,
    }).catch(() => undefined)
    await claim.entered
    assert.equal(owner.snapshot().activity.phase, 'idle')
    assert.equal(owner.activityCommits().some(facts => facts.phase === 'waiting-question'), false)
    claim.release()
    await drawn('the actual form presented', () => owner.snapshot().activity.phase === 'waiting-question')
    await drawn('the form waiting row reached the wire', () => segText(owner.pane, 'status-r1-run')?.includes('w-question') === true)
  } finally {
    claim.release()
    hostLifetime.abort()
    await flow
    await owner.dispose()
  }
})

// ── EXT-F2b: a facts-only commit still repaints its legacy line ─────────────

test('EXT-F2b: a title-only facts commit still updates the legacy dock line', async () => {
  const harness = await mountActivityHarness()
  try {
    await drawn('the initial dock frame', () => harness.pane.frames().length > 0)
    harness.surface.display.commitStatusFacts({ sessionTitle: 'FACTS_ONLY_TITLE' })
    // A facts-only commit has no following display commit — the synchronous
    // flush must still paint the line by itself.
    await drawn('the legacy title line on the wire', () =>
      wireNodes(harness.pane).some(node => typeof node.p.text === 'string' && node.p.text.includes('FACTS_ONLY_TITLE')))
  } finally {
    await harness.dispose()
  }
})

// ── C2: one lifecycle event = one self-consistent activity snapshot ─────────

test('C2: a matched compaction end publishes ONE activity snapshot and one measure', async () => {
  const harness = await mountActivityHarness()
  try {
    await drawn('the initial dock frame', () => harness.pane.frames().length > 0)
    harness.setWorkingFromLog(true)
    harness.route('turn/start', { turn: 1 })
    harness.route('compaction/start', { compactionId: 'c1' })
    harness.route('compaction/summary', { compactionId: 'c1' })
    assert.equal(harness.snapshot().activity.phase, 'applying-compaction')

    const before = harness.activityCommits().length
    harness.route('compaction/end', { compactionId: 'c1' })
    assert.deepEqual(harness.activityCommits().slice(before), [{ phase: 'working', busy: true }],
      'the settle is ONE snapshot: no intermediate `phase=idle,busy=true` ever reaches a subscriber')
    assert.deepEqual(harness.contextMeasures(), ['compaction-end'], 'the context re-measure follows the commit, once')
    assert.equal(harness.contextDirty(), 1)
    await drawn('the turn state resumes on the wire', () => segText(harness.pane, 'status-r1-run')?.includes('work') === true)
  } finally {
    await harness.dispose()
  }
})

test('C2: a turn/end inside an active compaction publishes ONE compacting snapshot, and the matched end releases it', async () => {
  const harness = await mountActivityHarness()
  try {
    await drawn('the initial dock frame', () => harness.pane.frames().length > 0)
    harness.setWorkingFromLog(false)
    harness.route('turn/start', { turn: 1 })
    harness.route('compaction/start', { compactionId: 'c1' })

    const beforeTurnEnd = harness.activityCommits().length
    harness.route('turn/end', { turn: 1, reason: { kind: 'completed' } })
    assert.deepEqual(harness.activityCommits().slice(beforeTurnEnd), [],
      'the derived activity stays compacting/true: no inconsistent intermediate snapshot is published')
    assert.equal(harness.snapshot().activity.phase, 'compacting', 'the interrupted turn keeps the compaction phase')
    assert.equal(harness.snapshot().activity.busy, true, 'the compaction cancel stays armed')
    await drawn('the compacting row survives', () => segText(harness.pane, 'status-r1-run')?.includes('compact') === true)

    const beforeSettle = harness.activityCommits().length
    harness.route('compaction/end', { compactionId: 'c1' })
    assert.deepEqual(harness.activityCommits().slice(beforeSettle), [{ phase: 'idle', busy: false }])
    await drawn('the run seg leaves after the matched end', () => segText(harness.pane, 'status-r1-run') === undefined)
  } finally {
    await harness.dispose()
  }
})

test('C2 negative control: a stale or id-less compaction end publishes, measures and notifies nothing', async () => {
  const harness = await mountActivityHarness()
  try {
    await drawn('the initial dock frame', () => harness.pane.frames().length > 0)
    harness.route('compaction/start', { compactionId: 'c1' })
    const before = harness.activityCommits().length
    harness.route('compaction/end', { compactionId: 'foreign' })
    harness.route('compaction/end', {})
    assert.equal(harness.activityCommits().length, before, 'a stale end never republishes activity')
    assert.deepEqual(harness.contextMeasures(), [], 'a stale end never re-measures the context')
    assert.equal(harness.contextDirty(), 0)
    assert.deepEqual(harness.notifications(), [], 'a stale end never notifies')
  } finally {
    await harness.dispose()
  }
})
