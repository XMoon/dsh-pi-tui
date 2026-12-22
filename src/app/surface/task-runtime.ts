/**
 * The surface-owned Task Center + Job viewer state machine (TS3 §34).
 *
 * This owner holds the WHOLE Task Center application state for the mounted
 * surface: the injected Task read source/deps, the ONE `TaskBrowserRuntime`
 * coordinator (catalog-vs-runtime split, the single-flight + dirty trailing
 * catalog gate, the generation fence, the retained Job snapshot scoped by
 * session key), the browser state (rows, handle, instance token, dataset scope,
 * quick-view state), the selected-Job viewer state (observer disposal, instance
 * token) and the jobs-event subscription.
 *
 * Question attention crosses as an INJECTED read/subscription dependency only:
 * the `QuestionSurfaceController` itself stays in `interaction-runtime.ts`, and
 * no second controller exists.
 *
 * Preserved rules (plan §34/§65): catalog vs runtime refresh split; single-flight
 * + dirty trailing refresh; the generation fence; the retained Job snapshot
 * scoped by session key; the viewer instance token; Job event semantics; the
 * scope reset on a Session generation; Task Browser restoration; and the
 * Question-attention row policy. There is exactly ONE `TaskBrowserRuntime` and
 * ONE catalog refresh gate per surface.
 *
 * @module @xmoon76/dsh-pi-tui/app/surface/task-runtime
 */

import { buildTaskRows, isActiveJobStatus, isSubagentRowInterruptible, subagentInterruptParent, viewerAccessOf, workflowMemberViewerTarget, type TaskBrowserJobInput, type TaskBrowserRow } from '../../domain/task/browser.ts'
import { TaskBrowserRuntime, type TaskBrowserDatasetScope, type TaskBrowserRuntimeHooks, type TaskBrowserSummary } from './task-browser-runtime.ts'
import { isTaskItemActive, projectTaskItems, rowGroup, taskRowLabel, taskTreePrefix, viewerAccessHint, type TaskPanelItem, type TaskScope } from './task-presentation.ts'
import { fullQuestionRows, questionIdentityOf, quickQuestionRows } from './task-attention.ts'
import type { QuestionAttentionRow } from './question-controller.ts'
import type { JobInspectorHandle, TuiApp, WorkflowAction } from '../../tui-app.ts'
import type { SurfaceDisplaySeam, DisplayActivityFacts } from './display-seam.ts'
import type { TaskBrowserPresentationHandle, TaskCenterPresentationPort, TeamBrowserPresentation, TeamMemberPresentation } from './task-presentation-port.ts'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import type { SessionSubject } from '../session/subject.ts'
import type { JobObservationPort, JobObservedSnapshot, JobStopOutcome } from '../../runtime/job-observation-port.ts'
import type { SubagentInterruptOutcome } from '../../runtime/subagent-port.ts'
import type { TeamBoardReadPort } from '../../runtime/team-board-read-port.ts'
import { isCancellation, runOwned } from '../../runtime/process/tasks.ts'
import { runSyncDisposalSteps, runSyncDisposalStepsWithPrimary } from '../../runtime/process/disposal.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import {
  fullscreenOnlyCompanionRouter,
  type CompanionOpenRouter,
  type CompanionTargetPayload,
} from '../companion/open-router.ts'

/**
 * The roster-feed capability the Task Center consumes (A4-6, plan §15; M3-5
 * PR2/PR3). Optional: a composition without a roster source has no dock roster
 * feed and no Job viewer. The runner keeps the selected backend-specific read
 * (Direct maps it to the Host JobRegistry `ctx.jobs`; Remote to the official
 * Client Jobs via `remoteSources.task.jobs()`) plus the `JobId`/`SessionId`
 * casts; the surface never imports the Host service or learns which backend
 * produced the rows. The retained-snapshot fence for a transient read failure
 * is owned by {@link TaskRuntime.attachTasks}.
 *
 * `list`/`subscribe` are ONLY the roster feed. The selected-Job detail/Stop
 * capability is `jobObservation` (both backends), so this interface never
 * carries a backend-specific detail/kill read: the neutral Task/Job UI has no
 * backend-specific Job authority (M3-5 PR3).
 */
export interface TaskSurfaceJobs {
  /** A FRESH roster read of the current root's roster (the selected source's
   *  `list` contract; throws on a failed read). */
  list(sessionId: string | undefined): readonly TaskBrowserJobInput[]
  /** Subscribe to scope-owned roster/runtime events (the `owners: 'scope'`
   *  filter). */
  subscribe(listener: (event: { readonly type: string }) => void): () => void
}

/**
 * The selected Task read capability the Task Center consumes (plan §15.2): the
 * full semantic Task read plus the two live facts the coordinator needs at
 * commit time. The runner supplies it from the SELECTED application runtime
 * (Direct maps it to the Host Agent registry/catalog, Remote to the official
 * Client projections/Session list), so the surface never learns which backend
 * produced the rows.
 */
export interface TaskSurfaceRead {
  currentKey: TaskBrowserRuntimeHooks['currentKey']
  currentSessionId(): string | undefined
  /** The selected Task semantic read (descendant tree + root Job roster). */
  readTask: TaskBrowserRuntimeHooks['readTask']
  /** The selected current-activity read of one child, at commit time. */
  activityOf: TaskBrowserRuntimeHooks['activityOf']
}

/**
 * The narrow production capability the Task Browser / Job viewer need
 * (plan §15.2). Injected by the runner; no Backend port is added for
 * symmetry. The `jobs`/`taskRead` halves are independently optional (the
 * corresponding selected source), mirroring the runner's two original
 * conditional wiring blocks.
 */
export interface TaskSurfaceSource {
  /** The live root session id (undefined = no live agent). */
  sessionId(): string | undefined
  /** Capture the exact ownership subject for the destructive-intent fence. */
  captureSubject(): SessionSubject | undefined
  /** Whether a captured subject is still the current owner generation. */
  subjectMatches(subject: SessionSubject | undefined): boolean
  /** Open the child transcript viewer (session-owned, async hydration). */
  enterView(
    childId: string,
    label: string | undefined,
    mode: 'one-shot' | 'continuable',
    parentSessionId: string,
    activity: 'running' | 'inactive',
    depth?: number,
  ): Promise<void>
  /** Stop one continuable child through the session writer admission. */
  interruptSubagent(parentSessionId: string, childSessionId: string): Promise<SubagentInterruptOutcome>
  /** The root row-selection disposition helper (public root seam). */
  rowSelectionDisposition(
    row: { readonly kind: 'job' | 'subagent' } | undefined,
    jobDetail: 'close' | 'keep-open',
  ): 'close' | 'keep-open'
  /** The subagent-job child-session-id probe (public root seam). */
  subagentJobTranscriptId(snapshot: unknown): string | undefined
  /** The subagent-job viewer body hint (public root seam). */
  subagentJobViewHint(status: string, detail: string | undefined): string
  /** The selected-Job observation port (`backend.jobObservation`). */
  readonly jobObservation: JobObservationPort
  readonly jobs?: TaskSurfaceJobs
  readonly taskRead?: TaskSurfaceRead
  /**
   * FR2: the READ-ONLY Team board source of the exact captured Root Session
   * (`backend.teamBoard`). Optional so a composition without a Team board
   * (tests, a backend without the projection) simply presents Work-only;
   * production always supplies it. It NEVER carries a Team write.
   */
  readonly teamBoard?: TeamBoardReadPort
}

/** The task-center lifetime inputs the surface borrows from the runner. */
export interface TaskSurfaceDeps {
  /** The runner's diagnostics channel for the owned async flows. */
  readonly diag: Diag
  /** The runner's cleanup latch: the ORIGINAL `cleanedUp` fence. A late async
   *  result or a teardown-triggered refresh must stop touching the surface the
   *  moment the runner begins teardown, before `surface.dispose()`. */
  readonly isCleanedUp: () => boolean
}

/**
 * The Question-attention integration the Task Center consumes (plan §34): an
 * injected presentation READ and refresh only — the `QuestionSurfaceController`
 * stays with its own owner (`interaction-runtime.ts`) and there is never a
 * second controller here.
 */
export interface TaskQuestionAttention {
  /** The current detached attention rows (presentation read only). */
  rows(): readonly QuestionAttentionRow[]
  /** Re-derive continued-question answerability before composing a frame. */
  reconcile(): void
  /** Re-publish the parked-Question count into the surface chrome. */
  publish(): void
  /** Reopen the SAME controller entry for one attention row (false = stale). */
  reopen(sessionId: string, callId: string): boolean
}

/**
 * The Full Task Browser's presentation snapshot (the panel's current scope,
 * search state and selection — what the Handle exposes for embedders/tests;
 * the Quick→Full restore round trip retired with the modal Quick, B4-B).
 *
 * The lifecycle owner is this runtime, so the type lives here and the TUI
 * panel consumes it as a TYPE only (TS4 plan §13/§14). The row model
 * (`TaskPanelItem`, `TaskScope`) stays presentation-owned in
 * `task-presentation.ts`, and the concrete Session Hub presenters stay
 * TUI-owned.
 */
export interface TaskBrowserViewState {
  readonly mode: 'full'
  readonly openedFrom: 'command'
  readonly scope: TaskScope
  readonly typeFilter: string | null
  readonly searchMode: boolean
  readonly searchQuery: string
  readonly selectedId: string | null
  readonly expandedIds: ReadonlySet<string>
  readonly collapsedIds: ReadonlySet<string>
}

/** The narrow inputs of the Task Center owner; one cohesive lifetime. */
export interface TaskRuntimeOptions {
  /** The mounted app (throws before `start()`), read through the aggregate.
   * B3-A1 moved every Task Center browser/viewer/chrome commit onto
   * {@link presentation}; this stays the PiTui-only workspace owner (the Job
   * Inspector overlay mount), which the Task Center viewer routes to. */
  readonly mounted: () => TuiApp
  /** PR3-A: the renderer-facing display seam. Background roster/summary
   * commits and the attention reset are reachable while a read-only TSP
   * renderer owns the terminal; they consult the seam's capability flag, the
   * ONE Task Center reachability truth (`supportsTaskCenter`), and are
   * skipped/declined (not faked) when the renderer presents no Task Center.
   * Notices also commit here: the existing notice sink is the ONE
   * renderer-neutral projection, so no second notification port exists. */
  readonly display: () => SurfaceDisplaySeam
  /** B3-A1: the Task Center presentation sink. Late-bound because the runtime
   * is constructed before the renderer mounts; a read before the mount is an
   * internal wiring failure, never a silent no-op port. */
  readonly presentation: () => TaskCenterPresentationPort
  /** The runner's cleanup latch (the ORIGINAL `cleanedUp` fence). */
  readonly isCleanedUp: () => boolean
  /** The injected Question-attention read/subscription (never the controller). */
  readonly attention: TaskQuestionAttention
  /**
   * TSP-7 PR-B: the ONE read-only projection of the GLOBAL summary onto the
   * surface's activity status. The surface (never this owner) is the
   * `StatusStore` writer; this callback carries the SAME already-settled
   * projection `commitSummary` receives, and it runs BEFORE the
   * `supportsTaskCenter` gate — a renderer that presents no Task Center must
   * still not discard a Status fact its owner already proved.
   */
  readonly publishActivity: (facts: DisplayActivityFacts) => void
  /** Split-Client companion-pane router (absent/default = fullscreen-only). */
  readonly companionRouter?: CompanionOpenRouter
  /** Current surface theme family captured into the companion Job payload. */
  readonly currentTheme?: () => 'dark' | 'light' | undefined
  /** Job Inspector overlay opened/closed (true releases the Hub's preview stream). */
  readonly onJobViewerStateChange?: (open: boolean) => void
  /**
   * A catalog row commit landed (the ONE `commitRows` entry, after the global
   * rows were replaced). The Agent Context identity enrichment re-resolves the
   * frame's readable sender names from these rows; this owner stays a label
   * fact source and never learns about transcript presentation.
   */
  readonly onCatalogCommitted?: () => void
}

