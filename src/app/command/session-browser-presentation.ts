/** Internal read-only Session Browser contract shared by the app read owner and TSP presenter. */
import type {
  SessionContentSearchField,
  SessionContentSearchHighlightSpan,
  SessionContentSearchProgressState,
  SessionSummary,
} from '../../runtime/session-reader-port.ts'
import type {
  SessionActivityFact,
  SessionInspectorData,
  SessionWorkspaceFact,
  WorkspaceEnvironmentFact,
  WorkspaceEnvironmentResource,
} from '../../runtime/session-workspace-facts-port.ts'
import type { WorkspaceEnvironmentCheckResult } from '../../runtime/session-archive-mutation-port.ts'
import type { SessionBrowserStatusRow, SessionBrowserStatusSnapshot } from '../../runtime/session-browser-status.ts'
import type { HostDirectoryBrowsePort } from '../../runtime/host-directory-browse-port.ts'
import type {
  SessionArchiveActionOutcome,
  SessionForkActionOutcome,
  SessionForkLiveAdmission,
  SessionForkTarget,
  SessionRenameActionOutcome,
  SessionRenameIntent,
  SessionRenameTarget,
  WorkspaceActionOutcome,
  WorkspaceFolderTarget,
  WorkspaceMoveDirection,
} from './session-archive-action.ts'

export interface SessionBrowserWorkspaceMetadata {
  readonly workspaceId: string
  readonly title: string
  readonly path: string
}

/** SB-3: the Client-local archive view filter. `hide` is the default;
 *  `show` keeps archived rows visible (read-only) and `only` lists just the
 *  proven archived rows. It is presentation state, never a Host write. */
export type SessionBrowserArchiveFilter = 'hide' | 'show' | 'only'

/** SB-6: the Client-local grouping of the Browser. `workspace` is the default
 *  one-row-per-Folder view; `tree` nests every really registered Workspace
 *  under its nearest registered ancestor; `flat` lists the eligible corpus once
 *  with no Folder row. It is presentation state, never a Host write. */
export type SessionBrowserGroupMode = 'workspace' | 'tree' | 'flat'

/** SB-6: the Client-local ordering. `activity` keeps the real Activity
 *  priority then official updatedAt; `updated` orders by updatedAt only. The
 *  official pin MRU always leads in both modes. */
export type SessionBrowserSortMode = 'activity' | 'updated'

/** SB-6: the typed identity of one View Options row. The SAME table feeds both
 *  renderers, so neither one maintains a second label/order authority. */
export type SessionBrowserViewOptionId =
  | 'group:workspace'
  | 'group:tree'
  | 'group:flat'
  | 'sort:activity'
  | 'sort:updated'
  | 'archive:hide'
  | 'archive:show'
  | 'archive:only'

/** ONE typed single-field mutation the View Options page can apply. */
export type SessionBrowserViewOption =
  | { readonly kind: 'group'; readonly value: SessionBrowserGroupMode }
  | { readonly kind: 'sort'; readonly value: SessionBrowserSortMode }
  | { readonly kind: 'archive'; readonly value: SessionBrowserArchiveFilter }

export interface SessionBrowserViewOptionDefinition {
  readonly id: SessionBrowserViewOptionId
  readonly section: 'Group' | 'Sort' | 'Archived'
  readonly label: string
  readonly option: SessionBrowserViewOption
}

