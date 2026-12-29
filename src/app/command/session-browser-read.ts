/** Read-owner orchestration for the internal, read-only Session Browser. */
import { scheduler } from 'node:timers/promises'
import type { SessionSearchArchived } from '@deepseek-ai/dsh-api-session-controller/client'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import { cancellationError, runOwned } from '../../runtime/process/tasks.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import type {
  SessionContentSearchFrame,
  SessionContentSearchItem,
  SessionContentSearchPage,
  SessionContentSearchRequestOptions,
  SessionProjectionSummary,
  SessionReader,
  SessionReaderListSnapshot,
  SessionReaderObservableList,
} from '../../runtime/session-reader-port.ts'
import { filterSessionRows, sanitizeSessionSearchInput } from '../../domain/session/browser.ts'
import {
  classifySessionBrowserRow,
  type SessionBrowserAnswerEligibility,
  type SessionBrowserArchiveFact,
  type SessionBrowserArchiveFilter,
  type SessionBrowserGroupMode,
  type SessionBrowserListState,
  type SessionBrowserPanelHandle,
  type SessionBrowserReadSnapshot,
  type SessionBrowserRenameAdmission,
  type SessionBrowserRenameTitle,
  type SessionBrowserResumeIntent,
  type SessionBrowserRow,
  type SessionBrowserSearchResult,
  type SessionBrowserSearchState,
  type SessionBrowserSortMode,
  type SessionBrowserPresentation,
  type SessionBrowserSubject,
  type SessionBrowserViewOption,
  type SessionBrowserWorkspaceSnapshot,
  type SessionInspectorSelection,
  type SessionInspectorSnapshot,
  type SessionInspectorWorktreeCleanup,
} from './session-browser-presentation.ts'
import type { WorktreeCleanup, WorktreeReadOutcome } from '../../runtime/worktree-port.ts'
import type {
  ActivityObservation,
  ActivityObservationSnapshot,
  InspectorInvalidation,
  SessionInspectorReadResult,
  SessionInspectorSource,
  SessionWorkspaceFact,
  SessionWorkspaceFactsPort,
  WorkspaceEnvironmentFact,
  WorkspaceEnvironmentResource,
} from '../../runtime/session-workspace-facts-port.ts'
import type { WorkspaceEnvironmentCheckResult } from '../../runtime/session-archive-mutation-port.ts'
import { SupersededReadError } from '../../runtime/read-error.ts'
import type { SessionBrowserStatusSnapshot, SessionBrowserStatusView } from '../../runtime/session-browser-status.ts'
import type { SchedulePort } from '../../runtime/schedule-port.ts'
import type { SessionScope } from '../session/scope.ts'
import type { WorkspaceArchiveObservation, WorkspaceArchiveView } from '../session/workspace-archive-observation.ts'
import type { SessionBrowserViewOwner } from './session-browser-view-owner.ts'
import {
  SESSION_RENAME_TITLE_UNAVAILABLE_NOTICE,
  type SessionForkActionOutcome,
  type SessionForkLiveAdmission,
  type SessionForkTarget,
  type SessionRenameActionOutcome,
  type SessionRenameIntent,
  type SessionRenameTarget,
  type WorkspaceActionOutcome,
  type WorkspaceFolderTarget,
  type WorkspaceMoveDirection,
} from './session-archive-action.ts'

const FIRST_PROJECTION_BATCH = 20
const PROJECTION_BATCH_SIZE = 50
const CONTENT_SEARCH_DEBOUNCE_MS = 250
const DEFAULT_SEARCH_RETRY_MS = 1000
const DEFAULT_SEARCH_RETRY_MAX_MS = 8000
const MAX_INDEXING_RETRIES = 6
/** The fixed selected-Session Inspector debounce: a settled typed selection
 *  must reach exactly ONE exact read after this window. */
const INSPECTOR_DEBOUNCE_MS = 150
const EMPTY_SCHEDULED_SESSION_IDS: ReadonlySet<string> = new Set()

type SessionContentSearchDoneFrame = Extract<SessionContentSearchFrame, { type: 'done' }>

type SearchExecutionMode =
  | { readonly kind: 'initial' }
  | { readonly kind: 'load-more'; readonly before: readonly SessionContentSearchItem[] }
  | { readonly kind: 'indexing-refresh'; readonly before: readonly SessionContentSearchItem[] }

interface CapturedSessionBrowserSubject {
  readonly subject: SessionBrowserSubject
  readonly scope: SessionScope
}

export type SessionBrowserReadSettlement =
  | { readonly kind: 'ready' }
  | { readonly kind: 'matched'; readonly sessionId: string }
  | { readonly kind: 'refused'; readonly text: string }
  | { readonly kind: 'cancelled' }

/** The FINAL outcome of an accepted resume intent, owned by the command
 * operation that runs the real switch. The read owner only accepts the
 * request (`matched`); it never treats acceptance as a committed switch. */
export type SessionBrowserResumeSettlement =
  | { readonly kind: 'switched'; readonly sessionId: string }
  | { readonly kind: 'failed'; readonly text: string }
  | { readonly kind: 'indeterminate'; readonly text: string }
  | { readonly kind: 'cancelled' }

export interface SessionBrowserOpenOptions {
  readonly initialQuery?: string
  readonly initialDirectoryChooser?: boolean
  readonly initialDirectoryEntry?: boolean
  readonly initialDirectoryPath?: string
  readonly directMatch?: {
    readonly query: string
    readonly find: (rows: readonly SessionBrowserRow[], query: string) => Pick<SessionBrowserRow, 'id'> | undefined
  }
}

interface ActiveRead {
  readonly subject: SessionBrowserSubject
  readonly scope: SessionScope
  readonly controller: AbortController
  readonly openOptions: SessionBrowserOpenOptions
  readonly settlement: Promise<SessionBrowserReadSettlement>
  readonly settle: (result: SessionBrowserReadSettlement) => void
  handle: SessionBrowserPanelHandle | undefined
  disposed: boolean
  rosterRows: SessionBrowserRow[]
  rows: SessionBrowserRow[]
  listState: SessionBrowserListState
  listError: string | undefined
  /** The last accepted roster revision (see `SessionBrowserReadSnapshot`). */
  listRevision: number
  /** The accepted roster GENERATION of the projection batches: a refresh that
   *  accepts a new roster invalidates every in-flight batch of the old one. */
  projectionGeneration: number
  refreshError: string | undefined
  /** The ONE single-re-arm roster refresh timer; undefined while idle/other. */
  refreshTimer: ReturnType<typeof setTimeout> | undefined
  /** Whether a roster refresh read is in flight (never two in parallel). */
  refreshing: boolean
  /** ONE coalesced trailing authoritative read requested by a settled title
   *  write while a refresh was in flight. */
  postMutationRefreshPending: boolean
  projectionError: string | undefined
  query: string
  userQueryChanged: boolean
  queryGeneration: number
  /** Fences the ONE content search of a query generation: a search started by
   *  a roster refresh must not lose to an older in-flight search result. */
  searchRun: number
  queryController: AbortController | undefined
  queryTimer: ReturnType<typeof setTimeout> | undefined
  searchState: SessionBrowserSearchState
  searchResults: SessionBrowserSearchResult[]
  searchPage: SessionContentSearchPage | undefined
  searchLoadingMore: boolean
  searchRetryTimer: ReturnType<typeof setTimeout> | undefined
  searchRetryAttempt: number
  searchRetryDelayMs: number
  searchBaseItems: readonly SessionContentSearchItem[]
  searchError: string | undefined
  hasMore: boolean
  workspaceById: Map<string, SessionWorkspaceFact>
  workspaceOrder: string[]
  workspaceEnvironmentsById: Map<string, WorkspaceEnvironmentFact>
  /** The accepted registry-global archive/pin sets. Meaningful only while
   *  `workspaceBaselineProven`: an unknown view is never an empty set. */
  workspaceArchivedSessionIds: ReadonlySet<string>
  workspacePinnedSessionIds: readonly string[]
  workspaceBaselineProven: boolean
  workspaceState: 'loading' | 'ready' | 'unavailable'
  workspaceRevision: number
  workspaceError: string | undefined
  /** The ONE subscription to the Client-root archive/membership observation.
   *  Per-open abort only unsubscribes; the observation outlives the Browser. */
  workspaceArchiveUnsubscribe: (() => void) | undefined
  /** The active archive filter of this open (borrowed from the root view). */
  archiveFilter: SessionBrowserArchiveFilter
  /** The active grouping/ordering of this open (borrowed from the same root view). */
  groupMode: SessionBrowserGroupMode
  sortMode: SessionBrowserSortMode
  viewUnsubscribe: (() => void) | undefined
  /** The accepted roster's painted semantics: the ONE input of the roster
   *  delta, so an unchanged official list never bumps the revision or restarts
   *  projections/search. */
  rosterSemantics: string
  /** The ONE per-open incremental activity observation. */
  activityHandle: ActivityObservation | undefined
  activityUnsubscribe: (() => void) | undefined
  activitySnapshot: ActivityObservationSnapshot | undefined
  /** The Client-root status view this open borrows; root lifetime is NOT per-open. */
  statusSnapshot: SessionBrowserStatusSnapshot | undefined
  statusUnsubscribe: (() => void) | undefined
  /** The schedule catalog read and its change subscription for THIS open. */
  scheduleAbort: AbortController | undefined
  scheduleGeneration: number
  scheduleUnsubscribe: (() => void) | undefined
  scheduleSettled: boolean
  lastScheduledSessionIds: ReadonlySet<string>
  /** The push-driven official list subscription (Remote only). */
  listSubscription: (() => void) | undefined
  answerEligibility: readonly SessionBrowserAnswerEligibility[] | undefined
  eligibilitySubscription: (() => void) | undefined
  /** Reentrancy fence for live eligibility/Activity getters that may notify
   *  synchronously while the shared publication is already being assembled. */
  publicationDepth: number
  resumePending: boolean
  readonly resumeSettlement: Promise<SessionBrowserResumeSettlement>
  readonly resolveResume: (outcome: SessionBrowserResumeSettlement) => void
  resumeRequested: boolean
  resumeAttempt: number
  resumeSettledAttempt: number
  resumeHandleSettled: boolean
  /** The ONE selected-Session Inspector lifecycle of this panel. */
  inspectorId: string | undefined
  /** The actual Browse/Search provenance of `inspectorId`. It is part of the
   *  selected target, not a second store: a Search target must still be an
   *  accepted search result while a Browse target is validated against the
   *  main roster. */
  inspectorOrigin: SessionInspectorSelection['origin'] | undefined
  inspectorSource: SessionInspectorSource | undefined
  inspectorSnapshot: SessionInspectorSnapshot | undefined
  /** Bumped on selection change AND `source-replaced`; a read/invalidation
   *  captured under an older epoch is inert. */
  inspectorSourceEpoch: number
  /** Request identity of the one in-flight Inspector read. */
  inspectorRequestEpoch: number
  inspectorRequestController: AbortController | undefined
  inspectorTimer: ReturnType<typeof setTimeout> | undefined
  /** A real same-source relevant change arrived and a trailing exact read is due. */
  inspectorDirty: boolean
  /** The debounce expired while the one physical read was still unsettled. */
  inspectorDue: boolean
  /** At most ONE coalesced deferred publication is queued. */
  inspectorPublishScheduled: boolean
  /** PiTUI-only archived worktree cleanup observation. */
  worktreeCleanupToken: number
  worktreeCleanupKey: string | undefined
  worktreeCleanupSnapshot: SessionInspectorWorktreeCleanup | undefined
  worktreeCleanupUnsubscribe: (() => void) | undefined
  worktreeCleanupCapabilityIncarnation: number
}

export interface SessionBrowserReadHandle {
  readonly settlement: Promise<SessionBrowserReadSettlement>
  /** The command-owned FINAL switch result for an accepted resume intent;
   * resolves `cancelled` when no resume was requested. */
  readonly resumeSettlement: Promise<SessionBrowserResumeSettlement>
  close(): void
}

export interface SessionBrowserReadOwner {
  open(options?: SessionBrowserOpenOptions): SessionBrowserReadHandle
  /** Ask the CURRENT panel to re-read its ONE roster now, through the SAME
   *  single refresh generation the timer uses. Inert with no active panel, a
   *  still-loading first read or a refresh already in flight. */
  refresh(): void
  dispose(): void
}

