/**
 * Presentation contracts for the Session Workspace panel: state pages,
 * painted hit regions, and the host/activity options the panel receives.
 *
 * This module is type-only: every dependency is imported with `import type`
 * and it must never import back from the panel module.
 *
 * @module @xmoon76/dsh-pi-tui/tui/panels/session-workspace-contracts
 */

import type { Markdown } from '@xmoon76/pi-tui'
import type {
  SessionArchiveActionOutcome,
  SessionForkActionOutcome,
  SessionForkTarget,
  SessionRenameActionOutcome,
  SessionRenameIntent,
  SessionRenameTarget,
} from '../../app/command/session-archive-action.ts'
import type {
  SessionBrowserAnswerEligibility,
  SessionBrowserArchiveFact,
  SessionBrowserNewSessionSettlement,
  SessionBrowserRenameAdmission,
  SessionBrowserViewOption,
  SessionInspectorSelection,
} from '../../app/command/session-browser-presentation.ts'
import type { HostDirectoryBrowsePort } from '../../runtime/host-directory-browse-port.ts'
import type {
  SessionArchiveActivity,
  WorkspaceEnvironmentCheckResult,
} from '../../runtime/session-archive-mutation-port.ts'
import type { SessionMarkdownReadResult } from '../../runtime/session-markdown-port.ts'
import type {
  SessionActivityFact,
  SessionWorkspaceFact,
  WorkspaceEnvironmentFact,
  WorkspaceEnvironmentResource,
} from '../../runtime/session-workspace-facts-port.ts'
import type { ActionBarSegment } from '../presentation/action-bar.ts'
import type { ActionInkRole } from '../presentation/action-ink.ts'
import type { SessionWorkspacePin } from '../presentation/session-workspace-view.ts'

/** The logical focus of one Session Workspace frame. `search` is the raw
 * global query editor; `search-results` is the Host+metadata result list;
 * `reader` is the full-width read-only committed-transcript Reader;
 * `inspector` is the full-width read-only Session Inspector page. */
export type SessionWorkspaceFocus =
  | 'search'
  | 'list'
  | 'search-results'
  | 'reader'
  | 'inspector'
  | 'directory'
  /** SB-3: the same-lease Actions page for ONE painted Session row. */
  | 'actions'
  /** SB-3: the same-lease Archived-sessions view filter. */
  | 'view'
  /** SB-3: the explicit Stop-and-Archive danger confirmation. */
  | 'confirm'
  /** SB-4B: the same-lease selected-Session Rename editor. */
  | 'rename'
  /** SB-5 follow-up: the same-lease Workspace folders editor. */
  | 'folder-env'

/** What the ONE PiTUI Session Workspace Presentation needs from `TuiApp`.
 *  Everything is read live; the panel never receives the app object. */