/** The ONE fixed View Options table, in display order. */
export const SESSION_BROWSER_VIEW_OPTIONS: readonly SessionBrowserViewOptionDefinition[] = [
  { id: 'group:workspace', section: 'Group', label: 'Workspace', option: { kind: 'group', value: 'workspace' } },
  { id: 'group:tree', section: 'Group', label: 'Tree', option: { kind: 'group', value: 'tree' } },
  { id: 'group:flat', section: 'Group', label: 'Flat', option: { kind: 'group', value: 'flat' } },
  { id: 'sort:activity', section: 'Sort', label: 'Activity', option: { kind: 'sort', value: 'activity' } },
  { id: 'sort:updated', section: 'Sort', label: 'Updated', option: { kind: 'sort', value: 'updated' } },
  { id: 'archive:hide', section: 'Archived', label: 'Hide', option: { kind: 'archive', value: 'hide' } },
  { id: 'archive:show', section: 'Archived', label: 'Show', option: { kind: 'archive', value: 'show' } },
  { id: 'archive:only', section: 'Archived', label: 'Only', option: { kind: 'archive', value: 'only' } },
]

/** The candidate label of one option; the section is its own heading. */
export function sessionBrowserViewOptionLabel(option: SessionBrowserViewOptionDefinition): string {
  return option.label
}

/** The exact option ids the THREE current values select. */
export function currentSessionBrowserViewOptionIds(
  groupMode: SessionBrowserGroupMode,
  sortMode: SessionBrowserSortMode,
  archiveFilter: SessionBrowserArchiveFilter,
): readonly SessionBrowserViewOptionId[] {
  return [
    SESSION_BROWSER_VIEW_OPTIONS.find(option => option.option.kind === 'group' && option.option.value === groupMode)!.id,
    SESSION_BROWSER_VIEW_OPTIONS.find(option => option.option.kind === 'sort' && option.option.value === sortMode)!.id,
    SESSION_BROWSER_VIEW_OPTIONS.find(option => option.option.kind === 'archive' && option.option.value === archiveFilter)!.id,
  ]
}

/** One row's archive posture under the accepted Client-root view. `unknown`
 *  means the view cannot prove either state: it is never "unarchived". */
export type SessionBrowserArchiveFact = 'current' | 'archived' | 'unknown'

export type SessionBrowserRow = SessionSummary & {
  readonly title?: string
  readonly workspace?: SessionBrowserWorkspaceMetadata
  /** The row's archive posture from the SAME accepted Workspace snapshot. */
  readonly archive?: SessionBrowserArchiveFact
}

/** The exact title fact carried by a pre-editor admission. `empty` is a
 *  proved no-title outcome; `unknown` never reaches an editable editor. */
export type SessionBrowserRenameTitle =
  | { readonly kind: 'known'; readonly value: string }
  | { readonly kind: 'empty' }

export type SessionBrowserRenameAdmission =
  | { readonly kind: 'editable'; readonly intent: SessionRenameIntent; readonly title: SessionBrowserRenameTitle }
  | { readonly kind: 'open-required'; readonly notice: string }
  | { readonly kind: 'stale' }
  | { readonly kind: 'unavailable'; readonly notice: string }
  | { readonly kind: 'busy'; readonly notice: string }

export type SessionBrowserPriority = 'needs' | 'working' | 'unread' | 'recent'
export type SessionBrowserPending =
  | 'question'
  | 'approval'
  | 'plan-review'
  | 'late-answer'
  | 'none'
  | 'unknown'
  | 'unavailable'
  | 'denied'
  | 'unverified'

export interface SessionBrowserRowClassification {
  readonly priority: SessionBrowserPriority
  readonly pending: SessionBrowserPending
  /** The parent's own official running fact; never copied from a child. */
  readonly running: boolean | undefined
  /** Proven DIRECT local child running count of a live parent; unknown when absent. */
  readonly childRunning: number | undefined
  /** Client-root unread bit for a real running→idle of a non-current Session. */
  readonly completionUnread: boolean
  readonly answerable: boolean
  readonly source: SessionActivityFact['attentionSourceState']
  readonly browseEligible: boolean
  readonly searchEligible: boolean
  /** The archive posture this classification was made under. */
  readonly archive: SessionBrowserArchiveFact
  /** Open/Resume/Return availability: never for archived or unprovable rows. */
  readonly openable: boolean
  /** The explicit Unarchive action: only for a proven archived row. */
  readonly unarchivable: boolean
  /** Whether the active archive filter admits this row (browse AND search). */
  readonly filterEligible: boolean
}