/** The Task Center / Job viewer owner `createSurfaceRuntime()` consumes. */
export interface TaskRuntime {
  /**
   * Acquire the Task Browser + Job viewer wiring (A4-6, plan §15). Called at
   * the original jobs/subagents wiring position: this owner constructs the
   * `TaskBrowserRuntime` from the injected {@link TaskSurfaceSource} and owns
   * the browser handle, the row-identity source, the jobs-event subscription
   * and the selected-Job observation lifetime.
   */
  attachTasks(source: TaskSurfaceSource, deps: TaskSurfaceDeps): void
  /** The runner's cleanup latch (the ORIGINAL `cleanedUp` fence); false before
   *  `attachTasks`. */
  isCleanedUp(): boolean
  /** The runner diagnostics channel for the owned async flows (late-bound). */
  diag(): Diag
  /** The dock/roster feed (the original `refreshTasks`). */
  refreshTasks(): void
  /** Republish the current Quick projection (used after the Hub interception
   *  attaches so an already-committed Work/Side list is not stranded). */
  republishQuickProjection(): void
  /** A CATALOG refresh of the subagent half (re-lists descendants). */
  refreshAgents(): void
  /** A RUNTIME-only refresh of the subagent half (NEVER re-lists). */
  refreshAgentRuntimeOnly(): void
  /** Whether one child id is a member of the cached descendant catalog. */
  hasTask(childId: string): boolean
  /** The GLOBAL descendant rows of the last catalog commit (before any open
   *  browser's dataset scope filtered them). The SAME committed array — never
   *  a second catalog or a copied child roster. */
  globalRows(): readonly TaskBrowserRow[]
  /** Reset the whole Task Center on a session-generation bump. */
  resetTasks(): void
  /** Open the Task Browser (the `/tasks` Full Task Center and the
   *  Workflow-scoped views). The `quick` modal and its Quick→Full restore
   *  round trip are retired (Phase 3B/B4-B): the on-demand Task Quick
   *  accessory replaced the modal, and every close lands on the editor. */
  openTasksBrowser(
    viewMode: 'full',
    scope?: TaskBrowserDatasetScope,
    header?: string,
  ): void
  /**
   * The on-demand Task Quick's typed selection route (Phase 3B/B4-B). The
   * value is a CURRENT `TaskPanelItem.value` of the Quick projection
   * (`quickTaskProjection` over the runtime's GLOBAL rows + the detached
   * attention rows). Resolves the ONE existing open/reopen path — Question
   * `attention.reopen`, subagent `enterView`, Job view — exactly as the
   * Full browser's selection does; never a Stop; never a second authority.
   * Returns `false` (no surface opened) when the row is unreachable in the
   * current projection, the session fence fails, cleanup has started, or
   * the Question row went stale (`attention.reopen` refuses); a Job /
   * subagent row that survives the fences always opens its routed surface.
   */
  openQuickTaskItem(value: string): boolean
  /** Open one Job from the Task Browser (a subagent job may replace it). */
  openJobView(jobId: string, options?: { readonly forceFullscreen?: boolean }): 'close' | 'keep-open'
  /** The Workflow card action sink (PR2 plan §9/§10/§14.5). */
  handleWorkflowAction(action: WorkflowAction): void
  /** Whether a Workflow-scoped browser can really open the Task Runtime now. */
  scopedBrowserAvailable(): boolean
  /** Repaint the OPEN browser's rows after a Question-attention change. */
  refreshAttentionRows(): void
  /**
   * Early teardown: release the jobs-event subscription at its original FIRST
   * cleanup position (before the Job observation and the browser handle), so
   * no Job listener can refresh a dying surface.
   */
  disposeJobEvents(): void
  /** Release the selected-Job observation + viewer (idempotent). */
  disposeJobObservation(): void
  /** Drop the Task Browser handle + delayed-action token (idempotent). */
  disposeTaskBrowser(): void
}

/**
 * Whether the opt-in Task Center catalog refresh profiler is enabled for this
 * process (`DSH_TUI_TASK_REFRESH_PROFILE=1`). Off by default: the coalescing
 * gate then emits no diagnostics, so the TUI log stays clean.
 */
function taskCatalogRefreshProfilingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DSH_TUI_TASK_REFRESH_PROFILE === '1'
}

/**
 * The task-browser row → panel-item projection (moved with the Task Center
 * wiring, A4-6). JOB rows keep their status/detail; SUBAGENT rows carry the
 * projected runtime activity as the status word, the durable mode as the
 * non-truncatable suffix, and the tree connector from the catalog depth.
 * `canStop` is advertised ONLY for a continuable child with a LIVE running
 * driver — an idle continuable has no driver to stop.
 *
 * JOB rows are openable/stop-capable on BOTH backends: the selected-Job detail
 * and Stop come from the semantic `jobObservation` port the selected backend
 * always provides (M3-5 PR3), never from a backend-specific registry read.
 */
function taskPanelItems(target: readonly TaskBrowserRow[]): TaskPanelItem[] {
  const labels = new Map<string, string>()
  for (const row of target) {
    if (row.kind === 'subagent') labels.set(row.childId, row.label)
  }
  return target.map(row => row.kind === 'external'
    ? {
        value: row.value,
        // An external leaf is VISIBLE with its durable classification and is
        // explicitly not openable/stop-capable: it has no local child Session
        // (rc.2 catalog v2 `mode: 'external'`, S2-B1 §4A.1).
        label: row.label,
        suffix: 'external',
        status: 'External',
        group: rowGroup(row),
        source: 'subagent' as const,
        type: 'subagent',
        active: false,
        canOpen: false,
        canStop: false,
        depth: row.depth,
        hasChildren: false,
        mode: 'external',
      }
    : row.kind === 'job'
    ? {
        value: row.value,
        // A `subagent`-kind job is the registry's reliable contract
        // for a background one-shot delegation: its `one-shot` mode
        // rides as the non-truncatable suffix, like the child rows.
        label: row.jobKind === 'subagent' ? row.label : taskRowLabel(row),
        suffix: row.jobKind === 'subagent' ? 'one-shot' : undefined,
        status: row.status,
        detail: row.detail,
        startedAt: row.startedAt,
        finishedAt: row.finishedAt,
        group: rowGroup(row),
        source: 'job' as const,
        active: isActiveJobStatus(row.status),
        attention: row.attention ?? (row.status === 'failed' || row.status === 'timed_out' || row.status === 'lost'),
        canOpen: true,
        canStop: isActiveJobStatus(row.status),
        // The Tab type filter: job rows filter by their job kind.
        type: row.jobKind,
      }
    : {
        value: row.value,
        // The mode rides as the panel's non-truncatable SUFFIX
        // (`<label> · continuable`): the label itself may truncate on a narrow
        // screen, the mode never silently does. The group/tree/type surface
        // already identifies a subagent, so no `subagent · ` prefix repeats it.
        label: row.label,
        suffix: row.mode,
        status: row.activity,
        group: rowGroup(row),
        source: 'subagent' as const,
        type: 'subagent',
        active: row.activity === 'running',
        canOpen: true,
        // Only a continuable row with a LIVE running driver is Stop-capable
        // (one-shot ids are accepted no-ops for the interrupt transport; an
        // idle continuable has no driver to stop — the UI must not advertise
        // a dead stop verb).
        canStop: isSubagentRowInterruptible(row),
        parentId: row.parentId === '' ? undefined : `agent:${row.parentId}`,
        parentLabel: row.parentId === '' ? undefined : labels.get(row.parentId),
        depth: row.depth,
        hasChildren: row.hasChildren,
        mode: row.mode,
        access: viewerAccessHint(row.mode, viewerAccessOf(row)),
        // The durable descendant tree connector: indentation + branch
        // glyph from the catalog's `depth` (plan §6.7) — a fixed
        // region that never scrolls with the selected label.
        treePrefix: taskTreePrefix(row.depth),
      })
}

/**
 * The ONE passive Quick projection (Phase 3B / B4-A): the active/ancestor/
 * attention policy over the composed rows (parked Question attention above
 * the work rows). The modal-only `view-full` promotion row is retired with
 * the modal Quick (B4-B) — a keyboard promotion action is not a task.
 *
 * It is a pure read over the runtime's already-committed row facts plus the
 * Question controller's detached attention model: it never lists a source,
 * never reads the footer badge back and never keeps a second registry. `N` (the
 * row total the accessory's window shows) is therefore exactly the number of
 * rows the accessory can scroll to.
 */
export function quickTaskProjection(
  rows: readonly TaskBrowserRow[],
  attention: readonly QuestionAttentionRow[],
): TaskPanelItem[] {
  const items = [...quickQuestionRows(attention), ...taskPanelItems(rows)]
  return projectTaskItems(items, {
    scope: 'active',
    autoExpandRunning: true,
    // Quick surfaces attention rows only while no live work is present —
    // the same condition the retired modal Quick evaluated at open.
    includeAttentionInActive: !items.some(isTaskItemActive),
  }).rows
}

/**
 * The opening Task-Browser row projection of ONE Job workspace (Phase 3B /
 * B1-A). It is the FIRST-FRAME identity fallback of the selected-Job view — the
 * observer's snapshots are the authority from the first one on — and it is
 * owned here because this runtime captures it at open time.
 */
export interface JobInspectorOpeningRow {
  readonly jobId: string
  readonly kind: string
  readonly label: string
  readonly status: string
  readonly detail?: string
}

/**
 * The ONE captured state a Job workspace presents: the opening row plus the
 * latest detached observation, or the failure of the observation itself. The
 * TUI panel consumes it as a TYPE only and folds it into its display projection
 * (`deriveJobInspectorView`); the presenter never becomes a second authority
 * over Job facts.
 */