export interface SessionWorkspacePanelHost {
  readonly rows: () => number
  readonly columns: () => number
  readonly requestRender: () => void
  /** The app's ONE transient notice (a workspace paints it, never owns it). */
  readonly notice: () => { readonly text: string; readonly kind: 'info' | 'error' } | undefined
  /** The ONE raw-editor change entry; only a real text change reaches it. */
  readonly onQueryChange: (raw: string) => void
  /** Explicit request for the next bounded Host content-match page. */
  readonly onLoadMoreSearch?: () => void
  /** ONE logical resume intent for the selected listed non-current row. The
   *  read owner re-proves eligibility; the panel never switches a Session. */
  readonly onResume: (sessionId: string) => void
  /** ONE explicit read of the official complete committed Markdown for an
   *  already painted Session id. This is the Reader's only IO seam. */
  readonly readMarkdown: (sessionId: string, signal: AbortSignal) => Promise<SessionMarkdownReadResult>
  readonly onUseDirectory?: (workspaceId: string, canonicalPath: string) => void
  readonly onNewSession?: (workspaceId: string, settle?: (outcome: SessionBrowserNewSessionSettlement) => void) => void
  readonly onAddDirectory?: (
    path: string,
    settle: (outcome: import('../../app/command/session-browser-presentation.ts').SessionBrowserDirectorySettlement) => void,
    options?: import('../../app/command/session-browser-presentation.ts').SessionBrowserAddDirectoryOptions,
  ) => void
  /** Session Workspace PR3: the ONE optional read-only Host directory browse
   *  seam. Absent = this composition has no Host browse capability, and the
   *  editor keeps its manual absolute-path verification only. */
  readonly onListDirectory?: HostDirectoryBrowsePort['list']
  /** Session Workspace PR2: report the ONE typed Session this committed frame
   *  really painted, with the actual Browse/Search provenance (never a
   *  folder/show-more/reader/directory target). */
  readonly onInspectorSelection?: (selection: SessionInspectorSelection | undefined) => void
  /** The user's own close gesture (Esc at the root list). */
  readonly onClose: () => void
  /** SB-3: the ONE archive action owner. Absent = this composition cannot
   *  mutate, so the Actions page never paints that item. */
  readonly onArchiveSession?: (sessionId: string, viewRevision: number) => Promise<SessionArchiveActionOutcome>
  /** Whether this backend supports archiving the ACTUAL current Session. */
  readonly archiveCurrentSupported?: boolean
  /** SB-3: the explicitly confirmed `stopActivity:true` follow-up. */
  readonly onConfirmArchiveStop?: (sessionId: string, viewRevision: number) => Promise<SessionArchiveActionOutcome>
  /** SB-3: restore one proven archived Session. */
  readonly onUnarchiveSession?: (sessionId: string, viewRevision: number) => Promise<SessionArchiveActionOutcome>
  /** SB-3: copy the complete canonical Session id through the ONE shared
   *  client clipboard policy; `true` only when that policy delivered. */
  readonly onCopySessionId?: (sessionId: string) => Promise<boolean>
  /** SB-4A: pin/unpin the exact painted Session through the ONE root action
   *  owner. Absent = this composition cannot prove the metadata capability, so
   *  the Actions page paints no pin verb. */
  readonly onPinSession?: (sessionId: string, viewRevision: number) => Promise<SessionArchiveActionOutcome>
  readonly onUnpinSession?: (sessionId: string, viewRevision: number) => Promise<SessionArchiveActionOutcome>
  /** SB-4B: the ONE selected Rename owner. Absent = no Rename item/editor. */
  readonly onRenameSession?: (
    intent: SessionRenameIntent,
    rawTitle: string,
    liveAdmission?: () => boolean,
  ) => Promise<SessionRenameActionOutcome>
  readonly onRenameAdmission?: (
    target: SessionRenameTarget,
  ) => SessionBrowserRenameAdmission
  /** SB-4C: the ONE publication-only selected Fork owner. Absent = no Fork
   *  item. The panel supplies its live page/seat proof; the shared owner
   *  composes the accepted-row/query and live root archive admission. */
  readonly onForkSession?: (
    target: SessionForkTarget,
    liveAdmission?: () => boolean,
  ) => Promise<SessionForkActionOutcome>
  /** SB-3/SB-6: the ONE Client-local view-option write. Absent = this
   *  composition has no view owner, so F4/the View page is not painted. */
  readonly onSetViewOption?: (option: SessionBrowserViewOption) => void
  /** SB-5: the registered-Folder verbs of ONE painted official Workspace. The
   *  target is a Host Workspace id; the shared owner owns the business
   *  admission (the Folder is still in the accepted ready view) and re-checks
   *  the renderer's `liveAdmission` seat proof right before the real call. */
  readonly onRenameWorkspace?: (
    target: import('../../app/command/session-archive-action.ts').WorkspaceFolderTarget,
    rawTitle: string,
    liveAdmission?: () => boolean,
  ) => Promise<import('../../app/command/session-archive-action.ts').WorkspaceActionOutcome>
  readonly onMoveWorkspace?: (
    target: import('../../app/command/session-archive-action.ts').WorkspaceFolderTarget,
    direction: import('../../app/command/session-archive-action.ts').WorkspaceMoveDirection,
    liveAdmission?: () => boolean,
  ) => Promise<import('../../app/command/session-archive-action.ts').WorkspaceActionOutcome>
  readonly onRemoveWorkspace?: (
    target: import('../../app/command/session-archive-action.ts').WorkspaceFolderTarget,
    liveAdmission?: () => boolean,
  ) => Promise<import('../../app/command/session-archive-action.ts').WorkspaceActionOutcome>
  readonly onArchiveAllWorkspaceSessions?: (
    target: import('../../app/command/session-archive-action.ts').WorkspaceFolderTarget,
    liveAdmission?: () => boolean,
  ) => Promise<import('../../app/command/session-archive-action.ts').WorkspaceActionOutcome>
  /** The shared owner's raw-order anchor probe. An undefined result paints no
   *  executable Move for that direction. */
  readonly workspaceMoveAnchor?: (
    target: import('../../app/command/session-archive-action.ts').WorkspaceFolderTarget,
    direction: import('../../app/command/session-archive-action.ts').WorkspaceMoveDirection,
  ) => { readonly beforeWorkspaceId: string | undefined; readonly crossesWorkspaceId: string; readonly hostPosition: number; readonly hostCount: number } | undefined
  /** The raw Host position of a Folder (1-based) even when no move is legal. */
  readonly workspaceOrderPosition?: (
    target: import('../../app/command/session-archive-action.ts').WorkspaceFolderTarget,
  ) => { readonly hostPosition: number; readonly hostCount: number } | undefined
  readonly onUpdateWorkspaceEnvironment?: (
    target: import('../../app/command/session-archive-action.ts').WorkspaceFolderTarget,
    environmentId: string,
    resources: readonly WorkspaceEnvironmentResource[],
    liveAdmission?: () => boolean,
  ) => Promise<import('../../app/command/session-archive-action.ts').WorkspaceActionOutcome>
  readonly onCheckWorkspaceEnvironmentResources?: (
    resources: readonly WorkspaceEnvironmentResource[],
    signal?: AbortSignal,
  ) => Promise<WorkspaceEnvironmentCheckResult>
}