/** Whether the Client-root eligibility proves THIS Client may answer the
 * pending candidate the Host reported for `sessionId`. */
function classifyLiveEligibility(
  sessionId: string,
  eligibility: readonly SessionBrowserAnswerEligibility[] | undefined,
): { readonly pending: SessionBrowserPending; readonly answerable: boolean } {
  const live = eligibility?.filter(entry => entry.live && entry.sessionId === sessionId) ?? []
  if (live.some(entry => entry.kind === 'approval')) return { pending: 'approval', answerable: true }
  const questions = live.filter(entry => entry.kind === 'question')
  if (questions.length === 0) return { pending: 'unknown', answerable: false }
  const pending = questions.every(entry => entry.subtype === 'plan-review') ? 'plan-review' : 'question'
  return { pending, answerable: true }
}

function classifyPending(
  activity: SessionActivityFact | undefined,
  eligibility: readonly SessionBrowserAnswerEligibility[] | undefined,
): { readonly pending: SessionBrowserPending; readonly answerable: boolean } {
  if (activity === undefined) return { pending: 'unknown', answerable: false }
  const { attention, attentionSourceState, continuedQuestionCallIds } = activity
  // A continued candidate is the only Activity-derived answerability. Its exact
  // cut proves no same-call queued reply; the existing interaction owner still
  // re-authorizes the actual answer after navigation.
  const continued = attentionSourceState === 'known'
    && (attention === 'question' || attention === 'plan-review')
    && (continuedQuestionCallIds?.length ?? 0) > 0
  if (continued && eligibility !== undefined) return { pending: 'late-answer', answerable: true }
  if (attention === 'none') {
    return { pending: attentionSourceState === 'known' ? 'none' : attentionSourceState, answerable: false }
  }
  if (attention === 'unknown') {
    return { pending: attentionSourceState === 'known' ? 'unknown' : attentionSourceState, answerable: false }
  }
  return { pending: 'unverified', answerable: false }
}

/** The ONE pure Session Browser admission/classification policy.
 *
 * `activity` must be the exact accepted sample for this row and roster
 * revision. Search deliberately does not use Activity: every known blank is
 * excluded from an ordinary query, while Browse retains a proved Needs/Working
 * row as a real active-session exception. */
export function classifySessionBrowserRow(
  row: Pick<SessionBrowserRow, 'id' | 'origin' | 'blank' | 'archive'>,
  activity: SessionActivityFact | undefined,
  eligibility: readonly SessionBrowserAnswerEligibility[] | undefined,
  status?: SessionBrowserStatusRow | undefined,
  filter: SessionBrowserArchiveFilter = 'hide',
): SessionBrowserRowClassification {
  const archive = row.archive ?? 'current'
  // A proven archived row is filtered out under Hide and is the ONLY row under
  // Only. An UNKNOWN archive fact cannot prove "archived", so Hide keeps it
  // visible (the UI states the unknown fact) while Only excludes it; its Open
  // action is unavailable in every filter.
  const filterEligible = filter === 'show'
    ? true
    : filter === 'hide'
      ? archive !== 'archived'
      : archive === 'archived'
  const openable = archive === 'current'
  const unarchivable = archive === 'archived'
  const exactActivity = activity?.sessionId === row.id ? activity : undefined
  const exactStatus = status?.sessionId === row.id ? status : undefined
  const live = classifyLiveEligibility(row.id, eligibility)
  const derived = classifyPending(exactActivity, eligibility)
  const pending = live.answerable ? live.pending : derived.pending
  const answerable = live.answerable || derived.answerable
  const childRunning = exactActivity?.runningChildren
  const completionUnread = exactStatus?.completionUnread === true
  // The accepted Activity sample is the single parent-running authority. The
  // root view only supplies predecessor/unread and child positives.
  const working = exactActivity?.running === true || (childRunning ?? 0) > 0
  const normal = (row.origin !== 'subagent' && row.origin !== 'side')
  return {
    priority: answerable ? 'needs' : working ? 'working' : completionUnread ? 'unread' : 'recent',
    pending,
    running: exactActivity?.running,
    childRunning,
    completionUnread,
    answerable,
    source: exactActivity?.attentionSourceState ?? 'unknown',
    browseEligible: normal && filterEligible && (row.blank !== true || answerable || working),
    searchEligible: normal && filterEligible && row.blank !== true,
    archive,
    openable,
    unarchivable,
    filterEligible,
  }
}