export interface SessionBrowserReadOwnerOptions {
  readonly reader: SessionReader
  readonly presentation: SessionBrowserPresentation
  readonly captureSubject: () => CapturedSessionBrowserSubject
  readonly diag: Diag
  readonly sessionId?: () => string | undefined
  readonly sessionWorkspaceFacts?: SessionWorkspaceFactsPort
  /** The ONE Client-root archive/membership observation, borrowed for this
   *  open. It outlives the Browser (and every surface revision) and is never
   *  written or disposed by the read owner. */
  readonly workspaceArchive?: WorkspaceArchiveObservation
  /** The ONE Client-root view preference (archive filter), borrowed for this
   *  open. It outlives the Browser and is never written by the read owner. */
  readonly sessionBrowserView?: SessionBrowserViewOwner
  /** The Host Schedule port whose active fixed-Session targets mark idle rows.
   *  Absent = no Schedule capability; the mark simply stays empty. */
  readonly schedule?: SchedulePort
  /** The ONE Client-root status view, borrowed for this open. It outlives the
   *  Browser and is never written or disposed by the read owner. */
  readonly sessionBrowserStatus?: SessionBrowserStatusView
  /** PiTUI only: the optional archived-worktree cleanup observation port. */
  readonly worktreeCleanup?: SessionBrowserWorktreeCleanupPort
  readonly forwardedAnswerEligibility?: () => readonly SessionBrowserAnswerEligibility[]
  readonly subscribeForwardedAnswerEligibility?: (listener: () => void) => () => void
  readonly onUseDirectory?: (workspaceId: string, canonicalPath: string) => void
  readonly onWorkspaceNewSession?: (workspaceId: string, closeAfterCommit: () => void, settle?: (outcome: import('./session-browser-presentation.ts').SessionBrowserNewSessionSettlement) => void) => void
  readonly onAddDirectory?: (
    path: string,
    settle: (outcome: import('./session-browser-presentation.ts').SessionBrowserDirectorySettlement) => void,
    options?: import('./session-browser-presentation.ts').SessionBrowserAddDirectoryOptions,
  ) => void
  /** Session Workspace PR3: the ONE read-only Host directory browse seam,
   *  forwarded VERBATIM to the presentation. The read owner never calls or
   *  caches a directory query itself — the inline editor owns that lifetime. */
  readonly onListDirectory?: import('../../runtime/host-directory-browse-port.ts').HostDirectoryBrowsePort['list']
  /** SB-3: the ONE archive action owner. Forwarded to the presentation; the
   *  read owner never dispatches, settles or retries a mutation. */
  readonly onArchiveSession?: (sessionId: string, viewRevision: number) => Promise<import('./session-archive-action.ts').SessionArchiveActionOutcome>
  /** The backend capability for the ACTUAL current Session archive. */
  readonly archiveCurrentSupported?: boolean
  readonly onConfirmArchiveStop?: (sessionId: string, viewRevision: number) => Promise<import('./session-archive-action.ts').SessionArchiveActionOutcome>
  readonly onUnarchiveSession?: (sessionId: string, viewRevision: number) => Promise<import('./session-archive-action.ts').SessionArchiveActionOutcome>
  /** SB-4A: the SAME root action owner's pin/unpin verbs, forwarded verbatim. */
  readonly onPinSession?: (sessionId: string, viewRevision: number) => Promise<import('./session-archive-action.ts').SessionArchiveActionOutcome>
  readonly onUnpinSession?: (sessionId: string, viewRevision: number) => Promise<import('./session-archive-action.ts').SessionArchiveActionOutcome>
  /** SB-4B: the ONE selected Rename owner. The read owner binds the original
   *  panel/corpus/title witness before forwarding the SAME intent and
   *  schedules the coalesced post-write refresh; it never dispatches. */
  readonly onRenameSession?: (
    intent: SessionRenameIntent,
    rawTitle: string,
    liveAdmission?: import('./session-archive-action.ts').SessionRenameLiveAdmission,
    signal?: AbortSignal,
  ) => Promise<SessionRenameActionOutcome>
  /** The pre-editor backend admission. The read owner adds the accepted
   *  title/roster/Search witness around its editable outcome. */
  readonly onRenameAdmission?: (
    target: SessionRenameTarget,
  ) => import('./session-archive-action.ts').SessionRenameAdmissionOutcome
  /** SB-4C: the ONE publication-only selected Fork owner. The read owner adds
   *  the exact accepted-row/query/seat live proof and the one coalesced
   *  post-publication refresh; it never dispatches the fork itself. */
  readonly onForkSession?: (
    target: SessionForkTarget,
    liveAdmission?: SessionForkLiveAdmission,
  ) => Promise<SessionForkActionOutcome>
  /** SB-3: the ONE shared Client clipboard policy, forwarded verbatim. */
  readonly onCopySessionId?: (sessionId: string) => Promise<boolean>
  /** SB-5: the registered-Workspace verbs of the painted Folder. The read
   *  owner adds only its active-open proof (and the Move anchor probe); the
   *  shared action owner owns root/target/anchor/business admission. */
  readonly onRenameWorkspace?: (
    target: WorkspaceFolderTarget,
    rawTitle: string,
    liveAdmission?: () => boolean,
  ) => Promise<WorkspaceActionOutcome>
  readonly onMoveWorkspace?: (
    target: WorkspaceFolderTarget,
    direction: WorkspaceMoveDirection,
    liveAdmission?: () => boolean,
  ) => Promise<WorkspaceActionOutcome>
  readonly onRemoveWorkspace?: (target: WorkspaceFolderTarget, liveAdmission?: () => boolean) => Promise<WorkspaceActionOutcome>
  readonly onArchiveAllWorkspaceSessions?: (target: WorkspaceFolderTarget, liveAdmission?: () => boolean) => Promise<WorkspaceActionOutcome>
  readonly workspaceMoveAnchor?: (
    target: WorkspaceFolderTarget,
    direction: WorkspaceMoveDirection,
  ) => { readonly beforeWorkspaceId: string | undefined; readonly crossesWorkspaceId: string; readonly hostPosition: number; readonly hostCount: number } | undefined
  readonly workspaceOrderPosition?: (target: WorkspaceFolderTarget) => { readonly hostPosition: number; readonly hostCount: number } | undefined
  readonly onUpdateWorkspaceEnvironment?: (
    target: WorkspaceFolderTarget,
    environmentId: string,
    resources: readonly WorkspaceEnvironmentResource[],
    liveAdmission?: () => boolean,
  ) => Promise<WorkspaceActionOutcome>
  readonly onCheckWorkspaceEnvironmentResources?: (
    resources: readonly WorkspaceEnvironmentResource[],
    signal?: AbortSignal,
  ) => Promise<WorkspaceEnvironmentCheckResult>
  /** PiTUI only: re-read the ONE roster on a single re-armed timer so the
   *  fullscreen Workspace does not paint a stale Session list. TSP leaves it
   *  undefined and keeps its historical single read. */
  readonly autoRefreshMs?: number
  /** Test-friendly indexing-retry backoff controls (milliseconds). */
  readonly searchRetryMs?: number
  readonly searchRetryMaxMs?: number
  /** App-owned handoff to the one existing SessionRuntime switch entry. The
   * callback MUST call `settle` with the REAL final outcome; an accepted
   * request is not a committed switch. `isCurrent` identifies the exact panel
   * operation so a late failure can never notify a newer Browser context. */
  readonly onResumeIntent?: (
    intent: SessionBrowserResumeIntent,
    scope: SessionScope,
    settle: (outcome: SessionBrowserResumeSettlement) => void,
    isCurrent: () => boolean,
  ) => void
}

/** PiTUI-only narrow port for observing an archived Session's worktree cleanup. */
export interface SessionBrowserWorktreeCleanupPort {
  readonly available: () => boolean
  readonly read: (sessionId: string, revision: number | null) => Promise<WorktreeReadOutcome<WorktreeCleanup | null>>
  readonly subscribeInvalidation?: (listener: () => void) => () => void
}

interface RenameReadWitness {
  readonly panel: ActiveRead
  readonly target: SessionRenameTarget
  readonly listRevision: number
  readonly query: string
  readonly formatStatus: SessionRenameTarget['formatStatus']
  readonly archive: SessionBrowserRow['archive']
}