export interface JobInspectorState {
  readonly opening: JobInspectorOpeningRow
  readonly observed?: JobObservedSnapshot
  /** Set only when the observation port refused to open a stream at all. */
  readonly observationError?: string
}

/**
 * The ONE user-facing settlement of a Job Stop (plan J2). It preserves the
 * certainty distinction: an unproven `indeterminate` settlement is never
 * reported as "not stopped" and is never replayed — the authoritative Job
 * streams decide.
 */
export function jobStopNotice(outcome: JobStopOutcome, label: string): { message: string; level: 'info' | 'error' } {
  switch (outcome.kind) {
    case 'requested':
      return { message: `stopping ${label}`, level: 'info' }
    case 'already-finished':
      return { message: `${label} already finished`, level: 'info' }
    case 'not-found':
      return { message: `${label} is no longer active`, level: 'info' }
    case 'rejected':
      return { message: `could not stop ${label}: ${outcome.message}`, level: 'error' }
    case 'indeterminate':
      return { message: `could not confirm stopping ${label} — the state will decide`, level: 'error' }
  }
}

/**
 * Create the surface Task Center / Job viewer owner. Every body is the
 * aggregate's original task/job closure verbatim; only the free variables became
 * the injected `mounted`/`isCleanedUp`/`attention` reads.
 */