export interface SessionWorkspacePanelOptions {
  /** `/sessions <query>` and `/search <query>` open the global editor; the
   * bare commands open the browse list. */
  readonly initialMode: 'browse' | 'search'
  /** The command edge's browse intent. */
  readonly initialBrowseScope: 'current' | 'all'
  readonly initialDirectoryChooser?: boolean
  /** The atomically captured current Session id of THIS open; never a live
   * re-read of the runner. */
  readonly currentSessionId: string | undefined
  readonly currentWorkspaceId?: string
  readonly initialDirectoryEntry?: boolean
  readonly initialDirectoryPath?: string
}

/** The ONE activity publication the panel receives: the accepted roster
 *  revision, the official sample and the Client-root eligibility read view. */
export interface SessionWorkspaceActivityFacts {
  readonly listRevision: number
  readonly facts: readonly SessionActivityFact[]
  /** `undefined` = this composition has NO official answer capability. */
  readonly answerEligibility: readonly SessionBrowserAnswerEligibility[] | undefined
}

/** ONE explicit Reader state object. Its identity is the only async currentness
 *  token for the one official Markdown read it starts. */
export interface SessionTranscriptReader {
  readonly sessionId: string
  readonly returnFocus: 'list' | 'search-results'
  readonly controller: AbortController
  state:
    | { readonly kind: 'loading' }
    | { readonly kind: 'ready'; readonly document: Markdown }
    | { readonly kind: 'none' }
    | { readonly kind: 'unavailable' }
    | { readonly kind: 'too-large' }
    | { readonly kind: 'error'; readonly message: string }
  scrollRow: number
}

/** One semantic reading position: the fact/group line painted at the viewport
 *  top plus its line offset inside that fact. Physical row numbers are only a
 *  projection of this anchor, so wrapping/packing changes never move the reader
 *  to a different fact. */
export interface InspectorReadingAnchor {
  readonly token: string
  readonly offset: number
  readonly ordinal: number
}

export interface InspectorReadingLine {
  readonly text: string
  readonly token: string
  readonly offset: number
}

/** ONE full-width read-only Inspector reading of a painted typed Session row.
 *  Its identity is the same id+origin the list already reported; opening it
 *  never changes the selection, resumes a Session or starts a second read. */
export interface SessionInspectorPage {
  readonly sessionId: string
  readonly origin: 'browse' | 'search'
  readonly returnFocus: 'list' | 'search-results'
  anchor: InspectorReadingAnchor | undefined
}