export type SessionBrowserListState = 'loading' | 'ready' | 'empty' | 'unavailable' | 'error'
export type SessionBrowserSearchState = 'idle' | 'loading' | 'ready' | 'unavailable' | 'error'

export interface SessionBrowserSearchResult {
  readonly row: SessionBrowserRow
  readonly source: 'Content' | 'Metadata' | 'Both'
  readonly snippet?: string
  readonly field?: SessionContentSearchField
  readonly highlights?: readonly SessionContentSearchHighlightSpan[]
}

/**
 * ONE live official forwarded request THIS Client root still holds for an
 * answer (G567's transient read view). It carries identity only — never a
 * question payload, an option, an answer or a Host pending record — and it
 * vanishes the moment the official invocation settles or aborts.
 */
export interface SessionBrowserAnswerEligibility {
  readonly sessionId: string
  readonly kind: 'question' | 'approval'
  /** Present only when the invocation's own non-empty question batch is wholly
   *  plan-review. It adds no label, payload or answer authority. */
  readonly subtype?: 'plan-review'
  readonly live: true
}

/** The current accepted Workspace baseline and its ONE Activity sample for the open. */
export interface SessionBrowserWorkspaceSnapshot {
  readonly revision: number
  readonly state: 'loading' | 'ready' | 'unavailable'
  readonly facts: readonly SessionWorkspaceFact[]
  readonly environments?: readonly WorkspaceEnvironmentFact[]
  /** The complete registry-global archive set of the accepted view. It is
   *  meaningful only while `state === 'ready'`: an unknown view is never an
   *  empty "nothing archived" fact, and every archive admission reads the
   *  Client-root observation directly. */
  readonly archivedSessionIds: ReadonlySet<string>
  /** The complete registry-global pin set of the accepted view (same
   *  readiness rule as {@link archivedSessionIds}). */
  readonly pinnedSessionIds: readonly string[]
  readonly baselineProven: boolean
  readonly activityRevision?: number
  readonly activityRosterRevision?: number
  readonly activity?: readonly SessionActivityFact[]
  readonly answerEligibility: readonly SessionBrowserAnswerEligibility[] | undefined
  readonly error?: string
  readonly activityError?: string
}

/** The renderer's ONE real painted typed Session selection, with the actual
 *  Browse/Search mode that painted it. There is one selection, never a second
 *  store: the owner uses the provenance ONLY to validate that a Search target
 *  is still an accepted result (a Browse target is validated against the main
 *  roster). A query string alone cannot prove the mode: PiTUI keeps its query
 *  when Esc returns to Browse. */
export interface SessionInspectorSelection {
  readonly sessionId: string
  readonly origin: 'browse' | 'search'
}

/** The ONE selected-Session Inspector state of an open renderer. A presenter
 *  must match `sessionId` against the CURRENT typed selection before presenting
 *  it; an old exact cut is `refreshing` rather than a current-live claim. The
 *  data is display-only: it never supplies write, Resume or lifecycle authority. */