/** Build one read owner. It owns every list, projection and search generation for its panel. */
export function createSessionBrowserReadOwner(options: SessionBrowserReadOwnerOptions): SessionBrowserReadOwner {
  let active: ActiveRead | undefined
  let disposed = false
  /** Original edit intents of this owner. Weak keys mean a closed editor and
   *  its intent leave no retained authority; no token/epoch registry. */
  const renameWitnesses = new WeakMap<SessionRenameIntent, RenameReadWitness>()
  /** The ONE physical selected-Session Inspector read of this owner. It is
   *  released only when the actual promise settles, so a retire/reopen never
   *  treats an aborted-but-pending read as free capacity. */
  let inspectorInFlight = false

  /** The accepted Activity observation's provenance. A snapshot measured on an
   *  OLDER roster is inert: its facts and revision can never be relabeled as the
   *  current roster. The revision and the roster revision travel SEPARATELY. */
  const activityProvenanceOf = (panel: ActiveRead): {
    readonly activityRevision?: number
    readonly activityRosterRevision?: number
    readonly activity?: ActivityObservationSnapshot['facts']
    readonly activityError?: string
  } => {
    const snapshot = panel.activitySnapshot
    if (snapshot === undefined || snapshot.rosterRevision !== panel.listRevision) return {}
    return {
      activityRevision: snapshot.revision,
      activityRosterRevision: snapshot.rosterRevision,
      activity: snapshot.facts,
      ...(snapshot.error === undefined ? {} : { activityError: snapshot.error }),
    }
  }

  const browseEligibleRows = (panel: ActiveRead): SessionBrowserRow[] => {
    const activityById = new Map((activityProvenanceOf(panel).activity ?? []).map(fact => [fact.sessionId, fact]))
    // `panel.rows` is the SAME roster order enriched with the workspace/archive
    // facts; the raw roster rows cannot prove a row's archive posture.
    return panel.rows.filter(row =>
      classifySessionBrowserRow(
        row, activityById.get(row.id), panel.answerEligibility,
        panel.statusSnapshot?.rows.get(row.id), panel.archiveFilter,
      ).browseEligible)
  }

  const workspaceSnapshotOf = (panel: ActiveRead): SessionBrowserWorkspaceSnapshot | undefined => {
    if (options.sessionWorkspaceFacts === undefined) return undefined
    return {
      revision: panel.workspaceRevision,
      state: panel.workspaceState,
      facts: panel.workspaceOrder.flatMap(id => {
        const fact = panel.workspaceById.get(id)
        return fact === undefined ? [] : [fact]
      }),
      environments: [...panel.workspaceEnvironmentsById.values()],
      archivedSessionIds: panel.workspaceArchivedSessionIds,
      pinnedSessionIds: panel.workspacePinnedSessionIds,
      baselineProven: panel.workspaceBaselineProven,
      ...activityProvenanceOf(panel),
      answerEligibility: panel.answerEligibility,
      ...(panel.workspaceError === undefined ? {} : { error: panel.workspaceError }),
    }
  }

  /** The ONE accepted-row lookup shared by Rename and Fork: the caller's
   *  painted origin selects the exact Browse/Search corpus, never a mixed
   *  fallback that could accept a stale row from the other view. */
  const targetRowOf = (panel: ActiveRead, target: {
    readonly sessionId: string
    readonly origin?: 'list' | 'search-results'
  }): SessionBrowserRow | undefined => {
    const search = panel.searchResults.find(result => result.row.id === target.sessionId)?.row
    const roster = panel.rows.find(row => row.id === target.sessionId)
    if (target.origin === 'search-results') return search
    if (target.origin === 'list') return roster
    return roster ?? search
  }


  /** The selected EXACT cut is the only edit-authority source. A list row,
   *  cache, predecessor hint or Inspector display label is not enough: the one
   *  existing Inspector source must have proved its own title cell for this
   *  exact Session. */
  const exactRenameTitleOf = (panel: ActiveRead, target: SessionRenameTarget): SessionBrowserRenameTitle | undefined => {
    if (panel.inspectorId !== target.sessionId) return undefined
    const snapshot = panel.inspectorSnapshot
    if (snapshot === undefined || snapshot.sessionId !== target.sessionId || snapshot.state !== 'ready') return undefined
    // A refreshing cut is an older exact value after a real source change; it
    // is not current edit authority until the one trailing read commits.
    if (snapshot.refreshing) return undefined
    if (snapshot.data.titleKnown !== true) return undefined
    return snapshot.data.title === undefined
      ? { kind: 'empty' }
      : { kind: 'known', value: snapshot.data.title }
  }

  /** The live origin of one admitted editor: the SAME panel/target row and the
   *  same accepted title/format/archive. This is synchronous and is re-run at
   *  every final dispatch cut; it is never a new target lookup. */
  const renameReadLive = (panel: ActiveRead, witness: RenameReadWitness): boolean => {
    if (witness.panel !== panel || !isActive(panel)) return false
    const row = targetRowOf(panel, witness.target)
    if (row === undefined || row.id !== witness.target.sessionId) return false
    return row.formatStatus === witness.formatStatus && row.archive === witness.archive
  }

  const snapshotOf = (panel: ActiveRead): SessionBrowserReadSnapshot => ({
    listState: panel.listState,
    rows: panel.rows,
    query: panel.query,
    resumePending: panel.resumePending,
    searchState: panel.searchState,
    searchResults: panel.searchResults,
    hasMore: panel.hasMore,
    ...(panel.searchLoadingMore ? { searchLoadingMore: true } : {}),
    ...(panel.searchState === 'ready' && panel.searchPage !== undefined
      ? {
          searchComplete: panel.searchPage.complete,
          ...(panel.searchPage.complete === false && panel.searchPage.progressState !== undefined
            ? { searchProgressState: panel.searchPage.progressState }
            : {}),
        }
      : {}),
    listRevision: panel.listRevision,
    ...(panel.statusSnapshot === undefined ? {} : { status: panel.statusSnapshot }),
    ...(panel.inspectorSnapshot === undefined ? {} : { inspector: panel.inspectorSnapshot }),
    ...(panel.worktreeCleanupSnapshot === undefined ? {} : { worktreeCleanup: panel.worktreeCleanupSnapshot }),
    ...(workspaceSnapshotOf(panel) === undefined ? {} : { workspace: workspaceSnapshotOf(panel)! }),
    scheduledSessionIds: panel.scheduleSettled
      ? panel.lastScheduledSessionIds
      : EMPTY_SCHEDULED_SESSION_IDS,
    archiveFilter: panel.archiveFilter,
    groupMode: panel.groupMode,
    sortMode: panel.sortMode,
    ...(panel.listError === undefined ? {} : { listError: panel.listError }),
    ...(panel.projectionError === undefined ? {} : { projectionError: panel.projectionError }),
    ...(panel.searchError === undefined ? {} : { searchError: panel.searchError }),
    ...(panel.refreshError === undefined ? {} : { refreshError: panel.refreshError }),
  })

  const isActive = (panel: ActiveRead): boolean => {
    if (active !== panel || panel.disposed || panel.controller.signal.aborted) return false
    if (!panel.subject.isCurrent()) {
      retire(panel, true)
      return false
    }
    return true
  }

  const publish = (panel: ActiveRead, initialQuery?: string, inspectorOnly = false): void => {
    if (!isActive(panel)) return
    panel.publicationDepth += 1
    try {
      const previousActivity = activityProvenanceOf(panel)
      const previousEligibility = panel.answerEligibility
      const previousStatusRevision = panel.statusSnapshot?.revision
      // Eligibility and Activity are independent official subscriptions. Their
      // callbacks can arrive in either order, so the shared boundary reads both
      // LIVE snapshots instead of relabelling either callback's cached cut.
      const readEligibility = options.forwardedAnswerEligibility
      panel.answerEligibility = readEligibility === undefined ? undefined : [...readEligibility()]
      panel.activitySnapshot = panel.activityHandle?.getSnapshot()
      panel.statusSnapshot = options.sessionBrowserStatus?.getSnapshot()
      const currentActivity = activityProvenanceOf(panel)
      const activityChanged = previousActivity.activityRevision !== currentActivity.activityRevision
        || previousActivity.activityRosterRevision !== currentActivity.activityRosterRevision
        || previousActivity.activityError !== currentActivity.activityError
      const eligibilityChanged = previousEligibility === undefined || panel.answerEligibility === undefined
        ? previousEligibility !== panel.answerEligibility
        : previousEligibility.length !== panel.answerEligibility.length
          || previousEligibility.some((entry, index) => {
            const current = panel.answerEligibility?.[index]
            return current === undefined || entry.sessionId !== current.sessionId
              || entry.kind !== current.kind || entry.subtype !== current.subtype || entry.live !== current.live
          })
      const statusChanged = previousStatusRevision !== panel.statusSnapshot?.revision
      // The ONE publication boundary: an accepted roster/search state can never
      // carry an Inspector cut for a target it no longer admits. Reconcile BEFORE
      // snapshot construction so the first publication of the new state is clean.
      reconcileInspectorSelection(panel)
      reconcileWorktreeCleanup(panel)
      const effectiveInspectorOnly = inspectorOnly && !activityChanged && !eligibilityChanged && !statusChanged
      const snapshotOptions = initialQuery === undefined && !effectiveInspectorOnly ? undefined : {
        ...(initialQuery === undefined ? {} : { initialQuery }),
        ...(effectiveInspectorOnly ? { inspectorOnly: true } : {}),
      }
      panel.handle?.setSnapshot(snapshotOf(panel), snapshotOptions)
    } finally {
      panel.publicationDepth -= 1
    }
  }

  const stopScheduleObservation = (panel: ActiveRead): void => {
    const unsubscribe = panel.scheduleUnsubscribe
    panel.scheduleUnsubscribe = undefined
    unsubscribe?.()
    panel.scheduleAbort?.abort()
    panel.scheduleAbort = undefined
    panel.scheduleGeneration += 1
  }

  const refreshScheduleCatalog = (panel: ActiveRead): void => {
    const schedule = options.schedule
    if (schedule === undefined || !isActive(panel)) return
    panel.scheduleAbort?.abort()
    const abort = new AbortController()
    panel.scheduleAbort = abort
    const generation = ++panel.scheduleGeneration
    const current = (): boolean => isActive(panel) && panel.scheduleGeneration === generation && !abort.signal.aborted
    runOwned('session browser schedule catalog', () => schedule.catalog(abort.signal), {
      diag: options.diag,
      sessionId: options.sessionId,
      isCancellation: () => abort.signal.aborted || !isActive(panel) || panel.scheduleGeneration !== generation,
      onResult: (entries) => {
        if (!current()) return
        if (panel.scheduleAbort === abort) panel.scheduleAbort = undefined
        const ids = new Set<string>()
        for (const entry of entries) {
          if (entry.status === 'active' && entry.target.kind !== 'new' && entry.target.sessionId !== undefined) {
            ids.add(entry.target.sessionId)
          }
        }
        panel.lastScheduledSessionIds = ids
        panel.scheduleSettled = true
        if (panel.publicationDepth === 0) publish(panel)
      },
      onError: () => {
        if (!current()) return
        if (panel.scheduleAbort === abort) panel.scheduleAbort = undefined
        panel.scheduleSettled = false
        panel.lastScheduledSessionIds = EMPTY_SCHEDULED_SESSION_IDS
        if (panel.publicationDepth === 0) publish(panel)
      },
    })
  }

  const startScheduleObservation = (panel: ActiveRead): void => {
    const schedule = options.schedule
    if (schedule === undefined) return
    panel.scheduleUnsubscribe = schedule.onChanged(() => { refreshScheduleCatalog(panel) })
    refreshScheduleCatalog(panel)
  }

  // ── Selected-Session Inspector lifecycle ──────────────────────────────────
  // ONE read per settled selection, at most ONE physical flight per owner and
  // no timer/queue per id. The renderer reports its own painted typed selection;
  // this owner never guesses a target and never publishes from the render call.

  /** At most ONE deferred publication for selection/refresh/clear state: the
   *  presenter's committed frame callback must never synchronously re-enter
   *  `setSnapshot`/render/Host reads. */
  const scheduleInspectorPublish = (panel: ActiveRead): void => {
    if (panel.inspectorPublishScheduled || panel.disposed) return
    panel.inspectorPublishScheduled = true
    queueMicrotask(() => {
      panel.inspectorPublishScheduled = false
      if (!isActive(panel)) return
      publish(panel, undefined, true)
    })
  }

  /** Release the panel's ONE selected source and fence its in-flight request. */
  const stopInspectorSource = (panel: ActiveRead): void => {
    const source = panel.inspectorSource
    panel.inspectorSource = undefined
    source?.dispose()
    panel.inspectorRequestController?.abort()
    panel.inspectorRequestController = undefined
  }

  /** Drop this panel's selection/read state. The owner-level physical read slot
   *  is NOT touched here: an aborted promise may still be settling. */
  const clearInspector = (panel: ActiveRead, publishAfter: boolean): void => {
    panel.inspectorId = undefined
    panel.inspectorOrigin = undefined
    panel.inspectorSnapshot = undefined
    panel.inspectorSourceEpoch += 1
    panel.inspectorDirty = false
    panel.inspectorDue = false
    if (panel.inspectorTimer !== undefined) {
      clearTimeout(panel.inspectorTimer)
      panel.inspectorTimer = undefined
    }
    stopInspectorSource(panel)
    stopWorktreeCleanup(panel, true)
    if (publishAfter) scheduleInspectorPublish(panel)
  }

  // ── Archived worktree cleanup observation (PiTUI only) ────────────────────
  // An independent, on-demand read of the selected archived Session's official
  // cleanup state. It never loads/resumes the Session and never blocks the
  // exact RemoteInspectorSource.read; only the selection/source/archive/capability
  // identity retires a wait.

  const ensureCleanupCapabilitySubscription = (panel: ActiveRead): void => {
    if (panel.worktreeCleanupUnsubscribe !== undefined) return
    const port = options.worktreeCleanup
    if (port?.subscribeInvalidation === undefined) return
    panel.worktreeCleanupUnsubscribe = port.subscribeInvalidation(() => {
      panel.worktreeCleanupCapabilityIncarnation += 1
      if (!isActive(panel)) return
      reconcileWorktreeCleanup(panel)
      scheduleInspectorPublish(panel)
    })
  }

  const stopWorktreeCleanup = (panel: ActiveRead, dropCapability: boolean): void => {
    panel.worktreeCleanupToken += 1
    panel.worktreeCleanupKey = undefined
    panel.worktreeCleanupSnapshot = undefined
    if (dropCapability) {
      const unsubscribe = panel.worktreeCleanupUnsubscribe
      panel.worktreeCleanupUnsubscribe = undefined
      unsubscribe?.()
    }
  }

  const isCleanupCurrent = (panel: ActiveRead, sessionId: string, token: number, key: string): boolean => {
    if (panel.disposed || !isActive(panel)) return false
    if (panel.inspectorId !== sessionId) return false
    if (panel.worktreeCleanupToken !== token || panel.worktreeCleanupKey !== key) return false
    if (options.worktreeCleanup?.available() !== true) return false
    return archiveFactOf(panel, sessionId) === 'archived'
  }

  const commitCleanupOutcome = (
    panel: ActiveRead,
    sessionId: string,
    token: number,
    key: string,
    outcome: WorktreeReadOutcome<WorktreeCleanup | null>,
  ): void => {
    if (!isCleanupCurrent(panel, sessionId, token, key)) return
    let snapshot: SessionInspectorWorktreeCleanup
    if (outcome.kind === 'ok') {
      snapshot = outcome.value === null
        ? { sessionId, state: 'unavailable' }
        : { sessionId, state: 'ready', status: outcome.value.status }
    } else if (outcome.kind === 'unavailable') {
      snapshot = { sessionId, state: 'unavailable', ...(outcome.message === '' ? {} : { message: outcome.message }) }
    } else if (outcome.kind === 'denied' || outcome.kind === 'failed') {
      snapshot = { sessionId, state: 'error', message: outcome.message }
    } else {
      snapshot = { sessionId, state: 'unavailable' }
    }
    panel.worktreeCleanupSnapshot = snapshot
    scheduleInspectorPublish(panel)
  }

  const startCleanupWait = (
    panel: ActiveRead,
    sessionId: string,
    token: number,
    key: string,
    revision: number,
  ): void => {
    queueMicrotask(() => {
      if (!isCleanupCurrent(panel, sessionId, token, key)) return
      const port = options.worktreeCleanup
      if (port === undefined) return
      runOwned('session worktree cleanup wait', () => port.read(sessionId, revision), {
        diag: options.diag,
        sessionId: options.sessionId,
        isCancellation: () => !isCleanupCurrent(panel, sessionId, token, key),
        onResult: (outcome) => {
          commitCleanupOutcome(panel, sessionId, token, key, outcome)
        },
        onError: (error) => {
          if (!isCleanupCurrent(panel, sessionId, token, key)) return
          panel.worktreeCleanupSnapshot = { sessionId, state: 'error', message: safeErrorMessage(error) }
          scheduleInspectorPublish(panel)
        },
        onCancel: () => {
          if (!isCleanupCurrent(panel, sessionId, token, key)) return
          panel.worktreeCleanupSnapshot = { sessionId, state: 'unavailable' }
          scheduleInspectorPublish(panel)
        },
      })
    })
  }

  const startCleanupRead = (panel: ActiveRead, sessionId: string, token: number, key: string): void => {
    const port = options.worktreeCleanup
    if (port === undefined) return
    runOwned('session worktree cleanup', () => port.read(sessionId, null), {
      diag: options.diag,
      sessionId: options.sessionId,
      isCancellation: () => !isCleanupCurrent(panel, sessionId, token, key),
      onResult: (outcome) => {
        if (!isCleanupCurrent(panel, sessionId, token, key)) return
        if (outcome.kind === 'ok' && outcome.value !== null && outcome.value.status === 'scheduled') {
          panel.worktreeCleanupSnapshot = { sessionId, state: 'ready', status: 'scheduled' }
          scheduleInspectorPublish(panel)
          startCleanupWait(panel, sessionId, token, key, outcome.value.revision)
          return
        }
        commitCleanupOutcome(panel, sessionId, token, key, outcome)
      },
      onError: (error) => {
        if (!isCleanupCurrent(panel, sessionId, token, key)) return
        panel.worktreeCleanupSnapshot = { sessionId, state: 'error', message: safeErrorMessage(error) }
        scheduleInspectorPublish(panel)
      },
      onCancel: () => {
        if (!isCleanupCurrent(panel, sessionId, token, key)) return
        panel.worktreeCleanupSnapshot = { sessionId, state: 'unavailable' }
        scheduleInspectorPublish(panel)
      },
    })
  }

  /** Reconcile the selected archived Session's cleanup observation with the
   *  current selection/source/workspace/capability identity. Returns whether
   *  the published cleanup state changed. */
  const reconcileWorktreeCleanup = (panel: ActiveRead): boolean => {
    const beforeKey = panel.worktreeCleanupKey
    const beforeSnapshot = panel.worktreeCleanupSnapshot
    const port = options.worktreeCleanup
    if (port === undefined) {
      if (beforeKey !== undefined || beforeSnapshot !== undefined) stopWorktreeCleanup(panel, true)
      return beforeKey !== undefined || beforeSnapshot !== undefined
    }
    ensureCleanupCapabilitySubscription(panel)
    const sessionId = panel.inspectorId
    const desired = sessionId !== undefined
      && panel.inspectorOrigin !== undefined
      && isActive(panel)
      && port.available()
      && archiveFactOf(panel, sessionId) === 'archived'
    if (!desired || sessionId === undefined) {
      if (beforeKey !== undefined || beforeSnapshot !== undefined) stopWorktreeCleanup(panel, false)
      return beforeKey !== undefined || beforeSnapshot !== undefined
    }
    const key = JSON.stringify([
      sessionId,
      panel.inspectorSourceEpoch,
      panel.workspaceRevision,
      panel.workspaceBaselineProven,
      archiveFactOf(panel, sessionId),
      panel.worktreeCleanupCapabilityIncarnation,
    ])
    if (panel.worktreeCleanupKey === key) return false
    stopWorktreeCleanup(panel, false)
    panel.worktreeCleanupKey = key
    panel.worktreeCleanupSnapshot = { sessionId, state: 'loading' }
    const token = panel.worktreeCleanupToken
    startCleanupRead(panel, sessionId, token, key)
    return true
  }

  /** The ONE validity predicate for the selected Inspector target: a main
   *  roster row is always required; a Search target additionally needs an
   *  ACCEPTED search result. It deliberately does not infer mode from the
   *  retained query (PiTUI keeps the query after Esc returns to Browse). */
  const inspectorSelectionValid = (panel: ActiveRead, selection: SessionInspectorSelection): boolean => {
    if (!panel.rosterRows.some(row => row.id === selection.sessionId)) return false
    if (selection.origin === 'browse') return browseEligibleRows(panel).some(row => row.id === selection.sessionId)
    return panel.searchResults.some(result => result.row.id === selection.sessionId)
  }

  /** Retire an Inspector target that is no longer legal in the CURRENT accepted
   *  roster/search state. It is a data/state acceptance boundary: no source,
   *  timer or in-flight result may outlive the state that admitted it. */
  const reconcileInspectorSelection = (panel: ActiveRead): void => {
    if (panel.inspectorId === undefined || panel.inspectorOrigin === undefined) return
    if (inspectorSelectionValid(panel, { sessionId: panel.inspectorId, origin: panel.inspectorOrigin })) return
    clearInspector(panel, false)
  }

  /** The ONE accepted-search-results writer: every query/reset/error/empty,
   *  page, enrichment, workspace and roster update reaches Inspector validity
   *  through this boundary before the next publication. */
  const acceptSearchResults = (
    panel: ActiveRead,
    results: readonly SessionBrowserSearchResult[],
  ): void => {
    panel.searchResults = [...results]
    reconcileInspectorSelection(panel)
  }

  const commitInspectorResult = (
    panel: ActiveRead,
    sessionId: string,
    result: SessionInspectorReadResult,
  ): void => {
    if (result.kind === 'ready') {
      panel.inspectorSnapshot = {
        sessionId,
        state: 'ready',
        data: result.data,
        refreshing: panel.inspectorDirty,
      }
      return
    }
    panel.inspectorSnapshot = { sessionId, state: result.kind, message: result.message }
  }

  const startInspectorRead = (panel: ActiveRead): void => {
    if (!isActive(panel)) return
    // A newer intent is recorded, not queued as a second physical read.
    if (inspectorInFlight) {
      panel.inspectorDue = true
      return
    }
    const sessionId = panel.inspectorId
    const source = panel.inspectorSource
    const sourceEpoch = panel.inspectorSourceEpoch
    if (sessionId === undefined || source === undefined) return
    // Re-prove the CURRENT accepted target at admission: a removed roster row
    // or a vanished accepted Search result never reads.
    if (!inspectorSelectionValid(panel, { sessionId, origin: panel.inspectorOrigin ?? 'browse' })) {
      clearInspector(panel, true)
      return
    }
    const controller = new AbortController()
    const requestEpoch = ++panel.inspectorRequestEpoch
    panel.inspectorRequestController = controller
    panel.inspectorDirty = false
    panel.inspectorDue = false
    inspectorInFlight = true
    const isCurrentAttempt = (): boolean => isActive(panel)
      && panel.inspectorId === sessionId
      && panel.inspectorSource === source
      && panel.inspectorSourceEpoch === sourceEpoch
      && panel.inspectorRequestEpoch === requestEpoch
      && inspectorSelectionValid(panel, { sessionId, origin: panel.inspectorOrigin ?? 'browse' })
    runOwned('session inspector read', () => source.read(controller.signal), {
      diag: options.diag,
      sessionId: options.sessionId,
      isCancellation: error => error instanceof SupersededReadError
        || controller.signal.aborted
        || cancellation(panel)
        || !isCurrentAttempt(),
      onResult: (result: SessionInspectorReadResult) => {
        inspectorInFlight = false
        if (panel.inspectorRequestController === controller) panel.inspectorRequestController = undefined
        if (!isCurrentAttempt()) {
          startDueInspectorRead()
          return
        }
        // Commit BEFORE publishing; the publication may synchronously repaint.
        commitInspectorResult(panel, sessionId, result)
        publish(panel, undefined, true)
        startDueInspectorRead()
      },
      onError: (error) => {
        inspectorInFlight = false
        if (panel.inspectorRequestController === controller) panel.inspectorRequestController = undefined
        if (!isCurrentAttempt()) {
          startDueInspectorRead()
          return
        }
        panel.inspectorSnapshot = { sessionId, state: 'error', message: safeErrorMessage(error) }
        publish(panel, undefined, true)
        startDueInspectorRead()
      },
      onCancel: () => {
        inspectorInFlight = false
        if (panel.inspectorRequestController === controller) panel.inspectorRequestController = undefined
        startDueInspectorRead()
      },
    })
  }

  /** The one physical read settled: start the latest due intent, if any. */
  const startDueInspectorRead = (): void => {
    const panel = active
    if (panel === undefined || !panel.inspectorDue || !isActive(panel)) return
    panel.inspectorDue = false
    startInspectorRead(panel)
  }

  const scheduleInspectorRead = (panel: ActiveRead): void => {
    if (!isActive(panel) || panel.inspectorId === undefined || panel.inspectorSource === undefined) return
    if (panel.inspectorTimer !== undefined) clearTimeout(panel.inspectorTimer)
    // A rearmed debounce SUPERSEDES any earlier due intent. Keeping both a live
    // timer and an older due flag would let the old flag dispatch as soon as the
    // physical flight settles, then let the new timer dispatch again.
    panel.inspectorDue = false
    panel.inspectorTimer = setTimeout(() => {
      panel.inspectorTimer = undefined
      if (!isActive(panel)) return
      if (inspectorInFlight) {
        panel.inspectorDue = true
        return
      }
      startInspectorRead(panel)
    }, INSPECTOR_DEBOUNCE_MS)
  }

  const onInspectorInvalidated = (panel: ActiveRead, reason: InspectorInvalidation): void => {
    if (!isActive(panel) || panel.inspectorId === undefined) return
    if (reason === 'source-replaced') {
      // Revoke the old exact cut and fence the in-flight read by epoch; the same
      // source stays responsible for the fresh identity.
      panel.inspectorSourceEpoch += 1
      panel.inspectorSnapshot = { sessionId: panel.inspectorId, state: 'loading' }
      panel.inspectorDirty = false
      panel.inspectorDue = false
      panel.inspectorRequestController?.abort()
      panel.inspectorRequestController = undefined
      reconcileWorktreeCleanup(panel)
      scheduleInspectorRead(panel)
    } else {
      // Same identity: keep the known cut, mark it refreshing, and coalesce ONE
      // trailing exact read; never abort a legitimate same-source read.
      panel.inspectorDirty = true
      if (panel.inspectorSnapshot?.state === 'ready') {
        panel.inspectorSnapshot = { ...panel.inspectorSnapshot, refreshing: true }
      }
      scheduleInspectorRead(panel)
    }
    scheduleInspectorPublish(panel)
  }

  /** The renderer's ONE committed-frame typed selection report. Repeated ids
   *  and pre-handle renders are inert; an unauthorized/undefined id clears. */
  const reportInspectorSelection = (
    panel: ActiveRead,
    selection: SessionInspectorSelection | undefined,
  ): void => {
    if (!isActive(panel) || panel.handle === undefined) return
    if (selection === undefined || !inspectorSelectionValid(panel, selection)) {
      if (panel.inspectorId !== undefined || panel.inspectorSnapshot !== undefined) clearInspector(panel, true)
      return
    }
    // A repeated same-id frame never recreates the source or restarts the timer.
    // The provenance may still change (Browse <-> Search) without reopening the
    // source: the exact cut belongs to the Session id, not to the presenter mode.
    if (panel.inspectorId === selection.sessionId) {
      panel.inspectorOrigin = selection.origin
      if (reconcileWorktreeCleanup(panel)) scheduleInspectorPublish(panel)
      return
    }
    // Commit the new selection identity BEFORE releasing the old source/read.
    panel.inspectorId = selection.sessionId
    panel.inspectorOrigin = selection.origin
    panel.inspectorSourceEpoch += 1
    reconcileWorktreeCleanup(panel)
    if (panel.inspectorTimer !== undefined) {
      clearTimeout(panel.inspectorTimer)
      panel.inspectorTimer = undefined
    }
    panel.inspectorDirty = false
    panel.inspectorDue = false
    stopInspectorSource(panel)
    panel.inspectorSnapshot = { sessionId: selection.sessionId, state: 'loading' }
    const facts = options.sessionWorkspaceFacts
    const openInspector = facts?.openInspector
    if (openInspector === undefined) {
      panel.inspectorSnapshot = { sessionId: selection.sessionId, state: 'unavailable', message: 'Session statistics unavailable' }
      scheduleInspectorPublish(panel)
      return
    }
    let source: SessionInspectorSource | undefined
    try {
      source = openInspector.call(facts, selection.sessionId, (reason) => {
        // The source OBJECT identity owns the callback lifetime. `sourceEpoch`
        // fences READ results only: a `source-replaced` bumps it while keeping
        // this same source responsible for its future changes.
        if (source === undefined || panel.inspectorSource !== source) return
        onInspectorInvalidated(panel, reason)
      })
    } catch (error) {
      options.diag.error('session inspector source', { error: safeErrorMessage(error) })
      panel.inspectorSnapshot = { sessionId: selection.sessionId, state: 'error', message: safeErrorMessage(error) }
      scheduleInspectorPublish(panel)
      return
    }
    if (source === undefined) return
    panel.inspectorSource = source
    scheduleInspectorRead(panel)
    scheduleInspectorPublish(panel)
  }

  const retire = (panel: ActiveRead, closePresenter: boolean): void => {
    if (panel.disposed) return
    panel.disposed = true
    panel.settle({ kind: 'cancelled' })
    // An accepted resume is owned by the command operation and must settle
    // with the REAL switch outcome; only a panel that never requested a resume
    // is cancelled here.
    if (!panel.resumeRequested && !panel.resumeHandleSettled) {
      panel.resumeHandleSettled = true
      panel.resolveResume({ kind: 'cancelled' })
    }
    if (panel.queryTimer !== undefined) clearTimeout(panel.queryTimer)
    panel.queryTimer = undefined
    clearSearchPaginationAndRetry(panel)
    if (panel.refreshTimer !== undefined) clearTimeout(panel.refreshTimer)
    panel.refreshTimer = undefined
    panel.refreshing = false
    panel.queryController?.abort()
    panel.controller.abort()
    stopScheduleObservation(panel)
    panel.scheduleSettled = false
    panel.lastScheduledSessionIds = EMPTY_SCHEDULED_SESSION_IDS
    // The selected Inspector read belongs to THIS panel: clear its selection,
    // timer and subscription and fence its request before the panel data is
    // dropped. The owner-level physical slot stays until the promise settles.
    clearInspector(panel, false)
    const activityUnsubscribe = panel.activityUnsubscribe
    panel.activityUnsubscribe = undefined
    activityUnsubscribe?.()
    const activityHandle = panel.activityHandle
    panel.activityHandle = undefined
    panel.activitySnapshot = undefined
    activityHandle?.dispose()
    const statusUnsubscribe = panel.statusUnsubscribe
    panel.statusUnsubscribe = undefined
    statusUnsubscribe?.()
    panel.statusSnapshot = undefined
    const listSubscription = panel.listSubscription
    panel.listSubscription = undefined
    listSubscription?.()
    const workspaceArchiveUnsubscribe = panel.workspaceArchiveUnsubscribe
    panel.workspaceArchiveUnsubscribe = undefined
    workspaceArchiveUnsubscribe?.()
    const viewUnsubscribe = panel.viewUnsubscribe
    panel.viewUnsubscribe = undefined
    viewUnsubscribe?.()
    const unsubscribeEligibility = panel.eligibilitySubscription
    panel.eligibilitySubscription = undefined
    unsubscribeEligibility?.()
    panel.rosterRows = []
    panel.rows = []
    panel.searchResults = []
    panel.searchPage = undefined
    panel.hasMore = false
    if (active === panel) active = undefined
    if (closePresenter) panel.handle?.close()
  }

  const cancellation = (panel: ActiveRead): boolean =>
    panel.controller.signal.aborted || !isActive(panel)

  const workspaceMetadataOf = (panel: ActiveRead, sessionId: string) => {
    if (!panel.workspaceBaselineProven) return undefined
    let found: SessionWorkspaceFact | undefined
    for (const workspaceId of panel.workspaceOrder) {
      const workspace = panel.workspaceById.get(workspaceId)
      if (workspace === undefined || !workspace.sessionIds.includes(sessionId)) continue
      if (found !== undefined) return undefined
      found = workspace
    }
    return found === undefined
      ? undefined
      : { workspaceId: found.workspaceId, title: found.title, path: found.path }
  }

  const rowsWithWorkspaceMetadata = (
    panel: ActiveRead,
    rows: readonly SessionBrowserRow[],
  ): SessionBrowserRow[] => rows.map((row) => {
    const workspace = workspaceMetadataOf(panel, row.id)
    const archive = archiveFactOf(panel, row.id)
    return {
      ...row,
      archive,
      ...(workspace === undefined ? {} : { workspace }),
    }
  })

  /** The row's archive posture under the SAME accepted Workspace view: an
   *  unproven view can never claim a row unarchived. A composition that did not
   *  install the Client-root archive observation has no archive capability at
   *  all (the SAME convention as the lifecycle adapter's omitted eligibility
   *  seam); that absence is distinct from an installed observation that can no
   *  longer prove its view. */
  const archiveFactOf = (panel: ActiveRead, sessionId: string): SessionBrowserArchiveFact => {
    if (options.workspaceArchive === undefined) return 'current'
    if (!panel.workspaceBaselineProven) return 'unknown'
    return panel.workspaceArchivedSessionIds.has(sessionId) ? 'archived' : 'current'
  }

  const searchEligibleRows = (
    rows: readonly SessionBrowserRow[],
    filter: SessionBrowserArchiveFilter,
  ): SessionBrowserRow[] =>
    rows.filter(row => classifySessionBrowserRow(row, undefined, undefined, undefined, filter).searchEligible)

  const localResults = (panel: ActiveRead): SessionBrowserSearchResult[] =>
    filterSessionRows(searchEligibleRows(panel.rows, panel.archiveFilter), panel.query)
      .map((row) => ({ row, source: 'Metadata' }))

  const mergeSearchPage = (
    rows: readonly SessionBrowserRow[],
    query: string,
    page: SessionContentSearchPage,
    filter: SessionBrowserArchiveFilter,
  ): SessionBrowserSearchResult[] => {
    const eligible = searchEligibleRows(rows, filter)
    const metadataRows = filterSessionRows(eligible, query)
    const metadataIds = new Set(metadataRows.map((row) => row.id))
    const rowById = new Map(eligible.map((row) => [row.id, row]))
    const contentById = new Map<string, SessionContentSearchItem>()
    for (const item of page.items) {
      if (rowById.has(item.sessionId) && !contentById.has(item.sessionId)) {
        contentById.set(item.sessionId, item)
      }
    }
    const contentFieldsOf = (
      item: SessionContentSearchItem,
    ): Pick<SessionBrowserSearchResult, 'snippet' | 'field' | 'highlights'> => ({
      snippet: item.snippet,
      ...(item.field === undefined ? {} : { field: item.field }),
      ...(item.highlights === undefined ? {} : { highlights: item.highlights }),
    })
    const results: SessionBrowserSearchResult[] = metadataRows.map((row) => {
      const item = contentById.get(row.id)
      return item === undefined
        ? { row, source: 'Metadata' }
        : { row, source: 'Both', ...contentFieldsOf(item) }
    })
    for (const [id, item] of contentById) {
      if (metadataIds.has(id)) continue
      const row = rowById.get(id)
      if (row !== undefined) results.push({ row, source: 'Content', ...contentFieldsOf(item) })
    }
    return results
  }

  const currentSearchResults = (panel: ActiveRead): SessionBrowserSearchResult[] =>
    panel.query === ''
      ? []
      : (panel.searchState === 'ready' || panel.searchState === 'loading') && panel.searchPage !== undefined
        ? mergeSearchPage(panel.rows, panel.query, panel.searchPage, panel.archiveFilter)
        : localResults(panel)

  const archivedChoiceOf = (filter: SessionBrowserArchiveFilter): SessionSearchArchived =>
    filter === 'hide' ? 'exclude' : filter === 'show' ? 'include' : 'only'

  const clearSearchRetry = (panel: ActiveRead): void => {
    if (panel.searchRetryTimer !== undefined) {
      clearTimeout(panel.searchRetryTimer)
      panel.searchRetryTimer = undefined
    }
    panel.searchRetryAttempt = 0
    panel.searchRetryDelayMs = 0
  }

  const clearSearchPaginationAndRetry = (panel: ActiveRead): void => {
    clearSearchRetry(panel)
    panel.searchLoadingMore = false
    panel.searchBaseItems = []
  }

  const resetQueryRequest = (panel: ActiveRead): void => {
    if (panel.queryTimer !== undefined) {
      clearTimeout(panel.queryTimer)
      panel.queryTimer = undefined
    }
    panel.queryController?.abort()
    panel.queryGeneration += 1
    clearSearchPaginationAndRetry(panel)
    panel.queryController = panel.query === '' ? undefined : new AbortController()
  }

  const applyWorkspaceView = (panel: ActiveRead, view: WorkspaceArchiveView): void => {
    const wasProven = panel.workspaceBaselineProven
    const previousCorpus = wasProven
      ? JSON.stringify({
          archived: [...panel.workspaceArchivedSessionIds].sort(),
          members: [...new Set([...panel.workspaceById.values()].flatMap(workspace => workspace.sessionIds))].sort(),
        })
      : undefined
    if (view.state === 'ready') {
      panel.workspaceById = new Map(view.items.map(item => [item.workspaceId, item] as const))
      panel.workspaceOrder = view.items.map(item => item.workspaceId)
      panel.workspaceEnvironmentsById = new Map(view.environmentsById)
      panel.workspaceArchivedSessionIds = view.archivedSessionIds
      panel.workspacePinnedSessionIds = view.pinnedSessionIds
      panel.workspaceBaselineProven = true
      panel.workspaceState = 'ready'
      panel.workspaceError = undefined
    } else {
      // The root observation's `unknown` is never an empty archive universe:
      // membership proof is withdrawn and the flat roster fallback applies.
      panel.workspaceById = new Map()
      panel.workspaceOrder = []
      panel.workspaceEnvironmentsById = new Map()
      panel.workspaceArchivedSessionIds = new Set<string>()
      panel.workspacePinnedSessionIds = []
      panel.workspaceBaselineProven = false
      panel.workspaceState = view.revision === 0 ? 'loading' : 'unavailable'
      panel.workspaceError = panel.workspaceState === 'unavailable' ? 'Workspace membership unavailable' : undefined
    }
    panel.workspaceRevision = Math.max(panel.workspaceRevision, view.revision)
    panel.rows = rowsWithWorkspaceMetadata(panel, panel.rosterRows)
    const isProven = panel.workspaceBaselineProven
    const nextCorpus = isProven
      ? JSON.stringify({
          archived: [...panel.workspaceArchivedSessionIds].sort(),
          members: [...new Set([...panel.workspaceById.values()].flatMap(workspace => workspace.sessionIds))].sort(),
        })
      : undefined
    const corpusChanged = wasProven && isProven && previousCorpus !== nextCorpus
    const proofEstablished = !wasProven && isProven
    const hideOrOnly = panel.archiveFilter !== 'show'
    if (panel.query !== '' && hideOrOnly && (proofEstablished || corpusChanged)) {
      if (panel.listState === 'loading' || panel.listState === 'unavailable' || panel.listState === 'error') {
        acceptSearchResults(panel, currentSearchResults(panel))
        publish(panel)
      } else {
        resetQueryRequest(panel)
        scheduleSearch(panel)
      }
      return
    }
    if (panel.query !== '') acceptSearchResults(panel, currentSearchResults(panel))
    else reconcileInspectorSelection(panel)
    publish(panel)
  }

  const startProjectionBatch = (
    panel: ActiveRead,
    offset: number,
    limit: number,
    generation: number = panel.projectionGeneration,
  ): void => {
    const batch = panel.rosterRows.slice(offset, offset + limit)
    if (batch.length === 0 || !isActive(panel)) return
    const signal = panel.controller.signal
    runOwned('session browser projection batch', async () => {
      if (offset >= FIRST_PROJECTION_BATCH) await scheduler.yield()
      return options.reader.projectionBatch(batch, signal)
    }, {
      diag: options.diag,
      sessionId: options.sessionId,
      isCancellation: () => cancellation(panel),
      onResult: (projections: Map<string, SessionProjectionSummary>) => {
        // A batch read from an older accepted roster must never enrich (or
        // continue against) a newer one: its ids/titles may already be stale.
        if (!isActive(panel) || panel.projectionGeneration !== generation) return
        const enriched = panel.rosterRows.map((row) => {
          const projection = projections.get(row.id)
          if (projection === undefined) return row
          return {
            ...row,
            ...(projection.title === undefined ? {} : { title: projection.title }),
            ...(projection.preset === undefined ? {} : { preset: projection.preset }),
          }
        })
        panel.rosterRows = enriched
        // The ACCEPTED roster is the enriched one: a later raw push merged with
        // the same enrichment is a semantic no-op (no revision, no re-batch).
        panel.rosterSemantics = rosterSemanticsOf(enriched)
        panel.rows = rowsWithWorkspaceMetadata(panel, panel.rosterRows)
        if (panel.query !== '') {
          acceptSearchResults(panel, currentSearchResults(panel))
        }
        publish(panel)
        if (!isActive(panel)) return
        if (offset + batch.length < panel.rows.length) {
          startProjectionBatch(panel, offset + batch.length, PROJECTION_BATCH_SIZE, generation)
        }
      },
      onError: (error) => {
        if (!isActive(panel) || panel.projectionGeneration !== generation) return
        panel.projectionError = safeErrorMessage(error)
        publish(panel)
      },
    })
  }

  const executeSearch = (
    panel: ActiveRead,
    expectedGeneration: number,
    mode: SearchExecutionMode,
  ): void => {
    if (!isActive(panel) || panel.query === '' || panel.queryGeneration !== expectedGeneration) return
    if (panel.queryController === undefined) return
    const run = ++panel.searchRun
    let loadMoreBasePage: SessionContentSearchPage | undefined
    if (mode.kind === 'initial') {
      clearSearchRetry(panel)
      panel.searchLoadingMore = false
      panel.searchBaseItems = []
    } else if (mode.kind === 'load-more') {
      clearSearchRetry(panel)
      loadMoreBasePage = panel.searchPage
      panel.searchBaseItems = mode.before
      panel.searchLoadingMore = true
      panel.searchError = undefined
      publish(panel)
    }
    if (!isActive(panel) || panel.queryGeneration !== expectedGeneration || panel.searchRun !== run) return
    const queryController = panel.queryController
    if (queryController === undefined) return
    const query = panel.query
    const archived = archivedChoiceOf(panel.archiveFilter)
    const signal = AbortSignal.any([panel.controller.signal, queryController.signal])
    const isCurrent = (): boolean => isActive(panel)
      && panel.queryGeneration === expectedGeneration
      && panel.searchRun === run

    const iterate = async (
      requestOptions: SessionContentSearchRequestOptions | undefined,
      onMatches: (items: readonly SessionContentSearchItem[]) => void,
      onDone: (frame: SessionContentSearchDoneFrame) => void,
    ): Promise<void> => {
      const frames = requestOptions === undefined
        ? options.reader.searchStream(query, signal, archived)
        : options.reader.searchStream(query, signal, archived, requestOptions)
      for await (const frame of frames) {
        if (!isCurrent()) return
        if (frame.type === 'matches') {
          onMatches(frame.items)
          if (!isCurrent()) return
          continue
        }
        if (frame.type === 'done') {
          onDone(frame)
          return
        }
        throw new Error('session browser content search forwarded an unknown frame')
      }
      if (!isCurrent()) return
      throw new Error('session browser content search ended without done')
    }

    runOwned('session browser content search', async () => {
      if (!isCurrent()) return
      if (mode.kind === 'initial') {
        const streamed: SessionContentSearchItem[] = []
        const seenIds = new Set<string>()
        const applyMatches = (items: readonly SessionContentSearchItem[]): void => {
          let added = false
          for (const item of items) {
            if (seenIds.has(item.sessionId)) continue
            seenIds.add(item.sessionId)
            streamed.push(item)
            added = true
          }
          if (!added || !isCurrent()) return
          panel.searchPage = { items: [...streamed], hasMore: false, complete: true }
          acceptSearchResults(panel, mergeSearchPage(panel.rows, query, panel.searchPage, panel.archiveFilter))
          publish(panel)
        }
        const applyDone = (frame: SessionContentSearchDoneFrame): void => {
          if (!isCurrent()) return
          if (!frame.available) {
            clearSearchPaginationAndRetry(panel)
            panel.searchPage = undefined
            panel.searchState = 'unavailable'
            panel.hasMore = false
            panel.searchError = undefined
            acceptSearchResults(panel, localResults(panel))
            publish(panel)
            return
          }
          const nextHasMore = frame.hasMore && streamed.length > 0
          panel.searchState = 'ready'
          panel.searchPage = {
            items: [...streamed],
            hasMore: nextHasMore,
            complete: frame.complete,
            ...(frame.progressState === undefined ? {} : { progressState: frame.progressState }),
          }
          panel.hasMore = nextHasMore
          panel.searchError = undefined
          acceptSearchResults(panel, mergeSearchPage(panel.rows, query, panel.searchPage, panel.archiveFilter))
          publish(panel)
          if (!isCurrent()) return
          if (!frame.complete && frame.progressState === 'indexing') {
            scheduleIndexingRetry(panel, expectedGeneration)
          }
        }
        await iterate(undefined, applyMatches, applyDone)
        return
      }
      if (mode.kind === 'load-more') {
        const before = mode.before
        const seenIds = new Set(before.map(item => item.sessionId))
        const added: SessionContentSearchItem[] = []
        const applyMatches = (items: readonly SessionContentSearchItem[]): void => {
          let appended = false
          for (const item of items) {
            if (seenIds.has(item.sessionId)) continue
            seenIds.add(item.sessionId)
            added.push(item)
            appended = true
          }
          if (!appended || !isCurrent()) return
          const previous = loadMoreBasePage
          panel.searchPage = {
            items: [...before, ...added],
            hasMore: previous?.hasMore ?? panel.hasMore,
            complete: previous?.complete ?? true,
            ...(previous?.progressState === undefined ? {} : { progressState: previous.progressState }),
          }
          acceptSearchResults(panel, mergeSearchPage(panel.rows, query, panel.searchPage, panel.archiveFilter))
          publish(panel)
        }
        const applyDone = (frame: SessionContentSearchDoneFrame): void => {
          if (!isCurrent()) return
          if (!frame.available) {
            clearSearchPaginationAndRetry(panel)
            panel.searchPage = undefined
            panel.searchState = 'unavailable'
            panel.hasMore = false
            panel.searchError = undefined
            acceptSearchResults(panel, localResults(panel))
            publish(panel)
            return
          }
          const nextHasMore = frame.hasMore && added.length > 0
          panel.searchState = 'ready'
          panel.searchPage = {
            items: [...before, ...added],
            hasMore: nextHasMore,
            complete: frame.complete,
            ...(frame.progressState === undefined ? {} : { progressState: frame.progressState }),
          }
          panel.hasMore = nextHasMore
          panel.searchLoadingMore = false
          panel.searchError = undefined
          acceptSearchResults(panel, mergeSearchPage(panel.rows, query, panel.searchPage, panel.archiveFilter))
          publish(panel)
          if (!isCurrent()) return
          if (!frame.complete && frame.progressState === 'indexing') {
            scheduleIndexingRetry(panel, expectedGeneration)
          } else {
            clearSearchRetry(panel)
          }
        }
        await iterate({ expanded: true, seen: [...seenIds], continuation: true }, applyMatches, applyDone)
        return
      }
      try {
        const before = mode.before
        const beforeIds = new Set(before.map(item => item.sessionId))
        const existingWindow = (panel.searchPage?.items ?? before)
          .filter(item => !beforeIds.has(item.sessionId))
        const fresh = new Map<string, SessionContentSearchItem>()
        const applyMatches = (items: readonly SessionContentSearchItem[]): void => {
          if (!isCurrent()) return
          for (const item of items) {
            if (beforeIds.has(item.sessionId)) continue
            fresh.set(item.sessionId, item)
          }
        }
        const applyDone = (frame: SessionContentSearchDoneFrame): void => {
          if (!isCurrent()) return
          if (!frame.available) {
            clearSearchRetry(panel)
            return
          }
          const retained: SessionContentSearchItem[] = []
          for (const item of existingWindow) {
            const updated = fresh.get(item.sessionId)
            if (updated === undefined) {
              retained.push(item)
              continue
            }
            retained.push(updated)
            fresh.delete(item.sessionId)
          }
          const windowItems = [...retained, ...fresh.values()]
          const nextHasMore = frame.hasMore && windowItems.length > 0
          panel.searchState = 'ready'
          panel.searchPage = {
            items: [...before, ...windowItems],
            hasMore: nextHasMore,
            complete: frame.complete,
            ...(frame.progressState === undefined ? {} : { progressState: frame.progressState }),
          }
          panel.hasMore = nextHasMore
          panel.searchLoadingMore = false
          panel.searchError = undefined
          acceptSearchResults(panel, mergeSearchPage(panel.rows, query, panel.searchPage, panel.archiveFilter))
          publish(panel)
          if (!isCurrent()) return
          if (!frame.complete && frame.progressState === 'indexing') {
            scheduleIndexingRetry(panel, expectedGeneration)
          } else {
            clearSearchRetry(panel)
          }
        }
        const requestOptions: SessionContentSearchRequestOptions = before.length > 0
          ? { expanded: true, seen: before.map(item => item.sessionId), continuation: true }
          : { continuation: true }
        await iterate(requestOptions, applyMatches, applyDone)
      } catch (error) {
        if (!isCurrent()) return
        clearSearchRetry(panel)
        if (!cancellation(panel)) {
          options.diag.warn('session browser content search refresh', { error: safeErrorMessage(error) })
        }
      }
    }, {
      diag: options.diag,
      sessionId: options.sessionId,
      isCancellation: () => cancellation(panel)
        || queryController.signal.aborted
        || panel.queryGeneration !== expectedGeneration
        || panel.searchRun !== run,
      onError: (error) => {
        if (!isCurrent()) return
        if (mode.kind === 'initial') {
          clearSearchRetry(panel)
          panel.searchPage = undefined
          panel.searchLoadingMore = false
          panel.searchState = 'error'
          panel.hasMore = false
          panel.searchError = safeErrorMessage(error)
          acceptSearchResults(panel, localResults(panel))
          publish(panel)
          return
        }
        if (mode.kind === 'load-more') {
          panel.searchPage = loadMoreBasePage
          panel.searchLoadingMore = false
          panel.searchState = 'ready'
          panel.hasMore = true
          panel.searchError = safeErrorMessage(error)
          acceptSearchResults(
            panel,
            loadMoreBasePage === undefined
              ? localResults(panel)
              : mergeSearchPage(panel.rows, query, loadMoreBasePage, panel.archiveFilter),
          )
          publish(panel)
        }
      },
    })
  }

  const startSearch = (panel: ActiveRead, expectedGeneration: number): void => {
    if (!isActive(panel) || panel.query === '' || panel.queryGeneration !== expectedGeneration) return
    const queryController = panel.queryController
    if (queryController === undefined) return
    panel.queryTimer = undefined
    executeSearch(panel, expectedGeneration, { kind: 'initial' })
  }

  const loadMoreSearch = (panel: ActiveRead): void => {
    if (!isActive(panel)
      || panel.query === ''
      || panel.searchState !== 'ready'
      || !panel.hasMore
      || panel.searchLoadingMore
      || panel.searchPage === undefined
      || panel.listState !== 'ready'
      || panel.queryController === undefined) return
    executeSearch(panel, panel.queryGeneration, { kind: 'load-more', before: panel.searchPage.items })
  }

  const scheduleIndexingRetry = (panel: ActiveRead, expectedGeneration: number): void => {
    if (!isActive(panel) || panel.query === '' || panel.queryGeneration !== expectedGeneration) return
    if (panel.searchRetryTimer !== undefined) return
    if (panel.searchRetryAttempt >= MAX_INDEXING_RETRIES) return
    if (panel.searchState !== 'ready' || panel.searchPage === undefined) return
    const baseMs = options.searchRetryMs ?? DEFAULT_SEARCH_RETRY_MS
    const maxMs = options.searchRetryMaxMs ?? DEFAULT_SEARCH_RETRY_MAX_MS
    const delay = panel.searchRetryAttempt === 0
      ? Math.min(baseMs, maxMs)
      : Math.min(panel.searchRetryDelayMs * 2, maxMs)
    panel.searchRetryAttempt += 1
    panel.searchRetryDelayMs = delay
    panel.searchRetryTimer = setTimeout(() => {
      panel.searchRetryTimer = undefined
      if (!isActive(panel) || panel.query === '' || panel.queryGeneration !== expectedGeneration) return
      if (panel.searchState !== 'ready' || panel.searchPage === undefined) return
      executeSearch(panel, expectedGeneration, { kind: 'indexing-refresh', before: panel.searchBaseItems })
    }, delay)
  }

  const scheduleSearch = (panel: ActiveRead): void => {
    if (panel.query === '') return
    if (panel.queryTimer !== undefined) {
      clearTimeout(panel.queryTimer)
      panel.queryTimer = undefined
    }
    if (panel.listState === 'loading' || panel.listState === 'unavailable' || panel.listState === 'error') return
    const expectedGeneration = panel.queryGeneration
    if (panel.queryController === undefined) return
    // Commit the timer BEFORE the synchronous publication: a re-entrant
    // view/filter/query mutation during publish must be able to abort/clear it.
    panel.queryTimer = setTimeout(() => startSearch(panel, expectedGeneration), CONTENT_SEARCH_DEBOUNCE_MS)
    panel.searchState = 'loading'
    acceptSearchResults(panel, currentSearchResults(panel))
    panel.hasMore = false
    panel.searchError = undefined
    publish(panel)
  }

  const changeQuery = (panel: ActiveRead, rawQuery: string, userInitiated = true): void => {
    if (!isActive(panel)) return
    if (userInitiated) panel.userQueryChanged = true
    const query = sanitizeSessionSearchInput(rawQuery)
    if (query === panel.query) return
    if (panel.queryTimer !== undefined) clearTimeout(panel.queryTimer)
    panel.queryTimer = undefined
    panel.queryController?.abort()
    panel.queryGeneration++
    clearSearchPaginationAndRetry(panel)
    panel.queryController = query === '' ? undefined : new AbortController()
    panel.query = query
    panel.searchState = query === '' || panel.listState === 'unavailable' || panel.listState === 'error'
      ? 'idle'
      : 'loading'
    acceptSearchResults(panel, query === '' ? [] : localResults(panel))
    panel.searchPage = undefined
    panel.hasMore = false
    panel.searchError = undefined
    publish(panel, userInitiated ? undefined : query)
    if (!isActive(panel) || query === '') return
    scheduleSearch(panel)
  }

  const requestResume = (
    panel: ActiveRead,
    intent: SessionBrowserResumeIntent,
    permittedRows: readonly SessionBrowserRow[],
  ): boolean => {
    if (!isActive(panel)
      || intent.currentSessionId !== panel.subject.currentSessionId
      || intent.sessionId === panel.subject.currentSessionId
      || !permittedRows.some((row) => row.id === intent.sessionId)
      || panel.resumePending) return false
    if (options.onResumeIntent === undefined) {
      options.presentation.notify('Session switching is deferred to B1-B.', 'info')
      return false
    }
    panel.resumePending = true
    panel.resumeRequested = true
    // Each accepted intent is its own operation: a failed attempt must clear
    // its pending state and allow a retry; a late older attempt must not settle
    // the newer one.
    const attempt = ++panel.resumeAttempt
    const settle = (outcome: SessionBrowserResumeSettlement): void => {
      if (panel.resumeAttempt !== attempt || panel.resumeSettledAttempt === attempt) return
      panel.resumeSettledAttempt = attempt
      if (!panel.resumeHandleSettled) {
        panel.resumeHandleSettled = true
        panel.resolveResume(outcome)
      }
      if (!panel.disposed) {
        panel.resumePending = false
        publish(panel)
      }
    }
    publish(panel)
    if (!isActive(panel)) return false
    try {
      options.onResumeIntent(intent, panel.scope, settle, () => isActive(panel))
    } catch (error) {
      settle({ kind: 'failed', text: safeErrorMessage(error) })
    }
    return true
  }

  /** The PAINTED roster semantics a list publication must actually change.
   *  Activity (running/pending) is NOT part of it: it travels the incremental
   *  observation channel, so a status update never bumps the roster revision,
   *  restarts projections or re-runs a content search. */
  const rowMetadataSemanticsOf = (row: SessionBrowserRow): string => [
    row.id, row.updatedAt, row.title ?? '', row.preset ?? '', row.presetKnown === true ? '1' : '0', row.cwd ?? '',
    row.formatStatus ?? '', row.parentSession ?? '', row.origin ?? '',
  ].join('\u0000')

  const rosterMetadataSemanticsOf = (rows: readonly SessionBrowserRow[]): string => rows
    .filter((row) => (row.origin !== 'subagent' && row.origin !== 'side'))
    .map(rowMetadataSemanticsOf)
    .join('\u0001')

  const rosterSemanticsOf = (rows: readonly SessionBrowserRow[]): string => rows
    .filter((row) => (row.origin !== 'subagent' && row.origin !== 'side'))
    .map((row) => `${rowMetadataSemanticsOf(row)}\u0000${row.blank === undefined ? 'unknown' : row.blank ? 'true' : 'false'}`)
    .join('\u0001')

  /** Accept ONE official roster as this panel's ONLY listing: the subagent
   *  children never enter it and a SEMANTIC change advances the revision.
   *  `changed` tells the caller whether anything painted actually moved, so an
   *  unchanged official notification never restarts projections or search. */
  const acceptRoster = (
    panel: ActiveRead,
    listed: readonly SessionBrowserRow[],
  ): { readonly listedRows: readonly SessionBrowserRow[]; readonly changed: boolean; readonly metadataChanged: boolean } => {
    // The official push row carries identity/running/cwd, but its projection
    // enrichment may be absent. Keep the accepted enriched title/preset for an
    // unchanged id: a status-only notification must never erase a label the
    // projection batch already proved.
    const accepted = new Map(panel.rosterRows.map((row) => [row.id, row]))
    const listedRows = listed.map((row): SessionBrowserRow => {
      const kept = accepted.get(row.id)
      if (kept === undefined) return { ...row }
      return {
        ...row,
        ...(row.title === undefined && kept.title !== undefined ? { title: kept.title } : {}),
        // A raw row with a READABLE preset projection is authoritative even when
        // it omits the value (a known "none"); only an unmeasured row inherits
        // the accepted enrichment.
        ...(row.preset === undefined && row.presetKnown !== true && kept.preset !== undefined
          ? { preset: kept.preset }
          : {}),
      }
    })
    const semantics = rosterSemanticsOf(listedRows)
    // The FIRST accepted roster is always a real revision, including a truly
    // empty one (which must reach the distinct `empty` list state).
    const changed = panel.listRevision === 0 || semantics !== panel.rosterSemantics
    const metadataChanged = panel.listRevision === 0
      || rosterMetadataSemanticsOf(listedRows) !== rosterMetadataSemanticsOf(panel.rosterRows)
    panel.rosterSemantics = semantics
    panel.rosterRows = listedRows.filter((row) => (row.origin !== 'subagent' && row.origin !== 'side'))
    panel.rows = rowsWithWorkspaceMetadata(panel, panel.rosterRows)
    panel.listState = panel.rows.length === 0 ? 'empty' : 'ready'
    panel.listError = undefined
    panel.refreshError = undefined
    if (!changed) return { listedRows, changed, metadataChanged }
    panel.listRevision += 1
    if (metadataChanged) panel.projectionGeneration += 1
    // Re-derive from the CURRENT rows and accepted Host page. A blank-only
    // change prunes metadata/content hits without another search or projection.
    if (panel.query !== '') acceptSearchResults(panel, currentSearchResults(panel))
    // A removed target can never keep a selected exact read alive. Clear it at
    // THIS acceptance boundary BEFORE the Activity observation can synchronously
    // publish, never waiting for the presenter's next frame.
    reconcileInspectorSelection(panel)
    // Commit the new roster identity/epochs on the ONE Activity observation
    // BEFORE the presenter is notified; the observation publishes its
    // provisional running facts synchronously inside this call.
    panel.activityHandle?.setRoster(panel.rosterRows, panel.listRevision, panel.subject.currentSessionId)
    // Direct root unread has no list stream of its own. Prune ONLY after this
    // acceptance boundary has committed the revision, selection reconciliation
    // and Activity roster: the root's synchronous notification must observe the
    // coherent new cut, not a half-accepted one.
    options.sessionBrowserStatus?.acceptRoster(panel.rosterRows)
    return { listedRows, changed, metadataChanged }
  }

  /** Re-arm the ONE pull-refresh timer. Only a COMPLETED read re-arms it, so
   *  two roster reads never overlap; a retired panel never re-arms.
   *
   *  The cadence is PULL-ONLY: a reader with the observable list face is pushed
   *  by the official Client list and must never poll (no renderer network
   *  branch chooses this — the capability does). */
  const scheduleRefresh = (panel: ActiveRead): void => {
    if (options.autoRefreshMs === undefined || options.reader.observableList !== undefined) return
    if (panel.disposed || panel.controller.signal.aborted) return
    if (panel.refreshTimer !== undefined) return
    panel.refreshTimer = setTimeout(() => {
      panel.refreshTimer = undefined
      startRefresh(panel)
    }, options.autoRefreshMs)
  }

  /** Request ONE authoritative read after a dispatched title write. If the
   *  ordinary refresh is in flight, remember ONE trailing intent; the current
   *  read's completion starts it (never a second parallel read). */
  const requestPostMutationRefresh = (panel: ActiveRead): void => {
    if (!isActive(panel)) return
    if (panel.refreshing || panel.listState === 'loading') {
      panel.postMutationRefreshPending = true
      return
    }
    startRefresh(panel)
  }

  const flushPostMutationRefresh = (panel: ActiveRead): void => {
    if (!isActive(panel) || !panel.postMutationRefreshPending) return
    panel.postMutationRefreshPending = false
    if (!panel.refreshing && panel.listState !== 'loading') startRefresh(panel)
  }

  /** ONE explicit background roster refresh through the SAME reader/owner
   *  (the pull cadence and the explicit `refresh()` request). It never re-runs
   *  the direct match, never resolves a settlement, never rewrites the user's
   *  editor text and never resumes a Session. */
  const startRefresh = (panel: ActiveRead): void => {
    if (!isActive(panel) || panel.refreshing || panel.listState === 'loading') return
    panel.refreshing = true
    refreshScheduleCatalog(panel)
    const revisionAtStart = panel.listRevision
    runOwned('session browser list refresh', () => options.reader.list(panel.subject.currentSessionId, panel.controller.signal), {
      diag: options.diag,
      sessionId: options.sessionId,
      isCancellation: () => cancellation(panel),
      onResult: (listed) => {
        panel.refreshing = false
        if (!isActive(panel)) return
        if (listed === undefined) {
          // A failed refresh NEVER empties the roster it already proved. The
          // nonfatal freshness fact is painted beside the last good list.
          panel.refreshError = 'session persistence unavailable'
          publish(panel)
          scheduleRefresh(panel)
          flushPostMutationRefresh(panel)
          return
        }
        const { changed, metadataChanged } = acceptRoster(panel, listed as readonly SessionBrowserRow[])
        publish(panel)
        if (!isActive(panel)) return
        if (metadataChanged) {
          // A real metadata delta owns its ONE enrichment/search chain.
          applyRosterChange(panel, true)
        } else if (!changed && panel.listRevision === revisionAtStart) {
          // An unchanged explicit/pull refresh still re-reads the accepted
          // metadata: the raw list can be unchanged while a projection (a
          // preset selected by another Client) moved. It retires any unfinished
          // older chain first, so exactly ONE writer owns this generation. When
          // a pushed semantic acceptance already enriched this window, the
          // refresh completion does not restart an identical chain.
          panel.projectionGeneration += 1
          startProjectionBatch(panel, 0, FIRST_PROJECTION_BATCH)
        }
        scheduleRefresh(panel)
        flushPostMutationRefresh(panel)
      },
      onError: (error) => {
        panel.refreshing = false
        if (!isActive(panel)) return
        panel.refreshError = safeErrorMessage(error)
        publish(panel)
        scheduleRefresh(panel)
        flushPostMutationRefresh(panel)
      },
    })
  }

  /** The ONE post-accept work a METADATA roster change triggers: enriched
   *  labels and the content search of the current query generation. A
   *  blank-only visibility change does none of it. */
  const applyRosterChange = (panel: ActiveRead, metadataChanged: boolean): void => {
    if (!metadataChanged || !isActive(panel)) return
    startProjectionBatch(panel, 0, FIRST_PROJECTION_BATCH)
    if (panel.query !== '' && panel.queryController !== undefined && panel.searchState === 'ready') {
      resetQueryRequest(panel)
      startSearch(panel, panel.queryGeneration)
    }
  }

  /** Start the ONE per-open incremental Activity observation. It is created at
   *  open (before the first roster) so the observation subscribes to its
   *  official sources exactly once; every accepted roster is committed through
   *  `setRoster` and each measured row arrives as its own publication. */
  const startActivityObservation = (panel: ActiveRead): void => {
    const facts = options.sessionWorkspaceFacts
    if (facts === undefined || panel.activityHandle !== undefined) return
    const handle = facts.observeActivity(panel.controller.signal)
    panel.activityHandle = handle
    panel.activityUnsubscribe = handle.subscribe(() => { onActivityChanged(panel) })
    if (panel.listRevision > 0) {
      handle.setRoster(panel.rosterRows, panel.listRevision, panel.subject.currentSessionId)
    }
  }

  /** One Activity publication from the observation: accepted only while it was
   *  measured on THIS panel's accepted roster. The presenter sees the
   *  observation's OWN revision, never a relabelled roster revision. */
  const onActivityChanged = (panel: ActiveRead): void => {
    if (!isActive(panel)) return
    const snapshot = panel.activityHandle?.getSnapshot()
    if (snapshot === undefined || snapshot.rosterRevision !== panel.listRevision) return
    panel.activitySnapshot = snapshot
    if (panel.publicationDepth === 0) publish(panel)
  }

  /** ONE Client-local view-option change. Group/Sort are pure display
   *  derivations: the accepted rows/metadata/activity/workspace cut is already
   *  sufficient, so they only republish the SAME snapshot with the new values
   *  (no list/search/projection/Host read and no query-generation change). An
   *  Archive change keeps its existing re-projection: the accepted search
   *  results and the selected Inspector are re-validated under the new corpus.
   */
  const applyViewChange = (panel: ActiveRead): void => {
    if (!isActive(panel)) return
    const view = options.sessionBrowserView
    if (view === undefined) return
    const nextGroup = view.groupMode()
    const nextSort = view.sortMode()
    const nextArchive = view.filter()
    const archiveChanged = nextArchive !== panel.archiveFilter
    const displayChanged = archiveChanged
      || nextGroup !== panel.groupMode
      || nextSort !== panel.sortMode
    if (!displayChanged) return
    panel.groupMode = nextGroup
    panel.sortMode = nextSort
    panel.archiveFilter = nextArchive
    if (!archiveChanged) {
      publish(panel)
      return
    }
    panel.rows = rowsWithWorkspaceMetadata(panel, panel.rosterRows)
    if (panel.query === '') {
      reconcileInspectorSelection(panel)
      publish(panel)
      return
    }
    if (options.workspaceArchive !== undefined
      && !panel.workspaceBaselineProven
      && nextArchive === 'hide') {
      // Under unknown local archive membership every row is locally eligible
      // for Hide, so a page fetched for Only/Show must not leak archived Host
      // hits before the fresh exclude request settles.
      panel.searchPage = undefined
    }
    resetQueryRequest(panel)
    if (panel.listState === 'loading' || panel.listState === 'unavailable' || panel.listState === 'error') {
      acceptSearchResults(panel, currentSearchResults(panel))
      publish(panel)
      return
    }
    scheduleSearch(panel)
  }

  const startWorkspaceObservation = (panel: ActiveRead): void => {
    const archive = options.workspaceArchive
    if (archive === undefined || panel.workspaceArchiveUnsubscribe !== undefined) return
    applyWorkspaceView(panel, archive.snapshot())
    panel.workspaceArchiveUnsubscribe = archive.subscribe(() => {
      if (panel.disposed || panel.controller.signal.aborted) return
      applyWorkspaceView(panel, archive.snapshot())
    })
  }

  const refreshAnswerEligibility = (panel: ActiveRead): void => {
    if (!isActive(panel)) return
    const read = options.forwardedAnswerEligibility
    panel.answerEligibility = read === undefined ? undefined : [...read()]
    // The answer gate repaints in THIS frame (the classification is a fact, not
    // a deferred animation); eligibility never triggers Activity or roster IO.
    if (panel.publicationDepth === 0) publish(panel)
  }

  /** One ready official roster from either list path. `initial` is the open's
   *  ONE one-shot pass (CLI direct match / fallback query / settlement); later
   *  push or pull publications only apply the incremental work. */
  const acceptReadyRoster = (
    panel: ActiveRead,
    listed: readonly SessionBrowserRow[],
  ): void => {
    // The FIRST ready acceptance — from the initial read OR a push — owns the
    // one-shot direct match, settlement and the initial projection chain. A
    // later arrival of the same snapshot (the initial read settling after a
    // ready notification arrived first) only re-accepts enrichment.
    const firstAcceptance = panel.listRevision === 0
    const { listedRows, metadataChanged } = acceptRoster(panel, listed)
    if (!firstAcceptance) {
      publish(panel)
      if (!isActive(panel)) return
      applyRosterChange(panel, metadataChanged)
      return
    }
    const directMatch = panel.openOptions.directMatch
    if (directMatch !== undefined && listedRows.length === 0) {
      // An EMPTY roster only proves "no readable sessions": the official
      // listing publishes a Session from its header only, so a store whose
      // logs the reader refuses is indistinguishable here. Never claim
      // there are no persisted Sessions (the S2 limited contract).
      publish(panel)
      panel.settle({ kind: 'refused', text: 'No readable sessions' })
      return
    }
    // Native TSP direct matching is limited to visible main-session rows,
    // and an explicit Browser query edit supersedes the typed argument.
    const match = directMatch === undefined || panel.userQueryChanged
      ? undefined
      : directMatch.find(panel.rows, directMatch.query)
    if (match !== undefined) {
      if (match.id === panel.subject.currentSessionId) {
        panel.settle({ kind: 'refused', text: 'already on this session' })
        retire(panel, true)
        return
      }
      const accepted = requestResume(panel, {
        sessionId: match.id,
        currentSessionId: panel.subject.currentSessionId,
        source: 'direct',
      }, panel.rows)
      if (accepted) {
        panel.settle({ kind: 'matched', sessionId: match.id })
        retire(panel, true)
      } else {
        panel.settle({ kind: 'cancelled' })
      }
      return
    }
    const fallbackQuery = directMatch?.query ?? panel.openOptions.initialQuery
    if (fallbackQuery !== undefined && !panel.userQueryChanged) {
      const previousQuery = panel.query
      changeQuery(panel, fallbackQuery, false)
      if (panel.query === previousQuery) {
        publish(panel, sanitizeSessionSearchInput(fallbackQuery))
      }
    } else {
      publish(panel)
      if (panel.query !== '') scheduleSearch(panel)
    }
    panel.settle({ kind: 'ready' })
    if (!isActive(panel)) return
    startProjectionBatch(panel, 0, FIRST_PROJECTION_BATCH)
    scheduleRefresh(panel)
  }

  /** The push-driven list path: subscribe FIRST, then read the synchronous
   *  official snapshot (after the shared input-first turn) so an arrival
   *  between the two can never be lost. No official refresh request is issued:
   *  the Client Session Manager owns list arrival. */
  const startObservableList = (panel: ActiveRead, observable: SessionReaderObservableList): void => {
    // Input-first acceptance: a subscription notification before the initial
    // event-loop turn is not applied (the latest snapshot is taken after the
    // turn instead), so the loading frame and focus boundary are painted
    // before any typed direct match/Resume or roster paint can run.
    let inputTurnPassed = false
    panel.listSubscription = observable.subscribe(() => {
      if (!inputTurnPassed) return
      applyObservableList(panel, observable.getSnapshot(), false)
    })
    runOwned('session browser list', async () => {
      // The presented panel gets one REAL event-loop turn (not a microtask):
      // its loading frame must be painted and focused before any Host read can
      // settle into it (the shared input-first ordering for both renderers).
      await scheduler.yield()
      if (cancellation(panel)) throw cancellationError('session browser list cancelled')
      // Commit the gate and take/apply the LATEST official snapshot in this
      // same owner continuation: no captured DTO can be overtaken by a newer
      // publication between an async resolution and an onResult callback.
      inputTurnPassed = true
      applyObservableList(panel, observable.getSnapshot(), true)
    }, {
      diag: options.diag,
      sessionId: options.sessionId,
      isCancellation: () => cancellation(panel),
      onResult: () => {},
      onError: (error) => { applyListError(panel, error) },
    })
  }

  /** Apply ONE observable list snapshot. `loading` keeps the loading frame (the
   *  official arrival is already subscribed); `unavailable` keeps a last-known
   *  roster as metadata and never claims an empty Session universe. */
  const applyObservableList = (
    panel: ActiveRead,
    snapshot: SessionReaderListSnapshot,
    initial: boolean,
  ): void => {
    if (!isActive(panel)) return
    if (snapshot.availability === 'loading') return
    if (snapshot.availability === 'unavailable') {
      if (panel.listRevision === 0) {
        resetQueryRequest(panel)
        panel.listState = 'unavailable'
        panel.rows = []
        panel.searchState = 'idle'
        acceptSearchResults(panel, [])
        panel.searchPage = undefined
        panel.hasMore = false
        panel.searchError = undefined
        clearInspector(panel, false)
        publish(panel)
        if (initial) panel.settle({ kind: 'refused', text: 'session persistence unavailable' })
        return
      }
      // The last accepted roster stays listed as latest-known metadata; the
      // nonfatal freshness fact is painted beside it.
      panel.refreshError = 'session persistence unavailable'
      publish(panel)
      return
    }
    acceptReadyRoster(panel, snapshot.rows as readonly SessionBrowserRow[])
  }

  const applyListError = (panel: ActiveRead, error: unknown): void => {
    if (!isActive(panel)) return
    const message = safeErrorMessage(error)
    panel.listState = 'error'
    panel.listError = message
    panel.rows = []
    resetQueryRequest(panel)
    panel.searchState = 'idle'
    acceptSearchResults(panel, [])
    panel.searchPage = undefined
    panel.hasMore = false
    panel.searchError = undefined
    clearInspector(panel, false)
    publish(panel)
    panel.settle({ kind: 'refused', text: message })
    scheduleRefresh(panel)
  }

  /** The pull-only list path (Direct): the reader's own local listing, on the
   *  existing cadence. */
  const startPullList = (panel: ActiveRead): void => {
    if (!isActive(panel)) return
    runOwned('session browser list', async () => {
      // The presented panel gets one REAL event-loop turn (not a microtask):
      // its loading frame must be painted and focused before any Host read can
      // settle into it (the shared input-first ordering for both renderers).
      await scheduler.yield()
      if (cancellation(panel)) throw cancellationError('session browser list cancelled')
      return options.reader.list(panel.subject.currentSessionId, panel.controller.signal)
    }, {
      diag: options.diag,
      sessionId: options.sessionId,
      isCancellation: () => cancellation(panel),
      onResult: (listed) => {
        if (!isActive(panel)) return
        if (listed === undefined) {
          resetQueryRequest(panel)
          panel.listState = 'unavailable'
          panel.rows = []
          panel.searchState = 'idle'
          acceptSearchResults(panel, [])
          panel.searchPage = undefined
          panel.hasMore = false
          panel.searchError = undefined
          clearInspector(panel, false)
          publish(panel)
          panel.settle({ kind: 'refused', text: 'session persistence unavailable' })
          // The fullscreen Workspace stays mounted on a refused first read: the
          // ONE refresh generation keeps trying instead of freezing the panel
          // on a transient Host outage.
          scheduleRefresh(panel)
          return
        }
        acceptReadyRoster(panel, listed as readonly SessionBrowserRow[])
      },
      onError: (error) => { applyListError(panel, error) },
    })
  }

  const startList = (panel: ActiveRead): void => {
    if (!isActive(panel)) return
    const observable = options.reader.observableList
    if (observable === undefined) startPullList(panel)
    else startObservableList(panel, observable)
  }

  return {
    open(openOptions = {}) {
      if (disposed) throw new Error('the Session Browser read owner is disposed')
      if (active !== undefined) retire(active, true)
      const captured = options.captureSubject()
      let resolveSettlement!: (result: SessionBrowserReadSettlement) => void
      let settlementResolved = false
      const settlement = new Promise<SessionBrowserReadSettlement>((resolve) => { resolveSettlement = resolve })
      let resolveResume!: (outcome: SessionBrowserResumeSettlement) => void
      const resumeSettlement = new Promise<SessionBrowserResumeSettlement>((resolve) => { resolveResume = resolve })
      const settle = (result: SessionBrowserReadSettlement): void => {
        if (settlementResolved) return
        settlementResolved = true
        resolveSettlement(result)
      }
      const panel: ActiveRead = {
        subject: captured.subject,
        scope: captured.scope,
        controller: new AbortController(),
        openOptions,
        settlement,
        settle,
        handle: undefined,
        disposed: false,
        rosterRows: [],
        rows: [],
        workspaceById: new Map(),
        workspaceOrder: [],
        workspaceEnvironmentsById: new Map(),
        workspaceArchivedSessionIds: new Set<string>(),
        workspacePinnedSessionIds: [],
        workspaceBaselineProven: false,
        workspaceState: 'loading',
        workspaceRevision: 0,
        workspaceError: undefined,
        workspaceArchiveUnsubscribe: undefined,
        archiveFilter: options.sessionBrowserView?.filter() ?? 'hide',
        groupMode: options.sessionBrowserView?.groupMode() ?? 'workspace',
        sortMode: options.sessionBrowserView?.sortMode() ?? 'activity',
        viewUnsubscribe: undefined,
        rosterSemantics: '',
        activityHandle: undefined,
        activityUnsubscribe: undefined,
        activitySnapshot: undefined,
        statusSnapshot: undefined,
        statusUnsubscribe: undefined,
        scheduleAbort: undefined,
        scheduleGeneration: 0,
        scheduleUnsubscribe: undefined,
        scheduleSettled: false,
        lastScheduledSessionIds: EMPTY_SCHEDULED_SESSION_IDS,
        listSubscription: undefined,
        answerEligibility: undefined,
        eligibilitySubscription: undefined,
        publicationDepth: 0,
        listState: 'loading',
        listError: undefined,
        listRevision: 0,
        projectionGeneration: 0,
        refreshError: undefined,
        refreshTimer: undefined,
        refreshing: false,
        postMutationRefreshPending: false,
        projectionError: undefined,
        query: '',
        userQueryChanged: false,
        queryGeneration: 0,
        searchRun: 0,
        queryController: undefined,
        queryTimer: undefined,
        searchState: 'idle',
        searchResults: [],
        searchPage: undefined,
        searchLoadingMore: false,
        searchRetryTimer: undefined,
        searchRetryAttempt: 0,
        searchRetryDelayMs: 0,
        searchBaseItems: [],
        searchError: undefined,
        hasMore: false,
        resumePending: false,
        resumeSettlement,
        resolveResume,
        resumeRequested: false,
        resumeAttempt: 0,
        resumeSettledAttempt: 0,
        resumeHandleSettled: false,
        inspectorId: undefined,
        inspectorOrigin: undefined,
        inspectorSource: undefined,
        inspectorSnapshot: undefined,
        inspectorSourceEpoch: 0,
        inspectorRequestEpoch: 0,
        inspectorRequestController: undefined,
        inspectorTimer: undefined,
        inspectorDirty: false,
        inspectorDue: false,
        inspectorPublishScheduled: false,
        worktreeCleanupToken: 0,
        worktreeCleanupKey: undefined,
        worktreeCleanupSnapshot: undefined,
        worktreeCleanupUnsubscribe: undefined,
        worktreeCleanupCapabilityIncarnation: 0,
      }
      active = panel
      let presentationHandle: SessionBrowserPanelHandle
      try {
        presentationHandle = options.presentation.open({
          subject: panel.subject,
          ...(openOptions.initialDirectoryChooser ? { initialDirectoryChooser: true } : {}),
          ...(openOptions.initialDirectoryEntry ? { initialDirectoryEntry: true } : {}),
          ...(openOptions.initialDirectoryPath === undefined ? {} : { initialDirectoryPath: openOptions.initialDirectoryPath }),
          onQueryChange: (query) => changeQuery(panel, query),
          onLoadMoreSearch: () => loadMoreSearch(panel),
          onUseDirectory: options.onUseDirectory,
          onNewSession: options.onWorkspaceNewSession === undefined
            ? undefined
            : (workspaceId, settle) => options.onWorkspaceNewSession?.(workspaceId, () => retire(panel, true), settle),
          // The capability crosses the seam only when the composing owner really
          // has one: an always-present closure would make an unsupported Add
          // action look enabled.
          onAddDirectory: options.onAddDirectory === undefined
            ? undefined
            : (path, settle, addOptions) => options.onAddDirectory?.(path, settle, addOptions),
          // The Host browse capability keeps its optionality: the presentation
          // receives the SAME function only when this composition has one.
          ...(options.onListDirectory === undefined ? {} : { onListDirectory: options.onListDirectory }),
          // SB-3: the ONE archive/clipboard/view owners cross ONLY when this
          // composition really installed them; a missing owner paints no action.
          ...(options.onArchiveSession === undefined ? {} : { onArchiveSession: options.onArchiveSession }),
          ...(options.archiveCurrentSupported === undefined ? {} : { archiveCurrentSupported: options.archiveCurrentSupported }),
          ...(options.onConfirmArchiveStop === undefined ? {} : { onConfirmArchiveStop: options.onConfirmArchiveStop }),
          ...(options.onUnarchiveSession === undefined ? {} : { onUnarchiveSession: options.onUnarchiveSession }),
          ...(options.onPinSession === undefined ? {} : { onPinSession: options.onPinSession }),
          ...(options.onRenameAdmission === undefined ? {} : {
            onRenameAdmission: (target: SessionRenameTarget): SessionBrowserRenameAdmission => {
              if (!isActive(panel)) return { kind: 'stale' }
              const admission = options.onRenameAdmission!(target)
              if (admission.kind !== 'editable') return admission
              const row = targetRowOf(panel, target)
              if (row === undefined) return { kind: 'stale' }
              const title = exactRenameTitleOf(panel, target)
              if (title === undefined) {
                return { kind: 'unavailable', notice: SESSION_RENAME_TITLE_UNAVAILABLE_NOTICE }
              }
              renameWitnesses.set(admission.intent, {
                panel,
                target,
                listRevision: panel.listRevision,
                query: panel.query,
                formatStatus: row.formatStatus,
                archive: row.archive,
              })
              return { kind: 'editable', intent: admission.intent, title }
            },
          }),
          ...(options.onRenameSession === undefined ? {} : {
            onRenameSession: async (
              intent: SessionRenameIntent,
              rawTitle: string,
              liveSeat?: () => boolean,
            ): Promise<SessionRenameActionOutcome> => {
              const witness = renameWitnesses.get(intent)
              if (witness === undefined || !isActive(panel)) return { kind: 'stale' }
              // The immediate pre-await guard also proves the original roster/
              // query generation. The LATER live predicate below deliberately
              // follows the exact target row/title, not an unrelated coalesced
              // title refresh that happened while the official ready was open.
              if (panel.listRevision !== witness.listRevision || panel.query !== witness.query) return { kind: 'stale' }
              if (!renameReadLive(panel, witness)) return { kind: 'stale' }
              const liveAdmission = (): boolean =>
                (liveSeat === undefined || liveSeat()) && renameReadLive(panel, witness)
              if (!liveAdmission()) return { kind: 'stale' }
              const outcome = await options.onRenameSession!(
                intent,
                rawTitle,
                liveAdmission,
                panel.controller.signal,
              )
              if (outcome.kind === 'renamed'
                || outcome.kind === 'indeterminate'
                || outcome.kind === 'committed-with-cleanup-issue') {
                requestPostMutationRefresh(panel)
              }
              return outcome
            },
          }),
          ...(options.onForkSession === undefined ? {} : {
            onForkSession: async (
              target: SessionForkTarget,
              liveSeat?: () => boolean,
            ): Promise<SessionForkActionOutcome> => {
              if (!isActive(panel)) return { kind: 'stale' }
              // The gesture's accepted query is the only captured field: the
              // live proof reuses the SAME accepted-row lookup and never
              // requires an unchanged revision/metadata/title snapshot.
              const gestureQuery = panel.query
              const liveAdmission = (): boolean => {
                if (!isActive(panel)) return false
                if (panel.query !== gestureQuery) return false
                if (liveSeat !== undefined && !liveSeat()) return false
                const row = targetRowOf(panel, target)
                return row !== undefined && row.formatStatus !== 'migration-required'
              }
              if (!liveAdmission()) return { kind: 'stale' }
              const outcome = await options.onForkSession!(target, liveAdmission)
              // A published or possibly-published child needs the ONE
              // authoritative roster reconciliation; a refusal/dispatch-less
              // outcome starts none.
              if (outcome.kind === 'forked'
                || outcome.kind === 'published-with-error'
                || outcome.kind === 'indeterminate') {
                requestPostMutationRefresh(panel)
              }
              return outcome
            },
          }),
          ...(options.onUnpinSession === undefined ? {} : { onUnpinSession: options.onUnpinSession }),
          ...(options.onCopySessionId === undefined ? {} : { onCopySessionId: options.onCopySessionId }),
          ...(options.onRenameWorkspace === undefined ? {} : {
            onRenameWorkspace: async (target, rawTitle, liveSeat) => {
              const live = (): boolean => isActive(panel) && (liveSeat === undefined || liveSeat())
              if (!live()) return { kind: 'stale' }
              return await options.onRenameWorkspace!(target, rawTitle, live)
            },
          }),
          ...(options.onMoveWorkspace === undefined ? {} : {
            onMoveWorkspace: async (target, direction, liveSeat) => {
              const liveAdmission = (): boolean => isActive(panel) && (liveSeat === undefined || liveSeat())
              if (!liveAdmission()) return { kind: 'stale' }
              return await options.onMoveWorkspace!(target, direction, liveAdmission)
            },
          }),
          ...(options.onRemoveWorkspace === undefined ? {} : {
            onRemoveWorkspace: async (target, liveSeat) => {
              const live = (): boolean => isActive(panel) && (liveSeat === undefined || liveSeat())
              if (!live()) return { kind: 'stale' }
              return await options.onRemoveWorkspace!(target, live)
            },
          }),
          ...(options.onArchiveAllWorkspaceSessions === undefined ? {} : {
            onArchiveAllWorkspaceSessions: async (target, liveSeat) => {
              const live = (): boolean => isActive(panel) && (liveSeat === undefined || liveSeat())
              if (!live()) return { kind: 'stale' }
              return await options.onArchiveAllWorkspaceSessions!(target, live)
            },
          }),
          ...(options.workspaceMoveAnchor === undefined ? {} : { workspaceMoveAnchor: options.workspaceMoveAnchor }),
          ...(options.workspaceOrderPosition === undefined ? {} : { workspaceOrderPosition: options.workspaceOrderPosition }),
          ...(options.onUpdateWorkspaceEnvironment === undefined ? {} : {
            onUpdateWorkspaceEnvironment: async (target, environmentId, resources, liveSeat) => {
              const live = (): boolean => isActive(panel) && (liveSeat === undefined || liveSeat())
              if (!live()) return { kind: 'stale' }
              return await options.onUpdateWorkspaceEnvironment!(target, environmentId, resources, live)
            },
          }),
          ...(options.onCheckWorkspaceEnvironmentResources === undefined ? {} : {
            onCheckWorkspaceEnvironmentResources: (resources, signal) => {
              if (!isActive(panel)) {
                return Promise.resolve({ kind: 'unavailable', message: 'Workspace folder check unavailable' } as const)
              }
              const merged = signal === undefined
                ? panel.controller.signal
                : AbortSignal.any([panel.controller.signal, signal])
              return options.onCheckWorkspaceEnvironmentResources!(resources, merged)
            },
          }),
          ...(options.sessionBrowserView === undefined
            ? {}
            : { onSetViewOption: (option: SessionBrowserViewOption) => options.sessionBrowserView!.setOption(option) }),
          onResumeIntent: (intent) => {
            if (intent.source === 'direct') return
            requestResume(panel, intent, [
              ...browseEligibleRows(panel),
              ...panel.searchResults.map(result => result.row),
            ])
          },
          onInspectorSelection: (sessionId) => { reportInspectorSelection(panel, sessionId) },
          onClose: () => retire(panel, false),
        })
      } catch (error) {
        // A presenter that refuses to open (the PiTUI fullscreen lease is held
        // by a blocking modal, another workspace or a transition freeze) must
        // not leave a hidden, still-active read generation behind. Retire this
        // panel WITHOUT closing a presenter that never opened, start no list
        // and re-throw the real refusal to the command that owns the result.
        retire(panel, false)
        throw error
      }
      panel.handle = presentationHandle
      const handle: SessionBrowserReadHandle = { settlement, resumeSettlement, close: () => retire(panel, true) }
      if (!isActive(panel)) {
        if (!presentationHandle.isDisposed()) presentationHandle.close()
        return handle
      }
      // A presenter may legitimately REFUSE this panel: the renderer's own
      // four-way presenter exclusivity returns an inert, already-disposed
      // handle when a newer presenter won a reentrant open. This owner must
      // then retire ITS panel and start NO read — a hidden listing behind an
      // inert presentation is a read for a surface nobody can see.
      if (presentationHandle.isDisposed()) {
        retire(panel, false)
        return handle
      }
      const rootStatus = options.sessionBrowserStatus
      if (rootStatus !== undefined) {
        panel.statusSnapshot = rootStatus.getSnapshot()
        panel.statusUnsubscribe = rootStatus.subscribe(() => {
          if (panel.disposed || panel.controller.signal.aborted) return
          if (panel.publicationDepth === 0) publish(panel)
        })
      }
      startScheduleObservation(panel)
      publish(panel)
      if (!isActive(panel)) return handle
      // An explicit initial query is the OPENING input, not a list-settlement
      // effect: the search editor must be live (and editable) before any Host
      // roster read settles. The one-shot seed is still skipped after a real
      // user edit, and the list-settled fallback remains the direct-match path.
      if (openOptions.initialQuery !== undefined && openOptions.initialQuery !== '') {
        publish(panel, openOptions.initialQuery)
      }
      startWorkspaceObservation(panel)
      if (options.sessionBrowserView !== undefined) {
        panel.viewUnsubscribe = options.sessionBrowserView.subscribe(() => {
          applyViewChange(panel)
        })
      }
      // Subscribe before the first read so an eligibility change cannot land in
      // the gap between a cached view and its subscription.
      const subscribeEligibility = options.subscribeForwardedAnswerEligibility
      if (subscribeEligibility !== undefined) {
        panel.eligibilitySubscription = subscribeEligibility(() => refreshAnswerEligibility(panel))
      }
      panel.answerEligibility = options.forwardedAnswerEligibility === undefined
        ? undefined
        : [...options.forwardedAnswerEligibility()]
      // The ONE incremental Activity observation exists for the whole panel
      // lifetime; the first roster commit follows in the list path.
      startActivityObservation(panel)
      startList(panel)
      return handle
    },
    refresh() {
      if (active === undefined || !isActive(active)) return
      if (active.refreshTimer !== undefined) {
        clearTimeout(active.refreshTimer)
        active.refreshTimer = undefined
      }
      active.activityHandle?.refresh?.()
      startRefresh(active)
    },
    dispose() {
      if (disposed) return
      disposed = true
      if (active !== undefined) retire(active, true)
    },
  }
}