/** One same-lease Actions page of the painted selected Session row. The
 *  observation revision and the two metadata facts are captured with the row;
 *  a newer accepted view makes the gesture stale before any dispatch. */
export interface SessionActionsPage {
  readonly sessionId: string
  readonly returnFocus: 'list' | 'search-results'
  readonly viewRevision: number
  readonly archive: SessionBrowserArchiveFact
  readonly pin: SessionWorkspacePin
  readonly formatStatus: 'current' | 'migration-required' | undefined
  index: number
  busy: boolean
  /** The ONE verb whose real request is in flight (busy presentation only). */
  pending: SessionActionItem | undefined
}

/** The SB-6 View Options page: three section headings over their eight
 *  candidate rows. `offset` is the physical window into that grouped page when
 *  the body grant is too short; the cursor only ever rests on a candidate. */
export interface SessionViewPage {
  readonly returnFocus: 'list' | 'search-results'
  index: number
  offset: number
}

/** The explicit Stop-and-Archive danger confirmation. It exists only after the
 *  Host's typed active refusal; Cancel is the initial choice. */
export interface SessionConfirmPage {
  readonly sessionId: string
  readonly returnFocus: 'list' | 'search-results'
  readonly viewRevision: number
  readonly activity: readonly SessionArchiveActivity[]
  index: number
  busy: boolean
}

/** The ONE same-lease title editor. It owns ONE raw title buffer (the shared
 *  `renameInput`) and the exact painted target it opened for; Save re-enters
 *  the action owner's admission and never writes optimistically. The `kind`
 *  tag selects the verb (a selected Session, or a registered Folder whose
 *  target is a Host Workspace id, never a Session id); both share the same
 *  Input, cursor, painted-input/Save admission and Back/Cancel lifecycle. */
export type SessionRenamePage =
  | {
    readonly kind: 'session'
    readonly sessionId: string
    readonly returnFocus: 'list' | 'search-results'
    readonly viewRevision: number
    readonly formatStatus: 'current' | 'migration-required' | undefined
    /** The ORIGINAL backend/read authority admitted for this editor. */
    readonly intent: SessionRenameIntent
  }
  | {
    readonly kind: 'folder'
    readonly workspaceId: string
    readonly title: string
    readonly viewRevision: number
  }

/** One actions-page item. The letters are the menu-local bare shortcuts. */
export type SessionActionItem = 'copy' | 'archive' | 'unarchive' | 'pin' | 'unpin' | 'rename' | 'fork'

/** SB-5: the same-lease Actions page of ONE painted official Folder. The
 *  target is a Host Workspace id (never a Session id); the raw Host order
 *  position is captured with it and the Current/Next visual promotion never
 *  enters. A successful Move keeps THIS menu and re-derives the legal
 *  directions from the real accepted order. */
export interface FolderActionsPage {
  /** Mutated in place ONLY by a settled Move re-deriving the SAME menu from
   *  the real accepted order; the target id itself never changes. */
  workspaceId: string
  title: string
  path: string
  viewRevision: number
  /** The raw Host order the page last captured (for the promotion note). */
  /** The verb the user selected — its IDENTITY, not a list position. A commit
   *  re-proves that this very verb is still offered by the CURRENT projection;
   *  an external reorder can never remap the selection onto another verb. */
  selected: FolderActionItem | undefined
  busy: boolean
  /** The ONE verb whose real request is in flight (busy presentation only). */
  pending: FolderActionItem | undefined
  /** SB-5: the official Move write is ACKed but its follow has not landed.
   *  The page is not busy (Back/Close is legal); a second Move waits until the
   *  real observation presents the order. `abandonFollow` ends that wait when
   *  the page retires, without touching the settled write. */
  followPending: boolean
  abandonFollow: (() => void) | undefined
}

/** One Folder actions-page item. `u`/`d` are the menu-local move shortcuts. */
export type FolderActionItem = 'edit-folders' | 'rename' | 'move-up' | 'move-down' | 'archive-all' | 'remove'

/** SB-5: the explicit Folder danger confirmation (Remove registration or
 *  Archive all sessions). Cancel is the initial choice; the confirm row is
 *  selectable only while the exact target and BOTH risk lines are readable. */