export type SessionInspectorSnapshot =
  | { readonly sessionId: string; readonly state: 'loading' }
  | { readonly sessionId: string; readonly state: 'ready'; readonly data: SessionInspectorData; readonly refreshing: boolean }
  | { readonly sessionId: string; readonly state: 'unavailable' | 'denied' | 'migration-required' | 'error'; readonly message: string }

/** The PiTUI-only archived worktree cleanup observation of one selected Session. */
export interface SessionInspectorWorktreeCleanup {
  readonly sessionId: string
  readonly state: 'loading' | 'ready' | 'unavailable' | 'error'
  readonly status?: 'scheduled' | 'retained' | 'removed' | 'failed'
  readonly message?: string
}

/** Detached state produced only by SessionReader.list/projectionBatch/searchStream. */
export interface SessionBrowserReadSnapshot {
  readonly listState: SessionBrowserListState
  readonly rows: readonly SessionBrowserRow[]
  readonly query: string
  readonly resumePending: boolean
  readonly searchState: SessionBrowserSearchState
  readonly searchResults: readonly SessionBrowserSearchResult[]
  readonly hasMore: boolean
  /** Host index-coverage fact, present only when an accepted search page is
   *  current (`searchState === 'ready'`); absent while loading/unavailable or
   *  in browse mode. */
  readonly searchComplete?: boolean
  /** True while an explicit follow-up page is in flight; the accepted page
   *  stays visible and actionable beneath the loading footer. */
  readonly searchLoadingMore?: boolean
  /** Index coverage state while `searchComplete === false`. */
  readonly searchProgressState?: SessionContentSearchProgressState
  /** Monotonic roster acceptance revision, starting at 0 before the first
   *  accepted `list()`. Only an accepted roster increments it; a projection
   *  batch, a search update or a repaint never does. The PiTUI Session
   *  Workspace keys its ONE Activity sample on this value. */
  readonly listRevision: number
  /** The Client-root read-only status projection borrowed by this open. */
  readonly status?: SessionBrowserStatusSnapshot
  /** The ONE selected-Session Inspector cut, absent when no Session target is
   *  selected (never a stats map for the whole roster). */
  readonly inspector?: SessionInspectorSnapshot
  /** PiTUI-only archived worktree cleanup observation for the selected
   *  archived Session. Absent when not observed (never fabricated). */
  readonly worktreeCleanup?: SessionInspectorWorktreeCleanup
  readonly workspace?: SessionBrowserWorkspaceSnapshot
  /** SB-3: the active Client-local archive filter of this view (presentation
   *  state only; never a Host fact). Absent means the presentation has no
   *  archive filter owner and every row keeps its proven posture. */
  readonly archiveFilter?: SessionBrowserArchiveFilter
  /** SB-6: the active Client-local grouping. Absent means this composition has
   *  no view owner; the presentation keeps its historical Workspace mode. */
  readonly groupMode?: SessionBrowserGroupMode
  /** SB-6: the active Client-local ordering. Absent means no view owner and the
   *  historical Activity order. */
  readonly sortMode?: SessionBrowserSortMode
  readonly listError?: string
  readonly projectionError?: string
  readonly searchError?: string
  /** A FAILED background roster refresh. The last good roster stays listed;
   *  this is a nonfatal freshness fact, cleared by the next success. */
  readonly refreshError?: string
  /** Active Sessions targeted by at least one active Host schedule, when the
   *  schedule catalog read has settled. Absent/empty never claims "unscheduled";
   *  presenters render the mark only for idle rows in this set. */
  readonly scheduledSessionIds?: ReadonlySet<string>
}

/** B1-B's narrow handoff, intentionally not connected to any writer in B1-A. */
export interface SessionBrowserResumeIntent {
  readonly sessionId: string
  readonly currentSessionId: string | undefined
  readonly source: 'enter' | 'activate' | 'footer' | 'direct'
}

/** One atomically captured subject for one panel lifetime. */
export interface SessionBrowserSubject {
  readonly currentSessionId: string | undefined
  readonly currentCwd: string
  /** Host-verified next-create WorkspaceId for a truly sessionless open. */
  readonly currentWorkspaceId?: string
  readonly isCurrent: () => boolean
}