export function createTaskRuntime(options: TaskRuntimeOptions): TaskRuntime {
  let taskSource: TaskSurfaceSource | undefined
  let taskDeps: TaskSurfaceDeps | undefined
  let refreshTasks: () => void = () => {}
  let refreshAgents: () => void = () => {}
  let refreshAgentRuntimeOnly: () => void = () => {}
  let taskBrowserRows: TaskBrowserRow[] = []
  /**
   * The GLOBAL projection of the last row commit, before the open browser's
   * dataset scope filtered it. The resident below-editor window is NOT a dataset
   * view: it must keep showing the whole session (Jobs included) while a
   * Workflow-scoped Task Browser is open, so it projects from HERE.
   */
  let taskBrowserGlobalRows: TaskBrowserRow[] = []
  let taskRuntime: TaskBrowserRuntime | undefined
  let taskBrowserScope: TaskBrowserDatasetScope = { kind: 'all' }
  let activeTaskBrowser: TaskBrowserPresentationHandle | undefined
  let activeTaskBrowserToken: object | undefined
  /** FR2: the ONE Team board subscription of the CURRENT browser lifetime. */
  let activeTeamSubscription: (() => void) | undefined
  /** The open browser's mode (always `'full'` when a browser is open — the
   *  Quick modal is retired; Full lists every actionable attention row).
   *  `undefined` = no browser open. */
  let activeTaskBrowserMode: 'full' | undefined
  /**
   * Monotonic identity of the LAST opened Task Browser. The close tails
   * close over the epoch of the browser that opened them, so a browser a
   * synchronous callback opened while the old one was closing can never be
   * overwritten. A retired browser's own token is NOT such a fence: its own
   * `onRetired` legitimately clears it, so "token is clear" cannot be told
   * apart from "someone newer owns the slot".
   */
  let taskBrowserEpoch = 0
  let activeJobViewerClose: (() => void) | undefined
  /**
   * The CURRENT selected-Job viewer instance. The ownership SessionSubject is
   * NOT viewer currentness: a Job viewer is an overlay that never changes the
   * main owner/generation, so a Stop settlement that resolves after THIS
   * viewer was closed or replaced must be dropped by instance identity.
   */
  let activeJobViewerToken: object | undefined
  let jobsEventsDispose: (() => void) | undefined
  // The surface-owned CATALOG refresh GATE (coalescing): every production Task
  // Center catalog invalidation funnels through `refreshAgents()`, which starts
  // at most ONE coordinator catalog read at a time and records any
  // invalidation arriving mid-flight as `dirty`. When the current traversal
  // settles, a single trailing refresh re-reads the latest membership; a
  // session-generation bump resets the whole gate. The runtime epoch/committed
  // fence stays the OVERLAP-correctness authority; this gate is the performance
  // (single-flight) authority.
  let taskCatalogRefreshGeneration = 0
  let taskCatalogRefreshInFlight = false
  let taskCatalogRefreshDirty = false
  let taskCatalogRefreshPendingInvalidations = 0
  /** The GLOBAL durable descendant count of the last committed catalog (NOT the
   *  scope-filtered presentation rows): profiler-only instrumentation state. */
  let taskCatalogDescendants = 0

  /** The injected task capability; only reachable while attached. */
  const taskCenter = (): TaskSurfaceSource => {
    if (taskSource === undefined) throw new Error('the task center is not attached')
    return taskSource
  }
  const companionRouter = (): CompanionOpenRouter => options.companionRouter ?? fullscreenOnlyCompanionRouter
  /** The companion panel id a browser row routes to, if any. */
  const taskRowCompanionPanelId = (row: TaskBrowserRow): 'job' | 'subagent' | undefined => {
    if (row.kind === 'subagent') return 'subagent'
    if (row.kind === 'job') {
      if (row.jobKind === 'subagent' && taskCenter().subagentJobTranscriptId(row) !== undefined) return 'subagent'
      return 'job'
    }
    return undefined
  }
  /** The runner diagnostics channel for the owned async flows. */
  const taskDiag = (): Diag => {
    if (taskDeps === undefined) throw new Error('the task center is not attached')
    return taskDeps.diag
  }

  /**
   * Start exactly ONE Task Center catalog traversal. Ownership state is
   * committed BEFORE `runOwned` invokes the factory: `refreshCatalog()` runs
   * synchronously up to its first await (it emits the loading state
   * immediately), so a re-entrant invalidation from there must already see
   * `inFlight = true`. `trailing` records whether this read was scheduled by a
   * settle (a coalesced trailing read) rather than by a direct invalidation.
   */
  const startTaskCatalogRefresh = (trailing: boolean): void => {
    if (options.isCleanedUp()) return
    const generation = taskCatalogRefreshGeneration
    taskCatalogRefreshInFlight = true
    taskCatalogRefreshDirty = false
    const invalidations = Math.max(1, taskCatalogRefreshPendingInvalidations)
    taskCatalogRefreshPendingInvalidations = 0
    const startedAt = Date.now()
    runOwned('task browser agents refresh', () => taskRuntime!.refreshCatalog(), {
      diag: taskDiag(),
      sessionId: () => taskCenter().sessionId(),
      onResult: () => settleTaskCatalogRefresh(generation, invalidations, trailing, startedAt, 'ok'),
      onCancel: () => settleTaskCatalogRefresh(generation, invalidations, trailing, startedAt, 'cancelled'),
      onError: () => settleTaskCatalogRefresh(generation, invalidations, trailing, startedAt, 'error'),
    })
  }
  /**
   * Release the gate after ONE traversal settles. A settled refresh of a
   * SUPERSEDED generation (a session switch happened mid-flight) is a gate
   * no-op: the new generation owns the gate, and the old traversal must neither
   * clear the new session's in-flight mark nor schedule a trailing read. (It is
   * still profiled, with only its own start-time facts.) Otherwise the gate is
   * released and, when any invalidation arrived while the traversal was in
   * flight, EXACTLY ONE trailing refresh starts.
   */
  const settleTaskCatalogRefresh = (
    generation: number,
    invalidations: number,
    trailing: boolean,
    startedAt: number,
    outcome: 'ok' | 'cancelled' | 'error',
  ): void => {
    const superseded = generation !== taskCatalogRefreshGeneration
    if (taskCatalogRefreshProfilingEnabled()) {
      // Opt-in profile (default off): one line per REAL started traversal —
      // including one of a SUPERSEDED generation, whose result never commits.
      // A superseded line carries ONLY the facts captured when the read
      // started; the current gate/catalog state belongs to the new session and
      // must not be attributed to the old read. Never records session ids,
      // prompts or child labels.
      const fields: Record<string, unknown> = {
        elapsedMs: Date.now() - startedAt,
        invalidations,
        trailing,
        outcome,
        generation,
        superseded,
      }
      if (!superseded) {
        fields.dirtyAtSettle = taskCatalogRefreshDirty
        // Only an `ok` read COMMITTED a catalog: a failed/cancelled read leaves
        // the previous membership in place, so the last committed count must
        // not be reported as this traversal's descendant scale.
        if (outcome === 'ok') fields.descendants = taskCatalogDescendants
      }
      taskDiag().info('task catalog refresh profile', fields)
    }
    if (superseded) return
    taskCatalogRefreshInFlight = false
    if (!taskCatalogRefreshDirty) return
    taskCatalogRefreshDirty = false
    startTaskCatalogRefresh(true)
  }
  /** Reset the task-browser dataset scope to the global dataset (PR2 plan
   *  §10.8): every close path (Esc, row selection) clears the scope so the
   *  next ordinary `/tasks` / ↓ Task Center sees `all` again. */
  const resetTaskBrowserScope = (): void => {
    taskBrowserScope = { kind: 'all' }
    taskRuntime?.setScope({ kind: 'all' })
  }
  /** Release the CURRENT browser lifetime's ONE Team board subscription. */
  const releaseTeamSubscription = (): void => {
    const sub = activeTeamSubscription
    activeTeamSubscription = undefined
    sub?.()
  }
  /**
   * The READ-ONLY Team page members: the official Subagent catalog rows the
   * current commit already produced (member NAME is the official `path ?? childId`),
   * plus the Root (`lead`, its activity read from the live source). Never a
   * second catalog traversal and never the task owner fields.
   */
  const projectTeamMembers = (rootSessionId: string): TeamMemberPresentation[] => {
    const source = taskCenter()
    const rootActivityRaw = source.taskRead?.activityOf(rootSessionId)
    const rootActivity: TeamMemberPresentation['activity'] = rootActivityRaw === 'running'
      ? 'running' : rootActivityRaw === 'idle' ? 'idle' : 'unknown'
    const members: TeamMemberPresentation[] = [{
      value: `member:${rootSessionId}`,
      id: rootSessionId,
      name: 'lead',
      activity: rootActivity,
      kind: 'root',
      depth: 0,
    }]
    for (const row of taskBrowserGlobalRows) {
      if (row.kind === 'subagent') {
        members.push({
          value: `member:${row.childId}`,
          id: row.childId,
          name: row.path ?? row.childId,
          activity: row.activity,
          kind: 'subagent',
          depth: row.depth,
        })
      } else if (row.kind === 'external') {
        members.push({
          value: `member:${row.childId}`,
          id: row.childId,
          name: row.path ?? row.childId,
          activity: 'unknown',
          kind: 'external',
          depth: row.depth,
        })
      }
    }
    return members
  }
  /**
   * Build the READ-ONLY Team page DTO for one captured Root Session. Returns
   * undefined ONLY for a CONFIRMED child (`not-root`) or when no Team board
   * source exists — both are Work-only. A `session-missing` / `authority-missing`
   * / `stale` board is NOT a child, so it presents an explicit Team error page
   * (never fabricated empty tasks) and keeps its subscription for recovery.
   */
  const buildTeamPresentation = (sessionId: string): TeamBrowserPresentation | undefined => {
    const board = taskSource?.teamBoard
    if (board === undefined) return undefined
    const snapshot = board.read(sessionId)
    if (snapshot.kind === 'unavailable' && snapshot.cause === 'not-root') return undefined
    return { snapshot, members: projectTeamMembers(sessionId) }
  }
  // The four coordinator commits: the row-identity source for the open
  // browser's select path always reflects the latest commit, and the repaint
  // targets ONLY the open handle. Every commit keeps the runner's `cleanedUp`
  // fence.
  /**
   * Task Center rows = Question attention ABOVE the work rows (§7.2/§9.3).
   * Attention is composed from the controller's detached presentation model
   * only — Task Center never reads the Question projection or the Inbox — and
   * it is composed BEFORE the first frame so a work-only list never flashes.
   */
  const taskPanelItemsWithAttention = (
    rows: readonly TaskBrowserRow[],
  ): TaskPanelItem[] => {
    const attention = options.attention.rows()
    return [...fullQuestionRows(attention), ...taskPanelItems(rows)]
  }

  /**
   * Publish the passive Quick accessory window (B4-A). The accessory is
   * PiTui-only chrome exactly like the roster badge and the summary: a renderer
   * without a Task Center (read-only TSP) skips the commit instead of mounting a
   * fake projection. The rows are re-projected from the runtime's committed GLOBAL
   * row facts + the controller's detached attention model on every call — this sink
   * is NEVER a second catalog, never a dataset view, and it never acknowledges a
   * failure.
   */
  const publishQuickProjection = (): void => {
    if (options.isCleanedUp()) return
    if (!options.display().supportsTaskCenter) return
    options.presentation().setQuickTaskItems(quickTaskProjection(taskBrowserGlobalRows, options.attention.rows()))
  }

  const commitRows = (rows: readonly TaskBrowserRow[], preferred?: string, globalRows?: readonly TaskBrowserRow[]): void => {
    if (options.isCleanedUp()) return
    taskBrowserRows = [...rows]
    // The open browser's rows may be dataset-SCOPED (a Workflow phase/run); the
    // resident window is not that view, so it projects from the SAME commit's
    // global rows and never from a narrower dataset.
    if (globalRows !== undefined) taskBrowserGlobalRows = [...globalRows]
    // The passive below-editor accessory projects from THIS commit whether or
    // not a modal browser is open (B4-A): an unopened browser is not a reason
    // to leave the live task window stale.
    publishQuickProjection()
    // The GLOBAL descendant facts moved (new children/labels or a first
    // catalog arrival): the surface's Agent Context identity enrichment
    // re-resolves the current frame from THESE rows — never a second roster.
    options.onCatalogCommitted?.()
    if (activeTaskBrowserMode === undefined) {
      // No browser open: only the select-path identity source is updated.
      return
    }
    // FR2: an OPEN Team page re-projects its members from THIS commit (the same
    // global rows) and its snapshot from the live board — never a second
    // catalog traverse. The panel repaints only while the Team page is visible.
    if (activeTeamSubscription !== undefined) {
      const sessionId = taskCenter().sessionId()
      if (sessionId !== undefined) {
        const next = buildTeamPresentation(sessionId)
        activeTaskBrowser?.setTeamPage?.(next) // undefined REVOKES to Work-only
      }
    }
    activeTaskBrowser?.setItems(taskPanelItemsWithAttention(rows), preferred)
  }
  const commitBadge = (running: ReadonlyArray<{ id: string; label: string }>): void => {
    if (options.isCleanedUp()) return
    // PR3-A: the roster badge is Task-Center chrome; a renderer without it
    // (read-only TSP) legitimately skips the commit — never a fake roster.
    if (!options.display().supportsTaskCenter) return
    options.presentation().setAgents(running.map(entry => ({
      id: entry.id,
      label: entry.label,
      activity: 'running',
    })))
  }
  const commitSummary = (summary: TaskBrowserSummary): void => {
    // Profiler-only: remember the GLOBAL durable descendant count of this
    // commit. `summary.totalAgents` is projected before the browser's dataset
    // scope filters the rows, so it stays the catalog scale for a scoped
    // browser too — and it excludes the Job rows that `rows()` carries.
    taskCatalogDescendants = summary.totalAgents
    // TSP-7 PR-B: project the SAME GLOBAL summary onto the surface's activity
    // status BEFORE the Task Center capability gate. The summary is already
    // fenced by this runtime's own session/catalog generation, so a renderer
    // that presents no Task Center still must not discard a fact its owner
    // proved. This is a READ-ONLY projection: no catalog walk, no ack.
    options.publishActivity({
      taskCount: summary.runningJobs,
      taskTotalCount: summary.totalJobs,
      childAgentCount: summary.runningAgents,
      childAgentTotalCount: summary.totalAgents,
      failedTaskCount: summary.failedAttention,
    })
    if (options.isCleanedUp()) return
    if (!options.display().supportsTaskCenter) return
    options.presentation().setTaskSummary(summary)
  }
  const commitRefreshState = (state: 'loading' | 'ready' | 'stale', error?: string): void => {
    if (options.isCleanedUp()) return
    activeTaskBrowser?.setRefreshState?.(state, error)
  }

  /**
   * Open the selected-Job status viewer. Its facts are backend-neutral: the
   * opening Task row is the fallback until the FIRST observed snapshot, and
   * from then on the viewer repaints the LATEST local observation — its timer
   * never reads Host/Client Job output. `jobObservation.stop` is the one Stop
   * mutation, fenced by the viewer's captured subject + the latest active
   * status.
   */
  const openJobStatusViewer = (
    jobId: string,
    row: { readonly jobKind: string; readonly label: string; readonly status: string; readonly detail?: string },
  ): void => {
    const source = taskCenter()
    const ownerSessionId = source.sessionId()
    if (ownerSessionId === undefined) {
      // No live root session: nothing to observe. Retire the previous viewer
      // (it belonged to the session that just went away) rather than leaving a
      // ghost observation behind; never open a new one on a dead session.
      const previousCloser = activeJobViewerClose
      activeJobViewerClose = undefined
      previousCloser?.()
      return
    }
    // The destructive-intent fence is captured at OPEN time (like the browser
    // fence): a Stop confirmed later belongs to THIS viewer's subject.
    const viewerSubject = source.captureSubject()
    // …and the viewer INSTANCE token is the currentness fence: the ownership
    // subject alone stays current across a same-Session Job A -> Job B
    // replacement, so a stale settlement is dropped by identity.
    //
    // The NEW intent is committed BEFORE the previous viewer is closed:
    // closing it runs owner code (its onClose) that may synchronously re-enter
    // this opener, and that newer selection must win.
    const viewerToken = {}
    const previousCloser = activeJobViewerClose
    activeJobViewerToken = viewerToken
    activeJobViewerClose = undefined
    previousCloser?.()
    if (activeJobViewerToken !== viewerToken) return
    const viewerCurrent = (): boolean => activeJobViewerToken === viewerToken
    options.onJobViewerStateChange?.(true)
    // The ONE captured state of this workspace instance: the opening Task row is
    // the first-frame identity fallback, and every Job fact after the first
    // snapshot comes from the SAME observed object.
    let state: JobInspectorState = {
      opening: {
        jobId,
        kind: row.jobKind,
        label: row.label,
        status: row.status,
        ...(row.detail === undefined ? {} : { detail: row.detail }),
      },
    }
    // The selected Job is the ONLY observed Job (P1-B1). The follow stream is
    // opened EXACTLY once and pushes each snapshot straight into the workspace —
    // no refresh timer, no `jobs.read()`, no second subscription. An open may
    // emit synchronously, so the latest state is cached locally and the UI is
    // pushed through a hook that is inert until the handle exists.
    let handle: JobInspectorHandle | undefined
    const publish = (): void => {
      if (viewerCurrent()) handle?.update(state)
    }
    let closeObserver: () => void = () => {}
    try {
      closeObserver = source.jobObservation.open(ownerSessionId, jobId, (next) => {
        state = { ...state, observed: next }
        publish()
      })
    } catch (error) {
      // A composition without the official job-controller row (the injected
      // production row guarantees it) degrades to the opening row plus the
      // VISIBLE reason — the documented safety valve — and never to a fabricated
      // "finished with no output".
      state = { ...state, observationError: safeErrorMessage(error) }
    }
    // ONE release owner for THIS open's subscription: Esc, the parent browser
    // retiring, a session reset and the final surface teardown all funnel
    // through the same closer, which releases exactly once.
    let observationReleased = false
    const releaseOnce = (): void => {
      if (observationReleased) return
      observationReleased = true      // before releasing the external subscription
      closeObserver()
    }
    // The Stop key and its hint share ONE live capability source: THIS viewer
    // instance still current, the captured subject still current, and the
    // latest OBSERVED status (the opening row before the first snapshot).
    const activeForStop = (): boolean =>
      viewerCurrent()
      && source.subjectMatches(viewerSubject)
      && isActiveJobStatus(state.observed?.status ?? row.status)
    const stopOnce = (): void => {
      // Re-check both fences at dispatch: a stale viewer/session
      // confirmation dispatches nothing.
      if (!activeForStop()) return
      runOwned('job stop', () => source.jobObservation.stop(ownerSessionId, jobId), {
        diag: taskDiag(),
        sessionId: () => ownerSessionId,
        onResult: (outcome) => {
          if (options.isCleanedUp() || !viewerCurrent() || !source.subjectMatches(viewerSubject)) return
          const notice = jobStopNotice(outcome, row.label)
          options.display().notify(notice.message, notice.level)
        },
        onError: (error) => {
          if (options.isCleanedUp() || !viewerCurrent() || !source.subjectMatches(viewerSubject)) return
          options.display().notify(`could not stop ${row.label}: ${safeErrorMessage(error)}`, 'error')
        },
      })
      // No optimistic local mutation: the official roster/observation streams
      // converge on their own.
    }
    try {
      handle = options.mounted().openJobInspector({
        initial: state,
        canStop: activeForStop,
        onStop: stopOnce,
        // The viewer was opened from the Task Center browser: closing the
        // workspace returns to that same browser, not to the editor.
        onClose: () => {
          // Read the currentness ONCE: a stale (replaced) viewer must neither
          // clear the live closer nor repaint with its own context.
          const wasCurrent = activeJobViewerToken === viewerToken
          // Invalidate THIS viewer's instance fence BEFORE releasing, so a Stop
          // settlement still in flight can never notify a replacement surface.
          if (wasCurrent) {
            activeJobViewerToken = undefined
            activeJobViewerClose = undefined
          }
          // Leaving the workspace always releases the observer (Esc, the parent
          // browser closing, a session transition, or surface teardown); the
          // owner repaint is an INDEPENDENT obligation.
          runSyncDisposalSteps('job viewer finalization', [
            releaseOnce,
            () => {
              if (wasCurrent && activeJobViewerToken === undefined) {
                if (!options.isCleanedUp()) refreshTasks()
                options.onJobViewerStateChange?.(false)
              }
            },
          ])
        },
      })
    } catch (error) {
      // The workspace mount/start failed: the lease never published, so release
      // THIS open's observation exactly once, retire the instance fence, and
      // rethrow the real failure — never a silent "no output" and never a leaked
      // background stream.
      let wasCurrent = false
      runSyncDisposalStepsWithPrimary('job viewer open failure', error, [
        releaseOnce,
        () => {
          if (!viewerCurrent()) return
          wasCurrent = true
          activeJobViewerToken = undefined
          activeJobViewerClose = undefined
        },
        () => {
          if (wasCurrent && activeJobViewerToken === undefined) options.onJobViewerStateChange?.(false)
        },
      ])
    }
    // First-frame guarantee: the observation may have emitted BEFORE the handle
    // existed; present the captured state once now that the workspace can.
    publish()
    // Only the STILL-current selection owns the global closer slot: if the mount
    // synchronously closed/replaced this workspace, the newer owner's slot must
    // survive and this stale handle is closed on its own.
    if (activeJobViewerToken === viewerToken) activeJobViewerClose = () => handle?.close()
    else handle?.close()
  }

  /**
   * Open one job from the task browser from its CURRENT row projection: an
   * ordinary Job opens the backend-neutral selected-Job viewer, whose facts
   * come from `jobObservation` (never `jobs.read()`); a subagent job whose
   * stable child session id is unknown shows the same Job detail with a /tasks
   * hint. The row projection is the row identity + opening-metadata authority
   * — never a fresh registry read. Returns the navigation disposition for the
   * selecting browser: the transcript path REPLACES the Task Center
   * (`'close'`); a Job detail is a child overlay of it (`'keep-open'`).
   */
  const openJobView = (
    jobId: string,
    openOptions?: { readonly forceFullscreen?: boolean },
  ): 'close' | 'keep-open' => {
    const source = taskCenter()
    const ownerSessionId = source.sessionId()
    if (ownerSessionId === undefined) return 'keep-open'
    const row = taskBrowserRows.find(
      (candidate): candidate is Extract<TaskBrowserRow, { readonly kind: 'job' }> =>
        candidate.kind === 'job' && candidate.jobId === jobId,
    )
    if (row === undefined) return 'keep-open'
    if (row.jobKind === 'subagent') {
      const childSessionId = source.subagentJobTranscriptId(row)
      if (childSessionId !== undefined) {
        // The registry's `subagent` kind IS the reliable contract
        // for a background ONE-SHOT delegation (the registry never
        // records continuable children): the transcript viewer opens
        // read-only. The parent is the job owner.
        openSubagentTarget({
          parentSessionId: ownerSessionId,
          childSessionId,
          label: row.label,
          mode: 'one-shot',
          activity: 'inactive',
          depth: 1,
        }, openOptions)
        // The transcript viewer is a session surface, not a Job child
        // overlay: it keeps its own Esc semantics (browser closed).
        return 'close'
      }
      // The rc.2 Job row carries no stable child id. Use the reliable status
      // fallback and let /tasks (which owns child identities through
      // the merged browser) perform transcript selection; never substitute
      // label/order/time matching.
    }
    const router = companionRouter()
    const willSplit = router.canSplitRight('job') && openOptions?.forceFullscreen !== true
    if (!willSplit) {
      openJobStatusViewer(jobId, row)
      return 'keep-open'
    }
    const viewerSubject = source.captureSubject()
    const theme = options.currentTheme?.()
    const payload: CompanionTargetPayload = {
      kind: 'job',
      sessionId: ownerSessionId,
      jobId,
      opening: {
        kind: row.jobKind,
        label: row.label,
        status: row.status,
      },
      ...(theme === 'dark' || theme === 'light' ? { theme } : {}),
    }
    const spec = {
      targetKey: `job:${ownerSessionId}:${jobId}`,
      panelId: 'job' as const,
      slotClass: 'readonly-inspector' as const,
      title: row.label,
      payload,
      openFullscreen: async (): Promise<void> => {
        if (options.isCleanedUp() || !source.subjectMatches(viewerSubject)) return
        try {
          openJobStatusViewer(jobId, row)
        } catch (error) {
          if (options.isCleanedUp() || !source.subjectMatches(viewerSubject)) return
          options.display().notify(`Job view unavailable: ${safeErrorMessage(error)}`, 'info')
        }
      },
    }
    runOwned('companion open job', () => router.open(spec, openOptions), {
      diag: taskDiag(),
      sessionId: () => ownerSessionId,
      isCancellation: error => isCancellation(error),
      onError: (error) => {
        if (options.isCleanedUp()) return
        options.display().notify(`could not open the job view: ${safeErrorMessage(error)}`, 'error')
      },
    })
    return 'close'
  }

  /**
   * The ONE companion-aware subagent opener shared by the Task Center, Task
   * Quick and Workflow member routes.
   */
  const openSubagentTarget = (
    target: {
      readonly parentSessionId: string
      readonly childSessionId: string
      readonly label?: string
      readonly mode: 'one-shot' | 'continuable'
      readonly activity: 'running' | 'inactive'
      readonly depth?: number
    },
    openOptions?: { readonly forceFullscreen?: boolean },
  ): void => {
    const source = taskCenter()
    const viewerSubject = source.captureSubject()
    const ownerSessionId = source.sessionId()
    const notifyError = (error: unknown): void => {
      if (options.isCleanedUp() || !source.subjectMatches(viewerSubject)) return
      options.display().notify(`could not open the subagent view: ${safeErrorMessage(error)}`, 'error')
    }
    const openFullscreen = async (): Promise<void> => {
      if (options.isCleanedUp() || !source.subjectMatches(viewerSubject)) return
      await source.enterView(
        target.childSessionId,
        target.label,
        target.mode,
        target.parentSessionId,
        target.activity,
        target.depth,
      )
    }
    const router = companionRouter()
    if (!router.canSplitRight('subagent') || openOptions?.forceFullscreen === true) {
      runOwned('subagent view from tasks', openFullscreen, {
        diag: taskDiag(),
        sessionId: () => ownerSessionId,
        onError: notifyError,
      })
      return
    }
    const theme = options.currentTheme?.()
    const payload: CompanionTargetPayload = {
      kind: 'subagent',
      parentSessionId: target.parentSessionId,
      childSessionId: target.childSessionId,
      mode: target.mode,
      ...(target.depth === undefined ? {} : { depth: target.depth }),
      ...(target.label === undefined ? {} : { label: target.label }),
      activity: target.activity,
      ...(theme === 'dark' || theme === 'light' ? { theme } : {}),
    }
    const spec = {
      targetKey: `subagent:${target.parentSessionId}:${target.childSessionId}`,
      panelId: 'subagent' as const,
      slotClass: target.depth === 1 && target.mode === 'continuable' ? 'interactive' as const : 'readonly-inspector' as const,
      title: target.label ?? target.childSessionId,
      payload,
      openFullscreen,
    }
    runOwned('companion open subagent', () => router.open(spec, openOptions), {
      diag: taskDiag(),
      sessionId: () => ownerSessionId,
      isCancellation,
      onError: notifyError,
    })
  }

  /**
   * The ONE typed selection router (Phase 3B/B4-B): resolve a stable row
   * value against an explicit authority row list and run the existing
   * open/reopen path. Full browser and on-demand Quick share this — never a
   * second open path, never a Stop, never a registry re-read. The inputs
   * are exactly the plan's: the CURRENT authority rows, the selected value,
   * and the captured session/subject implicitly bound by the existing
   * openers (their own fences decide currentness at dispatch).
   */
  const resolveTaskSelection = (
    value: string,
    authorityRows: readonly TaskBrowserRow[],
    openOptions?: { readonly forceFullscreen?: boolean },
  ): 'close' | 'keep-open' => {
    if (options.isCleanedUp()) return 'close'
    const source = taskCenter()
    // A Question attention row is NOT a Job: it never enters the Job
    // stop/detail paths. Enter reopens the SAME controller entry, and a row
    // that went stale between rendering and selection (another client
    // queued/settled the call) fails closed and keeps the caller usable.
    const questionIdentity = questionIdentityOf(value)
    if (questionIdentity !== undefined) {
      const reopened = options.attention.reopen(questionIdentity.sessionId, questionIdentity.callId)
      return reopened ? 'close' : 'keep-open'
    }
    const row = authorityRows.find(candidate => candidate.value === value)
    if (row === undefined) return source.rowSelectionDisposition(undefined, 'keep-open')
    if (row.kind === 'external') {
      // No local child Session exists for an external execution: the row is a
      // fact, never a viewer target (S2-B1 §4A.1).
      options.display().notify('external subagent: no local session to open', 'info')
      return 'keep-open'
    }
    if (row.kind === 'subagent') {
      // The viewer target carries the row's OWN parent (plan §6.10:
      // childId + parentId + depth + mode + activity — never just
      // childId + mode). A nested row's durable parent is the exact
      // direct parent recorded by DSH; only a direct child falls back
      // to the browser root (the live main session).
      const parentSessionId = row.parentId !== '' ? row.parentId : source.sessionId()
      if (parentSessionId === undefined) return 'close'
      // The row carries the catalog MODE + projected activity + DEPTH:
      // the viewer target is pinned to them (continuable → interactive
      // editor only at depth 1, one-shot → read-only, depth > 1 →
      // nested read-only), and the follow-up write path to the exact
      // parent.
      openSubagentTarget({
        parentSessionId,
        childSessionId: row.childId,
        label: row.label,
        mode: row.mode,
        activity: row.activity,
        depth: row.depth,
      }, openOptions)
      // The subagent transcript is a session/viewer surface, not a
      // child overlay of the browser: it REPLACES the Task Center and
      // keeps its own Esc semantics.
      return source.rowSelectionDisposition(row, 'keep-open')
    }
    // A Job View is the selected row's DETAIL: it opens as a child
    // overlay (hiding this browser, not destroying it) and returns to
    // the exact browser state on Esc. A job that has already vanished
    // simply opens nothing — the parent stays usable either way.
    if (row.kind !== 'job') return 'keep-open'
    return source.rowSelectionDisposition(row, openJobView(row.jobId, openOptions))
  }

  /**
   * The on-demand Task Quick's typed selection route (B4-B). The value is a
   * `TaskPanelItem.value` the accessory showed; it is verified against the
   * CURRENT Quick projection (`quickTaskProjection` over the runtime's
   * GLOBAL authority rows + the detached attention rows) before any open —
   * never the modal-scoped rows, a label, or the footer badge. The open
   * itself runs the ONE `resolveTaskSelection` router. `false` = no surface
   * opened (stale/unreachable row, fence, cleanup); the app never re-opens
   * the hidden Quick on a refusal; `true` = the routed surface opened
   * (the only refusal is a stale Question row).
   */
  const openQuickTaskItem = (value: string): boolean => {
    if (options.isCleanedUp()) return false
    // A1: a renderer without a Task Center presents no Quick window, so this
    // typed Quick route must refuse before it can open ANY hidden surface or
    // report a fabricated receipt. The capability check is the display
    // seam's ONE `supportsTaskCenter` truth.
    if (!options.display().supportsTaskCenter) return false
    const source = taskCenter()
    const sessionId = source.sessionId()
    if (sessionId === undefined) return false
    // The CURRENT Quick projection is the only admission list.
    const projection = quickTaskProjection(taskBrowserGlobalRows, options.attention.rows())
    if (!projection.some(item => item.value === value)) return false
    // The captured subject fence: a selection dispatched after the session
    // switched must not open the OLD session's detail.
    const subject = source.captureSubject()
    if (!source.subjectMatches(subject)) return false
    // The only REFUSAL the router can produce is a stale Question row
    // (`attention.reopen` false — plan §9.2: false, nothing opens, the
    // caller stays usable). A Job / subagent row that survives the
    // projection and the subject fence always opens its routed surface
    // (the Job detail overlay or the subagent transcript), even though its
    // browser disposition is `'keep-open'` — that disposition describes the
    // CALLER's survival, not whether a surface opened.
    const questionIdentity = questionIdentityOf(value)
    if (questionIdentity !== undefined) {
      return options.attention.reopen(questionIdentity.sessionId, questionIdentity.callId)
    }
    resolveTaskSelection(value, taskBrowserGlobalRows)
    return true
  }

  /**
   * Open the Task Browser. `full` is the `/tasks` surface and every scoped
   * view; the `quick` modal is retired (B4-B — the on-demand Task Quick
   * accessory replaced it) and with it the Quick→Full restore input.
   */
  const openTasksBrowser = (
    viewMode: 'full',
    scope?: TaskBrowserDatasetScope,
    header?: string,
  ): void => {
    // A1: the Task Center reachability truth is the display seam's ONE
    // `supportsTaskCenter` flag. A renderer that presents no Task Center (the
    // read-only TSP mount) declines at the REAL entry, before any catalog
    // scope/attention/browser-token state is touched, and says so once —
    // never a silent no-op and never a PiTui-only call on a missing app.
    if (!options.display().supportsTaskCenter) {
      options.display().notify('Work Hub is not available in this renderer yet.', 'info')
      return
    }
    const source = taskCenter()
    const browserSessionId = source.sessionId()
    if (options.isCleanedUp() || browserSessionId === undefined) return
    // PR2 plan §10.5/§10.8: an EXPLICIT scope (a Workflow phase/run
    // dataset) becomes the browser's dataset scope; a fresh ordinary open
    // after a close always starts from `all` (the close paths reset it).
    // The scope applies at EVERY runtime commit.
    if (scope !== undefined) taskBrowserScope = scope
    taskRuntime?.setScope(taskBrowserScope)
    // The destructive-intent fence is captured at OPEN time: a Stop
    // confirmed later belongs to THIS surface's session. Comparing the
    // generation/session AT dispatch against values captured AT dispatch
    // (as in an earlier revision) could never fail — the intent must be
    // bound to the browser that hosted the confirmation (PR review P1).
    const browserSubject = source.captureSubject()
    const browserToken = {}
    const browserEpoch = (taskBrowserEpoch += 1)
    activeTaskBrowserToken = browserToken
    let jobSnapshots: readonly TaskBrowserJobInput[] = []
    const jobs = source.jobs
    if (jobs !== undefined) {
      try {
        // Job ownership is the Session id (DSH 0.1.7 JobRegistry): the
        // live session id is only the id source here.
        jobSnapshots = jobs.list(browserSessionId)
      } catch {
        // The registry read is best-effort; the jobs half stays empty.
      }
    }
    // The trigger only fires while something is ACTIVE (jobs or live
    // children), so an empty jobs half is NOT an empty browser: the
    // children half enriches below. Never early-return on row count —
    // a children-only session would never open the browser. The row
    // identity source is the SURFACE-level `taskBrowserRows` (kept fresh
    // by every coordinator commit), so the select/action paths below
    // never contradict a runtime refresh that already repainted.
    //
    // FIRST FRAME: seed from the coordinator's CURRENT state instead of
    // flashing a jobs-only list — refreshRuntime() is synchronous, never
    // touches persistence, reuses the cached catalog and re-reads the
    // current jobs + registry statuses (activeTaskBrowser is not set
    // yet, so it only seeds taskBrowserRows + the badge). The badge and
    // the panel therefore agree from the first frame, and a FAILED fresh
    // listing below cannot leave a panel that contradicts the badge.
    // Without the runtime (no subagents service) the jobs-only fallback
    // applies.
    const runtime = taskRuntime
    if (runtime !== undefined) {
      runtime.refreshRuntime()
      taskBrowserRows = [...runtime.rows()]
    } else {
      taskBrowserRows = buildTaskRows(jobSnapshots, [])
    }
    const selectRow = (
      value: string,
      openOptions?: { readonly forceFullscreen?: boolean },
    ): 'close' | 'keep-open' => {
      if (options.isCleanedUp()) return 'close'
      // The ONE typed selection router (B4-B): the same resolver the
      // on-demand Quick uses, over the CURRENT browser rows.
      return resolveTaskSelection(value, taskBrowserRows, openOptions)
    }
    const stopRow = (value: string): void => {
      if (options.isCleanedUp()) return
      const row = taskBrowserRows.find(candidate => candidate.value === value)
      if (row === undefined) return
      const actionBrowserToken = activeTaskBrowserToken
      if (actionBrowserToken !== browserToken) return
      // The SURFACE fence: the user's destructive intent is bound to the
      // session that owned this browser when it opened. A session that
      // switched after the browser opened (or while a confirmation was
      // pending) must never be stopped by the stale confirmation — the
      // captured browser values, not the dispatch-time values, are the
      // comparison side that can actually fail.
      if (!source.subjectMatches(browserSubject)) return
      if (row.kind === 'subagent') {
        if (!isSubagentRowInterruptible(row)) return
        // Re-read the live driver at confirmation time; the panel row is
        // only a snapshot and may have become idle since it was rendered.
        if (source.taskRead?.activityOf(row.childId) !== 'running') return
        // The interrupt authority names the child's DURABLE DIRECT parent;
        // deep descendants must not be addressed through the main root.
        const interruptParent = subagentInterruptParent(row, browserSessionId)
        // The scope-bound control admission (A3-4): the Task-Center subagent
        // interrupt is a control operation, not a submission write, so its
        // business ownership stays in the runner — the injected op enters
        // SessionRuntime.withControl there. The surface only calls the op.
        runOwned('subagent interrupt', function () {
          return source.interruptSubagent(interruptParent, row.childId)
        }, {
          diag: taskDiag(),
          sessionId: () => browserSessionId,
          onResult: (outcome) => {
            if (options.isCleanedUp() || activeTaskBrowserToken !== actionBrowserToken || !source.subjectMatches(browserSubject)) return
            if (outcome.kind === 'committed') {
              options.display().notify(`stopping ${row.label}`, 'info')
              return
            }
            if (outcome.kind === 'indeterminate') {
              // A dispatched interrupt whose settlement is unknown must not
              // be reported as "not stopped"; the authoritative task/read
              // state decides and no automatic replay happens.
              options.display().notify(`could not confirm stopping ${row.label} — the session state will decide`, 'error')
              return
            }
            const reason = outcome.reason.kind === 'error'
              ? outcome.reason.message
              : outcome.reason.message ?? (outcome.reason.kind === 'unauthorized'
                ? 'subagent interrupt unauthorized'
                : 'subagent service unavailable')
            options.display().notify(`could not stop ${row.label}: ${reason}`, 'error')
          },
          onError: (error) => {
            if (options.isCleanedUp() || activeTaskBrowserToken !== actionBrowserToken || !source.subjectMatches(browserSubject)) return
            options.display().notify(`could not stop ${row.label}: ${safeErrorMessage(error)}`, 'error')
          },
        })
        return
      }
      // Job Stop uses the SAME semantic operation as the viewer on BOTH
      // backends: the browser/subject fence above already bound the intent,
      // the CURRENT projection row must still be active, then the ONE
      // `jobObservation.stop` is dispatched. No optimistic local mutation —
      // the authoritative roster/observation streams converge the row.
      if (row.kind !== 'job' || !isActiveJobStatus(row.status)) return
      runOwned('job stop from tasks', () => taskCenter().jobObservation.stop(browserSessionId, row.jobId), {
        diag: taskDiag(),
        sessionId: () => browserSessionId,
        onResult: (outcome) => {
          if (options.isCleanedUp() || activeTaskBrowserToken !== actionBrowserToken || !source.subjectMatches(browserSubject)) return
          const notice = jobStopNotice(outcome, row.label)
          options.display().notify(notice.message, notice.level)
        },
        onError: (error) => {
          if (options.isCleanedUp() || activeTaskBrowserToken !== actionBrowserToken || !source.subjectMatches(browserSubject)) return
          options.display().notify(`could not stop ${row.label}: ${safeErrorMessage(error)}`, 'error')
        },
      })
    }
    // Read Question authority BEFORE composing the first frame: the attention
    // rows Task Center shows must reflect the current projection, never only
    // whatever the last routed event happened to reconcile (addendum §9.3).
    options.attention.reconcile()
    // Re-publish the parked count with the same fresh authority: the footer
    // affordance must never lag a Question that is already known to be pending.
    options.attention.publish()
    const initialPreferred = taskBrowserRows.find(row => row.kind === 'subagent' && row.activity === 'running')?.value
      ?? taskBrowserRows.find(row => row.kind === 'job' && isActiveJobStatus(row.status))?.value
    // FR2: an ordinary (non scoped) browser reads the Team board SYNCHRONOUSLY
    // for the captured Root Session — never for a Workflow scope, whose browser
    // stays Work-only by contract. A confirmed child / no board yields Work-only.
    const teamPresentation = scope === undefined ? buildTeamPresentation(browserSessionId) : undefined
    const handle = options.presentation().openBrowser(
      taskPanelItemsWithAttention(taskBrowserRows),
      // Selection disposition decides whether the browser survives: a Job
      // detail keeps it MOUNTED underneath (the overlay stack hides and
      // restores the exact instance/state on Esc); a terminal navigation
      // (subagent transcript, row left the dataset) drops the
      // active-handle reference so a later runtime refresh cannot repaint
      // a closed browser, and resets the dataset scope (PR2 plan §10.8 —
      // the next ordinary Task Center must see the global dataset).
      (value, selectOptions) => {
        if (options.isCleanedUp()) return 'close'
        const disposition = selectRow(value, selectOptions)
        if (disposition === 'keep-open') return 'keep-open'
        // A terminal navigation retires THIS browser's slot only while it is
        // still the current one: a reentrant open from the selection callback
        // already owns the slot and must not be zeroed (nor have its scope
        // reset under it).
        if (activeTaskBrowserToken === browserToken) {
          activeTaskBrowser = undefined
          activeTaskBrowserToken = undefined
          activeTaskBrowserMode = undefined
          resetTaskBrowserScope()
          releaseTeamSubscription()
        }
        return 'close'
      },
      () => {
        if (options.isCleanedUp()) return
        // The close tail belongs to the browser GENERATION that opened it:
        // a browser a synchronous callback opened while this one was closing
        // (the physical hide restores plugin focus) already owns the slot and
        // must not be overwritten by a stale browser. The retired browser's own
        // token cannot express this — `onRetired` just cleared it.
        if (taskBrowserEpoch !== browserEpoch) return
        if (activeTaskBrowserToken === browserToken) {
          activeTaskBrowser = undefined
          activeTaskBrowserToken = undefined
          activeTaskBrowserMode = undefined
          resetTaskBrowserScope()
          releaseTeamSubscription()
        }
        // B4-B: the Quick→Full promotion restore tail is retired with the
        // modal Quick — a Full browser closes to the editor (the on-demand
        // Quick no longer exists as a modal to return into).
      },
      {
        header: header ?? 'Tasks',
        canSplitRow: value => {
          const row = taskBrowserRows.find(candidate => candidate.value === value)
          const panelId = row === undefined ? undefined : taskRowCompanionPanelId(row)
          return panelId !== undefined && companionRouter().canSplitRight(panelId)
        },
        enableSearch: true,
        mode: viewMode,
        openedFrom: 'command',
        scope: 'all',
        expandedIds: [],
        collapsedIds: [],
        preferredValue: initialPreferred,
        maxVisible: 18,
        loading: runtime !== undefined && taskBrowserRows.length === 0,
        groupLabels: true,
        singleTabWork: scope !== undefined,
        ...(teamPresentation === undefined ? {} : { team: teamPresentation }),
        // The physical pointer final admission for the Work type filter (and the
        // Team page when present): injected for EVERY browser, including
        // Work-only (Child / Workflow-scoped), because the `f` filter list is a
        // Work-page pointer surface regardless of Team eligibility.
        interactionCurrent: () => !options.isCleanedUp()
          && activeTaskBrowserToken === browserToken
          && source.subjectMatches(browserSubject),
        onRefresh: () => {
          if (options.isCleanedUp()) return
          if (runtime === undefined) {
            refreshTasks()
            return
          }
          // R routes through the coalesced catalog gate: an invalidation while
          // a traversal is in flight marks the gate dirty, and the current read
          // settles into ONE trailing refresh that reads the latest membership
          // — instead of racing a second full descendant traversal. Refresh
          // state stays SINGLE-OWNER: only the coordinator's
          // commitRefreshState (fenced by session key + request epoch) may set
          // loading/ready/stale on the presentation. The surface must never
          // touch setRefreshState directly — an unfenced onError could mark a
          // NEW session's browser as failed when the OLD session's listing
          // rejects (PR review P1).
          refreshAgents()
        },
        onStop: stopRow,
        onViewportExpose: ids => { if (!options.isCleanedUp()) runtime?.acknowledge(ids) },
        onRetired: reason => {
          // A retire of a browser that is no longer the current one is a
          // strict no-op: it must never touch the newer browser, its Job child
          // or its dataset scope.
          if (activeTaskBrowserToken !== browserToken) return
          // Retire this browser's identity BEFORE closing the Job child: the
          // child's own finalizer (and any user callback it runs) may open a
          // newer Task Browser synchronously, and that newer owner must win.
          activeTaskBrowser = undefined
          activeTaskBrowserToken = undefined
          activeTaskBrowserMode = undefined
          // The child's OWN finalizer clears its token/closer; this browser
          // only asks it to close. (B4-B removed the `promote` scope-
          // preservation branch with the modal Quick.)
          const childCloser = activeJobViewerClose
          runSyncDisposalSteps('task browser retire', [
            () => releaseTeamSubscription(),
            () => resetTaskBrowserScope(),
            () => childCloser?.(),
          ])
        },
      },
    )
    // A synchronously retired/replaced browser must not be re-installed as the
    // active handle: close the stale handle on its own (idempotent) instead.
    if (activeTaskBrowserToken === browserToken) {
      activeTaskBrowser = handle
      activeTaskBrowserMode = viewMode
    } else {
      handle.close()
    }
    // FR2: ONE Team board subscription per browser lifetime, registered ONLY
    // when the browser really presents the Team page. Its callback re-checks
    // the same fences as every other late result before repainting.
    if (teamPresentation !== undefined && activeTaskBrowserToken === browserToken) {
      releaseTeamSubscription()
      const board = source.teamBoard
      if (board !== undefined) {
        activeTeamSubscription = board.subscribe(browserSessionId, () => {
          if (options.isCleanedUp()) return
          if (activeTaskBrowserToken !== browserToken) return
          if (!source.subjectMatches(browserSubject)) return
          const next = buildTeamPresentation(browserSessionId)
          activeTaskBrowser?.setTeamPage?.(next) // undefined REVOKES to Work-only
        })
      }
    }
    // Acknowledging failures is CONTINUOUS, not one-shot-at-open: the
    // panel reports each attention row the first time it enters the
    // open viewport (first frame AND every later scroll/page/jump), and
    // the runtime acknowledges exactly those ids (PR review P1/P2). Only
    // rows the user can actually see lose their footer attention;
    // Quick's Active scope leaves terminal failures pending while live
    // work is present, so its badge stays useful.
    // The open routes through the SAME coalesced catalog gate as every other
    // invalidation (membership may have drifted since the last listing): a
    // traversal already in flight is never duplicated — opening only marks the
    // gate dirty and the current read settles into ONE trailing refresh. The
    // coordinator fences that read against a session switch and commits through
    // the ACTIVE handle, so a browser closed while it is in flight is never
    // repainted; the first frame above already painted cached membership +
    // fresh runtime status. Refresh state is single-owner: the coordinator's
    // fenced commitRefreshState is the ONLY path that sets loading/ready/stale
    // (an unfenced error path could mark a new session's browser failed when an
    // old session's listing rejects — PR review P1).
    refreshAgents()
  }

  /** The Workflow card action sink (PR2 plan §9/§10/§14.5): the TUI emits
   *  semantic intents; THIS handler resolves them against the real Task Center
   *  / Subagent catalog and opens the existing surfaces — never a
   *  Workflow-specific viewer or browser. */
  const handleWorkflowAction = (action: WorkflowAction): void => {
    const source = taskCenter()
    const sessionId = source.sessionId()
    if (sessionId === undefined) return
    switch (action.kind) {
      case 'open-member': {
        // Direct member navigation (plan §9.2): the SINGLE authority
        // resolver checks the catalog facts (row exists, subagent,
        // direct child of the current session, driver running) — the
        // model-side `member.status === running` was already verified by
        // the app at click time. A missing catalog row (agent-start
        // before the listing) or any failed condition is a no-op — the
        // row simply does not open (plan §9.5).
        const row = taskBrowserRows.find(candidate =>
          candidate.kind === 'subagent' && candidate.childId === action.childId)
        const target = workflowMemberViewerTarget(
          { status: 'running', childId: action.childId },
          row,
          sessionId,
        )
        if (target === undefined) return
        openSubagentTarget({
          parentSessionId: target.parentSessionId,
          childSessionId: target.childSessionId,
          label: target.label,
          mode: target.mode,
          activity: target.activity,
          depth: target.depth,
        })
        return
      }
      case 'open-phase-agents':
      case 'open-run-agents': {
        // Scoped Task Viewer (plan §10): the EXACT workflow child-id set
        // becomes the browser's dataset scope; the existing Task Center
        // provides search/filter/browse and the existing cold-view
        // semantics for terminal children (plan §10.7).
        // A1: no browse capability = no scoped browser and no fake receipt.
        // This refuses BEFORE the scope/header work, symmetrically with
        // `openTasksBrowser`'s own gate.
        if (!options.display().supportsTaskCenter) return
        if (taskRuntime === undefined) return
        const count = action.childIds.length
        const header = action.kind === 'open-phase-agents'
          ? `Workflow · ${action.name} · ${action.phaseLabel} · ${count} agent${count === 1 ? '' : 's'}`
          : `Workflow · ${action.name} · ${count} agent${count === 1 ? '' : 's'}`
        openTasksBrowser('full', { kind: 'subagents', childIds: action.childIds }, header)
        return
      }
    }
  }

  return {
    attachTasks(source, deps) {
      taskSource = source
      taskDeps = deps
      // The last SUCCESSFUL jobs read, FENCED to the session identity: a
      // transient registry failure must keep the retained Job rows, but a
      // switched-in session must never inherit the old session's rows.
      let retainedJobsSnapshot: { key: string; rows: readonly TaskBrowserJobInput[] } | undefined
      // The jobs half: the dock roster feed + the scope-owned event
      // subscription. Absent service = no jobs surface (the original two
      // conditional blocks are preserved).
      const jobs = source.jobs
      if (jobs !== undefined) {
        refreshTasks = (): void => {
          if (options.isCleanedUp()) return
          let snapshots: readonly TaskBrowserJobInput[]
          try {
            // Keep terminal records in the catalog — the registry IS the
            // membership authority, and TRACKED is its current roster.
            // Job ownership is the Session id; without a live agent the
            // registry read is the unowned-only view (caller omitted).
            snapshots = jobs.list(source.sessionId())
          } catch {
            // Best-effort: a failed registry read is NOT an authoritative
            // empty catalog. Keeping the previous snapshot matters most for
            // a Job detail's retained parent browser — the close-time
            // refresh must not blank the rows/selection it restores.
            return
          }
          const tasks = snapshots.map(job => ({
            id: job.id,
            label: job.label,
            status: job.status,
            kind: job.kind,
            startedAt: job.startedAt,
            finishedAt: job.finishedAt,
          }))
          if (options.display().supportsTaskCenter) options.presentation().setTasks(tasks)
          // A jobs-only session has no catalog coordinator, so this is the
          // ONLY refresh channel for the OPEN browser AND for the passive
          // accessory. The rows are kept in step with the registry even while
          // no browser is open — otherwise a Job detail's hidden parent returns
          // with a stale status (the subagents path commits through
          // TaskBrowserRuntime) and the below-editor window goes stale.
          if (taskRuntime === undefined) {
            // TSP-7 PR-B: a jobs-only session has no catalog coordinator, so the
            // roster read is the ONLY Jobs authority — project it from THIS
            // successful read (the same `isActiveJobStatus` semantic the browser
            // rows use) and never from a failed read (a failure keeps the
            // retained last-good value instead of publishing zero).
            //
            // The failed-ATTENTION half is deliberately NOT filled here: `!N`
            // means "unacknowledged", and the jobs-only path has no owner with
            // an ack lifetime equivalent to `TaskBrowserRuntime`'s. Publishing
            // `failedTaskCount = failed rows` would paint an unacknowledged
            // count nobody can clear, so only the proven running/total facts go
            // out (§8.5).
            options.publishActivity({
              taskCount: snapshots.filter(job => isActiveJobStatus(job.status)).length,
              taskTotalCount: snapshots.length,
              childAgentCount: 0,
              childAgentTotalCount: 0,
            })
            // No coordinator means no dataset scope either: the jobs-only
            // projection IS the global one.
            taskBrowserRows = buildTaskRows(snapshots, [])
            taskBrowserGlobalRows = taskBrowserRows
            publishQuickProjection()
            if (activeTaskBrowser !== undefined && activeTaskBrowserMode !== undefined) {
              activeTaskBrowser.setItems(taskPanelItemsWithAttention(taskBrowserRows))
            }
          }
        }
        // Events route by SEMANTICS, mirroring the TaskBrowserRuntime's own
        // catalog/runtime split:
        // - `output` is a ring APPEND and changes no roster/status fact;
        // - `progress` / `stopping` change only JobView runtime facts (the
        //   runtime-only refresh re-projects from the cached catalog);
        // - everything else may move membership: the full catalog refresh.
        jobsEventsDispose = jobs.subscribe((event) => {
          switch (event.type) {
            case 'output':
              return
            case 'progress':
            case 'stopping':
              refreshTasks()
              refreshAgentRuntimeOnly()
              return
            default:
              refreshTasks()
              refreshAgents()
          }
        })
        refreshTasks()
      }
      // The subagent half: the TaskBrowserRuntime coordinator owns the
      // catalog-vs-runtime split (see task-browser-runtime.ts). Its Task
      // dataset arrives through the SELECTED semantic read source, so the
      // Remote branch never reaches the process-local Host services.
      const taskRead = source.taskRead
      if (taskRead !== undefined) {
        taskRuntime = new TaskBrowserRuntime({
          currentKey: taskRead.currentKey,
          readTask: taskRead.readTask,
          // The merged rows re-read the CURRENT jobs snapshot at every commit,
          // so a job settlement repaints an open browser too.
          readJobs: () => {
            const key = taskRead.currentKey()
            const sessionId = taskRead.currentSessionId()
            if (jobs === undefined || key === undefined || sessionId === undefined) return []
            try {
              const rows = jobs.list(sessionId)
              retainedJobsSnapshot = { key, rows }
              return rows
            } catch {
              // The registry read is best-effort: a failed read is NOT an
              // authoritative empty catalog. Returning the last successful
              // snapshot preserves the retained Job rows — but ONLY for the same
              // session identity, so a switched-in session never inherits the
              // old session's rows.
              return retainedJobsSnapshot?.key === key ? retainedJobsSnapshot.rows : []
            }
          },
          activityOf: taskRead.activityOf,
          commitRows,
          commitBadge,
          commitSummary,
          commitRefreshState,
        })
        // Seed the summary synchronously from jobs before the durable
        // catalog listing lands; this prevents a terminal/jobs-only first
        // frame from claiming every record is still running.
        taskRuntime.refreshRuntime()
        // The single production CATALOG invalidation entry: every trigger
        // (attach seed, subagent lifecycle, tool fallback, Job membership,
        // browser open, Full Task Center R) funnels here. An in-flight
        // traversal absorbs any number of invalidations as `dirty`; its settle
        // then starts exactly one trailing read.
        refreshAgents = (): void => {
          if (options.isCleanedUp()) return
          if (source.sessionId() === undefined) {
            if (options.display().supportsTaskCenter) options.presentation().setAgents([])
            return
          }
          taskCatalogRefreshPendingInvalidations += 1
          if (taskCatalogRefreshInFlight) {
            taskCatalogRefreshDirty = true
            return
          }
          startTaskCatalogRefresh(false)
        }
        refreshAgentRuntimeOnly = (): void => {
          if (options.isCleanedUp()) return
          if (source.sessionId() === undefined) {
            if (options.display().supportsTaskCenter) options.presentation().setAgents([])
            return
          }
          taskRuntime!.refreshRuntime()
        }
        refreshAgents()
      }
    },
    refreshTasks() {
      refreshTasks()
    },
    republishQuickProjection() {
      publishQuickProjection()
    },
    diag() {
      return taskDiag()
    },
    isCleanedUp() {
      return taskDeps?.isCleanedUp() === true
    },
    refreshAgents() {
      refreshAgents()
    },
    refreshAgentRuntimeOnly() {
      refreshAgentRuntimeOnly()
    },
    hasTask(childId) {
      return taskRuntime?.has(childId) === true
    },
    globalRows() {
      return taskBrowserGlobalRows
    },
    resetTasks() {
      // TSP-7 PR-B: the old session's summary leaves the Status projection with
      // the rest of the Task Center state — the new session must never inherit
      // its counts (a failed/absent listing is UNKNOWN, never the old value and
      // never a fabricated zero).
      options.publishActivity({
        taskCount: 0,
        taskTotalCount: 0,
        childAgentCount: 0,
        childAgentTotalCount: 0,
        failedTaskCount: 0,
      })
      // A session switch drops the old session's Question attention with the
      // rest of the Task Center state: its parked count must not arm the new
      // session's footer trigger.
      if (options.display().supportsTaskCenter) options.presentation().setQuestionAttention(0)
      // Invalidate the coalescing gate BEFORE any close/dispose that can
      // synchronously run a callback: the old session's slow traversal must
      // neither hold the new session's refresh back (`inFlight`) nor clear the
      // new generation's gate when it settles (the generation fence). The
      // runtime's own session/epoch fence remains the second protection for the
      // catalog commit.
      taskCatalogRefreshGeneration += 1
      taskCatalogRefreshInFlight = false
      taskCatalogRefreshDirty = false
      taskCatalogRefreshPendingInvalidations = 0
      // A new session owns the surface: close the Job child overlay FIRST
      // (so closing the hidden parent cannot leave the child alive), then
      // the browser, then reset the coordinator + the synchronous
      // badge/summary/row mirrors (the new session's first listing is async
      // and the old session's state must not hang on screen). The identity
      // slots are retired BEFORE any closer runs, so a stale onClose cannot
      // touch the new session; the independent obligations are all attempted
      // even when one of them throws.
      const viewerCloser = activeJobViewerClose
      const browserHandle = activeTaskBrowser
      activeJobViewerClose = undefined
      activeJobViewerToken = undefined
      activeTaskBrowser = undefined
      activeTaskBrowserToken = undefined
      activeTaskBrowserMode = undefined
      // The old session's Team board subscription is retired with the browser
      // BEFORE any closer runs (a reentrant callback must not repaint it).
      releaseTeamSubscription()
      // Retire the browser GENERATION as part of the same precommit, BEFORE any
      // closer runs: a pending navigation tail that closed over the retired
      // browser (a reset triggered synchronously from a plugin focus callback
      // while that browser was closing) must not open a stale Quick afterwards.
      // The browser's own token cannot express this — it is already cleared.
      taskBrowserEpoch += 1
      // EVERY session-scoped obligation is an independent step, so one
      // throwing closer can neither strand the other closers nor leave the old
      // session's scope/chrome on screen. The step ORDER is the baseline
      // non-throwing order (closers, coordinator, dataset scope, mirrors, rows)
      // — the batch only makes each step non-truncating.
      runSyncDisposalSteps('task runtime reset', [
        () => viewerCloser?.(),
        () => browserHandle?.close(),
        () => taskRuntime?.reset(),
        () => { taskBrowserScope = { kind: 'all' } },
        () => {
          if (options.display().supportsTaskCenter) {
            options.presentation().setTaskSummary({ runningAgents: 0, totalAgents: 0, runningJobs: 0, totalJobs: 0, failedAttention: 0, failedTotal: 0 })
          }
        },
        () => { if (options.display().supportsTaskCenter) options.presentation().setTasks([]) },
        () => { if (options.display().supportsTaskCenter) options.presentation().setAgents([]) },
        () => { taskBrowserRows = [] },
        () => { taskBrowserGlobalRows = [] },
        // The passive below-editor window is session-scoped state like the
        // badge/summary mirrors: the new session must never paint the old
        // session's tasks. No acknowledgement is ever issued here.
        () => { if (options.display().supportsTaskCenter) options.presentation().setQuickTaskItems([]) },
      ])
    },
    openTasksBrowser(viewMode, scope, header) {
      openTasksBrowser(viewMode, scope, header)
    },
    openQuickTaskItem(value) {
      return openQuickTaskItem(value)
    },
    openJobView(jobId, openOptions) {
      return openJobView(jobId, openOptions)
    },
    handleWorkflowAction(action) {
      handleWorkflowAction(action)
    },
    scopedBrowserAvailable() {
      return options.display().supportsTaskCenter
        && taskRuntime !== undefined
        && taskSource?.sessionId() !== undefined
    },
    refreshAttentionRows() {
      // The Question-attention subscription is a PRESENTATION-only refresh: it
      // never re-lists the Subagent catalog or touches the Job registry.
      if (options.isCleanedUp()) return
      // The passive accessory reads the SAME detached attention authority as
      // the modal rows, so a parked Question appears in (and leaves) the
      // below-editor window with the modal projection — an unopened browser is
      // not a reason to miss human attention.
      publishQuickProjection()
      if (activeTaskBrowserMode === undefined) return
      activeTaskBrowser?.setItems(taskPanelItemsWithAttention(taskBrowserRows))
    },
    disposeJobEvents() {
      jobsEventsDispose?.()
      jobsEventsDispose = undefined
    },
    disposeJobObservation() {
      // The runner's explicit release position for the selected-Job follow
      // stream. The viewer's own physical finalization also releases it, so
      // this is idempotent (`releaseOnce`); the identity is retired BEFORE the
      // closer runs, so a re-entrant finalization cannot repaint the dead
      // surface.
      const closer = activeJobViewerClose
      activeJobViewerClose = undefined
      activeJobViewerToken = undefined
      closer?.()
    },
    disposeTaskBrowser() {
      // TuiApp.dispose() physically disposes overlays without invoking their
      // cancel callback (a browser's owner notification is `onRetired`, which
      // the frame's physical disposal already delivered). Drop the browser
      // handle, invalidate the token and retire the browser generation
      // (symmetrically with `resetTasks`) so an action already waiting on
      // Direct/Host work — including a pending navigation tail — cannot notify,
      // open or repaint the dead surface after teardown. In production this
      // runs under the runner's cleanup latch, so `openTasksBrowser` is already
      // refused; the generation advance is the same retirement primitive, not a
      // separately reachable path.
      activeTaskBrowser = undefined
      activeTaskBrowserToken = undefined
      activeTaskBrowserMode = undefined
      releaseTeamSubscription()
      taskBrowserEpoch += 1
    },
  }
}