export interface FolderConfirmPage {
  readonly kind: 'remove' | 'archive-all'
  readonly workspaceId: string
  readonly title: string
  readonly path: string
  readonly viewRevision: number
  index: number
  busy: boolean
}

/** The same-lease Workspace folders page of ONE default environment. */
export interface FolderEnvironmentPage {
  readonly workspaceId: string
  readonly environmentId: string
  readonly title: string
  readonly viewRevision: number
  baselineResources: readonly WorkspaceEnvironmentResource[]
  draftResources: WorkspaceEnvironmentResource[]
  edited: boolean
  selectedIndex: number
  unavailablePaths: ReadonlySet<string>
  checkController: AbortController | undefined
  busy: boolean
  errorMessage: string | undefined
}

/** One display-safe single physical row for a private `Input` render. The
 *  returned `safe` flag means the raw value was already display-safe, so the
 *  exact Input click-to-position contract can be used. */
export interface SafeInputLine {
  readonly line: string
  readonly safe: boolean
}

/** The disposable per-open Workspace membership projection. It is never
 *  persisted and never crosses an open; `order` only decides the label order
 *  of KNOWN workspaces and never creates a member from `order` alone. */
export interface WorkspaceProjection {
  readonly order: readonly string[]
  readonly byId: ReadonlyMap<string, SessionWorkspaceFact>
  readonly environmentsById: ReadonlyMap<string, WorkspaceEnvironmentFact>
  /** The complete registry-global pin set of the accepted view, most recent
   *  first. It is a projection of the official frames/snapshot, never a
   *  second store; `proven:false` withdraws it with the membership proof. */
  readonly pinned: readonly string[]
  /** Whether a valid official baseline was received and has not been lost. */
  readonly proven: boolean
}

/** One clickable Action Bar verb of the LAST painted frame. Every id maps onto
 *  an EXISTING panel method; the bar never grows a second navigation state. */
export type SessionBarAction =
  | 'close'
  | 'open'
  | 'peek'
  | 'inspect'
  | 'results'
  | 'search-load-more'
  | 'verify'
  | 'cancel'
  | 'activate-row'
  | 'actions'
  | 'view'
  | 'unarchive'
  | 'page-select'
  | 'page-back'
  | 'confirm-cancel'
  | 'confirm-select'
  | 'rename-save'
  | 'rename-cancel'
  | 'folder-move-up'
  | 'folder-move-down'
  | 'folder-env-make-main'
  | 'folder-env-remove'
  | 'folder-env-add'
  | 'folder-env-save'
  | 'folder-env-back'

/** A wheel-only viewport row. It carries no id/action and is never a click
 *  target; the panel routes it to the EXISTING selection or scroll method of
 *  its pane. */
export type WheelZoneKind = 'wheel-browse' | 'wheel-results' | 'wheel-reader' | 'wheel-inspector' | 'wheel-view'

/** One painted mouse target of the LAST frame. `xEnd` is inclusive and every
 *  range is the REAL painted cell range: a truncated/omitted target has none. */
export interface HitRegion {
  readonly kind:
    | 'tree-row'
    | 'folder-toggle'
    | 'result'
    | 'search'
    | 'search-more'
    | 'search-hint'
    | 'view-hint'
    | 'bar-action'
    | 'page-row'
    | 'directory-input'
    | 'directory-suggestion'
    | 'rename-input'
    | 'folder-env-row'
    | WheelZoneKind
  readonly id?: string
  readonly action?: SessionBarAction
  readonly xStart: number
  readonly xEnd: number
  readonly line: number
}

/** One pane render: the painted lines plus the regions in pane coordinates. */
export interface PaneRender {
  readonly lines: string[]
  readonly regions: readonly HitRegion[]
}

/** One physical Action Bar segment. A segment that carries an `action` is a
 *  clickable `Verb [Key]`; an action-less segment is an inert hint/fact that
 *  paints muted and never registers a hit region. */
export type SessionBarSegment = ActionBarSegment & (
  | {
      readonly action: SessionBarAction
      readonly ink: ActionInkRole
      /** The EXACT typed row/session this painted action belongs to. The press
       *  and the release both re-prove it, so a same-looking replacement at the
       *  same cell can never inherit another target's action. */
      readonly targetId?: string
    }
  | { readonly action?: undefined; readonly ink?: undefined }
)