export type SessionBrowserDirectorySettlement =
  | { readonly kind: 'registered'; readonly workspaceId: string; readonly path: string }
  | { readonly kind: 'failed'; readonly message: string }

/** ONE Folder-New operation's real terminal outcome. It is supplied by the
 *  command/read-owner seam; a notice, a timer or a roster diff is never a
 *  settlement channel. */
export type SessionBrowserNewSessionSettlement =
  | { readonly kind: 'committed' }
  | { readonly kind: 'failed'; readonly message: string }
  | { readonly kind: 'not-committed' }
  | { readonly kind: 'cancelled' }

export interface SessionBrowserAddDirectoryOptions {
  /** True only when invoked from the sessionless `Choose workspace` chooser's
   *  explicit Verify gesture (equivalent to explicit Use); ordinary Browser
   *  Add leaves this unset/false and never creates a Session. */
  readonly activateOnSuccess?: boolean
}

export interface SessionBrowserPanelRequest {
  readonly subject: SessionBrowserSubject
  readonly initialDirectoryChooser?: boolean
  readonly initialDirectoryEntry?: boolean
  readonly initialDirectoryPath?: string
  readonly onQueryChange: (query: string) => void
  /** Explicit request for the next bounded Host content-match page. */
  readonly onLoadMoreSearch?: () => void
  readonly onResumeIntent: (intent: SessionBrowserResumeIntent) => void
  readonly onUseDirectory?: (workspaceId: string, canonicalPath: string) => void
  readonly onNewSession?: (workspaceId: string, settle?: (outcome: SessionBrowserNewSessionSettlement) => void) => void
  readonly onAddDirectory?: (
    path: string,
    settle: (outcome: SessionBrowserDirectorySettlement) => void,
    options?: SessionBrowserAddDirectoryOptions,
  ) => void
  /** Session Workspace PR3: the ONE read-only Host directory browse seam.
   *  Present ONLY when the composing renderer really supports the inline Host
   *  completion; an absent callback is not wrapped into a fake reader. The
   *  TSP native presentation never receives it. */
  readonly onListDirectory?: HostDirectoryBrowsePort['list']
  /** The renderer's ONE real typed selection report, emitted from a committed
   *  frame's painted rows only, with Browse/Search provenance. The SAME admitted
   *  id stays reported while its read-only Inspector identity page is painted;
   *  `undefined` clears. Optional solely for presenters/fixtures without the
   *  seam; both production renderers forward it. */
  readonly onInspectorSelection?: (selection: SessionInspectorSelection | undefined) => void
  /** SB-3: the ONE archive action owner of this composition. Absent = the
   *  presenter paints no archive/unarchive action and dispatches nothing. */
  readonly onArchiveSession?: (sessionId: string, viewRevision: number) => Promise<SessionArchiveActionOutcome>
  /** Whether the backend supports archiving the ACTUAL current Session.
   *  Direct is false, so its current Archive entry is not painted; Remote is
   *  true. Absent keeps the ordinary availability rule. */
  readonly archiveCurrentSupported?: boolean
  /** SB-3: the explicitly confirmed `stopActivity:true` follow-up for the
   *  SAME painted target/view revision. */
  readonly onConfirmArchiveStop?: (sessionId: string, viewRevision: number) => Promise<SessionArchiveActionOutcome>
  /** SB-3: restore one proven archived Session. */
  readonly onUnarchiveSession?: (sessionId: string, viewRevision: number) => Promise<SessionArchiveActionOutcome>
  /** SB-4A: pin/unpin one painted Session through the ONE root action owner.
   *  Absent = this composition cannot prove the metadata capability, so no pin
   *  verb is painted. */
  readonly onPinSession?: (sessionId: string, viewRevision: number) => Promise<SessionArchiveActionOutcome>
  readonly onUnpinSession?: (sessionId: string, viewRevision: number) => Promise<SessionArchiveActionOutcome>
  /** SB-4B: the ONE selected Rename owner of this composition. Absent = the
   *  presenter paints no Rename entry and dispatches nothing. */
  readonly onRenameSession?: (
    intent: SessionRenameIntent,
    rawTitle: string,
    liveAdmission?: () => boolean,
  ) => Promise<SessionRenameActionOutcome>
  /** The pre-editor admission; absent = no Rename entry. */
  readonly onRenameAdmission?: (
    target: SessionRenameTarget,
  ) => SessionBrowserRenameAdmission
  /** SB-4C: the ONE publication-only selected Fork owner of this composition.
   *  Absent = the presenter paints no Fork entry and dispatches nothing. The
   *  presenter supplies its live page/seat proof; the read owner composes the
   *  exact accepted-row/query fact and the action owner adds root archive. */
  readonly onForkSession?: (
    target: SessionForkTarget,
    liveAdmission?: SessionForkLiveAdmission,
  ) => Promise<SessionForkActionOutcome>
  /** SB-3: copy the complete canonical Session id through the ONE shared
   *  client clipboard policy; `true` only when that policy delivered. */
  readonly onCopySessionId?: (sessionId: string) => Promise<boolean>
  /** SB-5: the registered-Workspace verbs of the painted Folder. Absent = no
   *  Folder Actions entry is painted. The target is a Host Workspace id; the
   *  optional `liveAdmission` is the renderer's own seat proof, re-checked by
   *  the shared owner right before the real call. */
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
  /** Absent = no Remove entry is painted (the revocation seam is required). */
  readonly onRemoveWorkspace?: (target: WorkspaceFolderTarget, liveAdmission?: () => boolean) => Promise<WorkspaceActionOutcome>
  /** Absent = no Archive all sessions entry is painted. */
  readonly onArchiveAllWorkspaceSessions?: (target: WorkspaceFolderTarget, liveAdmission?: () => boolean) => Promise<WorkspaceActionOutcome>
  /** Whether the shared owner can move a Folder one step in the given
   *  direction from the SAME accepted view; false paints no executable Move. */
  readonly workspaceMoveAnchor?: (
    target: WorkspaceFolderTarget,
    direction: WorkspaceMoveDirection,
  ) => { readonly beforeWorkspaceId: string | undefined; readonly crossesWorkspaceId: string; readonly hostPosition: number; readonly hostCount: number } | undefined
  /** The raw Host position of a Folder (1-based) even when no move is legal. */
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
  /** SB-3/SB-6: the ONE Client-local view-option write. Absent = this
   *  composition has no view owner, so F4/the View page is not painted. One
   *  call mutates exactly one field; the shared read owner decides whether the
   *  change is an archive re-projection or a Group/Sort-only publication. */
  readonly onSetViewOption?: (option: SessionBrowserViewOption) => void
  readonly onClose: () => void
}

export interface SessionBrowserPanelHandle {
  isDisposed(): boolean
  /** Ordinary snapshots update results; only this one-shot option may seed
   *  editor text. `inspectorOnly` marks a publication whose ONLY changed field
   *  is the selected-Session Inspector data: a presenter with a visible consumer
   *  repaints presentation-only (no semantic target/action revision); a presenter
   *  with nothing visibly affected need not render. */
  setSnapshot(snapshot: SessionBrowserReadSnapshot, options?: {
    readonly initialQuery?: string
    readonly inspectorOnly?: boolean
  }): void
  close(): void
}

/** Internal, renderer-neutral presenter seam. Never exposed through extensions. */
export interface SessionBrowserPresentation {
  open(request: SessionBrowserPanelRequest): SessionBrowserPanelHandle
  notify(message: string, kind?: 'info' | 'error'): void
}
