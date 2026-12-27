/**
 * M5-U-D — the fullscreen PiTUI Session Workspace panel.
 *
 * ONE client-local component owns the whole Session Workspace surface: the
 * grouped browse list (`Needs attention` → `Working` → `Recent`), the one-time
 * Current-intent Workspace notice, the global content-search editor and its result
 * list, the read-only `Space` Transcript Reader, the responsive two-column layout, the
 * per-open selection/scroll anchors, the focus ring and the last-painted mouse
 * hit-map. It is the layout ROOT of the temporary workspace lease
 * (`TuiApp.openSessionWorkspace`), so every key arrives on its own
 * {@link SessionWorkspacePanel.handleInput} and every primary click arrives as
 * the fork's `onCellPress`/`onCellClick` pair.
 *
 * The panel owns NO read authority. `SessionBrowserReadOwner` owns every list,
 * projection and search generation and publishes its detached
 * `SessionBrowserReadSnapshot`; the official Workspace facts arrive through
 * one per-open `WorkspaceFactsHandle`; the official Activity sample and the
 * Client-root forwarded-answer eligibility arrive through
 * `SessionWorkspaceHandle.setActivityFacts`. The panel folds all three into a
 * disposable per-open projection and never reads a backend, never opens,
 * retains or answers a Session, never writes a Workspace and never derives an
 * answerability fact of its own: the classification lives in the ONE pure
 * `buildSessionWorkspaceView`.
 *
 * `Enter` produces ONE `onResume(sessionId)` intent; the read owner re-proves
 * the same row/currentness and the command layer owns the real switch. The
 * panel is UI-only and is disposed with the physical lease.
 * @module @xmoon76/dsh-pi-tui/tui/panels/session-workspace-panel
 */

import {
  CURSOR_MARKER,
  Input,
  Key,
  Markdown,
  matchesKey,
  renderFakeCursor,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@xmoon76/pi-tui'
import {
  SESSION_BROWSER_VIEW_OPTIONS,
  currentSessionBrowserViewOptionIds,
  sessionBrowserViewOptionLabel,
  type SessionBrowserAnswerEligibility,
  type SessionBrowserArchiveFact,
  type SessionBrowserGroupMode,
  type SessionBrowserNewSessionSettlement,
  type SessionBrowserReadSnapshot,
  type SessionBrowserRow,
  type SessionBrowserSearchResult,
  type SessionBrowserSortMode,
  type SessionBrowserViewOption,
  type SessionBrowserViewOptionId,
  type SessionInspectorSelection,
} from '../../app/command/session-browser-presentation.ts'
import {
  SESSION_ARCHIVE_STATE_UNKNOWN_NOTICE,
  type SessionArchiveActionOutcome,
  type SessionForkActionOutcome,
  type SessionForkTarget,
  type SessionRenameActionOutcome,
  type SessionRenameIntent,
  type SessionRenameTarget,
  type WorkspaceActionOutcome,
  type WorkspaceFolderTarget,
  type WorkspaceMoveDirection,
} from '../../app/command/session-archive-action.ts'
import type {
  SessionBrowserRenameAdmission,
  SessionBrowserRenameTitle,
} from '../../app/command/session-browser-presentation.ts'
import type {
  SessionArchiveActivity,
  WorkspaceEnvironmentCheckResult,
} from '../../runtime/session-archive-mutation-port.ts'
import type {
  SessionActivityFact,
  SessionWorkspaceFact,
  WorkspaceEnvironmentFact,
  WorkspaceEnvironmentResource,
  WorkspaceFactsFrame,
} from '../../runtime/session-workspace-facts-port.ts'
import type { SessionMarkdownReadResult } from '../../runtime/session-markdown-port.ts'
import type { SessionBrowserStatusRow } from '../../runtime/session-browser-status.ts'
import { isCancellation } from '../../runtime/process/tasks.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import {
  ACTION_BAR_SEPARATOR,
  layoutActionBarRow,
  renderActionBarRow,
  type ActionBarSegment,
} from '../presentation/action-bar.ts'
import { paintActionSpan, type ActionInkRole } from '../presentation/action-ink.ts'
import { sanitizedPhysicalLine } from '../presentation/lines.ts'
import { formatHighlightedSearchExcerpt } from '../presentation/search-excerpt.ts'
import { sanitizeDisplayText } from '../presentation/terminal-text.ts'
import {
  buildSessionWorkspaceView,
  currentWorkspaceOf,
  isOrdinaryRecentRow,
  visibleWorkspaceBrowserRows,
  workspaceOwnDefaultExpanded,
  type SessionWorkspacePriority,
  type SessionWorkspaceGroupView,
  type SessionWorkspacePin,
  type SessionWorkspaceRowFact,
  type SessionWorkspaceView,
} from '../presentation/session-workspace-view.ts'
import {
  ADD_DIRECTORY_ROW_ID,
  projectPiTuiWorkspaceTree,
  type PiTuiWorkspaceTreeRow,
} from '../presentation/session-workspace-tree.ts'
import {
  buildSessionInspectorView,
  type SessionInspectorFact,
  type SessionInspectorGroup,
  type SessionInspectorView,
} from '../presentation/session-inspector-view.ts'
import { SESSION_WORKSPACE_CHORDS } from '../keybindings/hints.ts'
import { color, HOST_MARKDOWN_OPTIONS, markdownTheme } from '../theme/runtime.ts'
import { formatSessionAge, sessionBrowserErrorNotice, shortSessionId, workspaceKey } from '../pickers/sessions.ts'
import type { HostDirectoryBrowsePort } from '../../runtime/host-directory-browse-port.ts'
import { hostDirectoryQuery } from '../../domain/file-completion/host-directory-query.ts'
import {
  HOST_DIRECTORY_SUGGESTION_LIMIT,
  HostDirectoryChooser,
  type HostDirectoryCandidate,
} from '../interaction/host-directory-chooser.ts'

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

const EMPTY_SNAPSHOT: SessionBrowserReadSnapshot = {
  listState: 'loading',
  rows: [],
  query: '',
  resumePending: false,
  searchState: 'idle',
  searchResults: [],
  hasMore: false,
  listRevision: 0,
}

/** The two-column layout threshold (frozen by the PR3 product contract). */
const WIDE_MIN_COLUMNS = 80
const WIDE_MIN_ROWS = 12
/** The smallest left column and the smallest right Inspector column. */
const WIDE_LEFT_MIN_CELLS = 44
const WIDE_RIGHT_MIN_CELLS = 34
/** From this terminal width the right Inspector may paint two complete facts
 *  per row; below it every fact owns its own full-width label/value rows. */
const WIDE_TWO_FACT_MIN_COLUMNS = 120
/** One Inspector identity region (title/status/freshness/notice) plus at least
 *  one real compact fact row. The split decision never depends on loading/error
 *  data. */
const INSPECTOR_SPLIT_MIN_BUDGET = 6
/** The title cells a Folder or tagged Session row keeps before a secondary fact
 *  or a right-aligned status/count group may take the rest of the row. */
const MIN_TITLE_CELLS = 8
const GROUP_LABEL: Record<SessionWorkspacePriority, string> = {
  needs: 'Needs attention',
  working: 'Working',
  unread: 'Completed · unread',
  recent: 'Recent',
}

/** One Reader's complete official Markdown source must stay bounded. This is
 *  a UI retention policy, not a Host response limit. */
const SESSION_READER_MAX_SOURCE_CODE_UNITS = 4_194_304
/** One Reader's rendered physical-row budget at the current width. A larger
 *  document is a truthful `too-large` result, never a truncated transcript. */
const SESSION_READER_MAX_RENDERED_ROWS = 100_000
/** The retained UI diagnostic is a bounded summary; the full safe reason is
 *  already emitted by the command bridge's diagnostics channel. */
const SESSION_READER_MAX_ERROR_CODE_UNITS = 4_096
/** Error bodies are summarized to at most two body widths before wrapping, so
 *  a hostile 500 response never creates thousands of invisible styled rows. */
const SESSION_READER_ERROR_SUMMARY_LINES = 2

/** ONE explicit Reader state object. Its identity is the only async currentness
 *  token for the one official Markdown read it starts. */
interface SessionTranscriptReader {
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
interface InspectorReadingAnchor {
  readonly token: string
  readonly offset: number
  readonly ordinal: number
}

interface InspectorReadingLine {
  readonly text: string
  readonly token: string
  readonly offset: number
}

/** ONE full-width read-only Inspector reading of a painted typed Session row.
 *  Its identity is the same id+origin the list already reported; opening it
 *  never changes the selection, resumes a Session or starts a second read. */
interface SessionInspectorPage {
  readonly sessionId: string
  readonly origin: 'browse' | 'search'
  readonly returnFocus: 'list' | 'search-results'
  anchor: InspectorReadingAnchor | undefined
}

/** One same-lease Actions page of the painted selected Session row. The
 *  observation revision and the two metadata facts are captured with the row;
 *  a newer accepted view makes the gesture stale before any dispatch. */
interface SessionActionsPage {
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
interface SessionViewPage {
  readonly returnFocus: 'list' | 'search-results'
  index: number
  offset: number
}

/** The explicit Stop-and-Archive danger confirmation. It exists only after the
 *  Host's typed active refusal; Cancel is the initial choice. */
interface SessionConfirmPage {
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
type SessionRenamePage =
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
type SessionActionItem = 'copy' | 'archive' | 'unarchive' | 'pin' | 'unpin' | 'rename' | 'fork'

/** SB-5: the same-lease Actions page of ONE painted official Folder. The
 *  target is a Host Workspace id (never a Session id); the raw Host order
 *  position is captured with it and the Current/Next visual promotion never
 *  enters. A successful Move keeps THIS menu and re-derives the legal
 *  directions from the real accepted order. */
interface FolderActionsPage {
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
type FolderActionItem = 'edit-folders' | 'rename' | 'move-up' | 'move-down' | 'archive-all' | 'remove'

/** SB-5: the explicit Folder danger confirmation (Remove registration or
 *  Archive all sessions). Cancel is the initial choice; the confirm row is
 *  selectable only while the exact target and BOTH risk lines are readable. */
interface FolderConfirmPage {
  readonly kind: 'remove' | 'archive-all'
  readonly workspaceId: string
  readonly title: string
  readonly path: string
  readonly viewRevision: number
  index: number
  busy: boolean
}

/** The same-lease Workspace folders page of ONE default environment. */
interface FolderEnvironmentPage {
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

/** The shared View Options candidate table. The label/order/current authority
 *  is the SAME table the TSP presenter consumes. */
const VIEW_OPTION_COUNT = SESSION_BROWSER_VIEW_OPTIONS.length

/** The option at one table index (the table is a fixed, exhaustive list). */
function viewOptionAt(index: number): (typeof SESSION_BROWSER_VIEW_OPTIONS)[number] {
  return SESSION_BROWSER_VIEW_OPTIONS[Math.min(Math.max(0, index), VIEW_OPTION_COUNT - 1)]!
}

/** Truncate one rendered line to the pane width and pad it with plain spaces. */
function fit(text: string, width: number): string {
  if (width <= 0) return ''
  const clamped = truncateToWidth(text, width, '…', false)
  const padding = width - visibleWidth(clamped)
  return padding > 0 ? clamped + ' '.repeat(padding) : clamped
}

/** One display-safe single physical row for a private `Input` render. The
 *  returned `safe` flag means the raw value was already display-safe, so the
 *  exact Input click-to-position contract can be used. */
interface SafeInputLine {
  readonly line: string
  readonly safe: boolean
}

function markerCount(line: string, marker: string): number {
  let count = 0
  for (let index = line.indexOf(marker); index >= 0; index = line.indexOf(marker, index + marker.length)) {
    count += 1
  }
  return count
}

/** The private start/end wrappers `renderFakeCursor()` uses, DERIVED from its
 *  public contract instead of duplicating the fork's protocol bytes. */
const FAKE_CURSOR_PROBE = renderFakeCursor('\u0000')
const FAKE_CURSOR_PROBE_INDEX = FAKE_CURSOR_PROBE.indexOf('\u0000')
const FAKE_CURSOR_START_MARKER = FAKE_CURSOR_PROBE.slice(0, FAKE_CURSOR_PROBE_INDEX)
const FAKE_CURSOR_END_MARKER = FAKE_CURSOR_PROBE.slice(FAKE_CURSOR_PROBE_INDEX + 1)

/**
 * Project one focused/unfocused `Input.render()` row through the plain
 * terminal policy. The Input's own hardware/fake cursor markers are
 * re-applied around SAFE text; every Host/user byte is projected as a plain
 * single row, so a legal Host path containing ESC/C1/LF cannot inject a
 * terminal sequence or break the row/hit-map. The raw Input value (the value
 * `Enter` submits) is never touched.
 *
 * A focused Input renders `before + CURSOR_MARKER + fakeCursor(at) + after`.
 * The fake cursor wraps exactly one grapheme, and the plain policy strips its
 * private markers, so the first safe grapheme after the hardware marker is the
 * caret cell. `safe` is true only when the raw VALUE itself needed no
 * projection, which is also the only case where the exact click-to-position
 * contract is used.
 */
function projectInputLine(rawLine: string, width: number, value: string): SafeInputLine {
  const safeValue = sanitizedPhysicalLine(value) === value
  if (markerCount(rawLine, CURSOR_MARKER) === 1
    && markerCount(rawLine, FAKE_CURSOR_START_MARKER) === 1
    && markerCount(rawLine, FAKE_CURSOR_END_MARKER) === 1) {
    const cursorAt = rawLine.indexOf(CURSOR_MARKER)
    const startAt = rawLine.indexOf(FAKE_CURSOR_START_MARKER)
    const endAt = rawLine.indexOf(FAKE_CURSOR_END_MARKER)
    if (cursorAt < startAt && startAt < endAt) {
      const before = rawLine.slice(0, cursorAt)
      const at = rawLine.slice(startAt + FAKE_CURSOR_START_MARKER.length, endAt)
      const after = rawLine.slice(endAt + FAKE_CURSOR_END_MARKER.length)
      const safeBefore = sanitizedPhysicalLine(before)
      const safeAt = sanitizedPhysicalLine(at) || ' '
      const safeAfter = sanitizedPhysicalLine(after)
      const rebuilt = `${safeBefore}${CURSOR_MARKER}${renderFakeCursor(safeAt)}${safeAfter}`
      if (visibleWidth(rebuilt) <= width) return { line: fit(rebuilt, width), safe: safeValue }
    }
  }
  // An unfocused row, a value that spoofed the app's own cursor markers, or a
  // projection that grew past the row budget: strip the app markers FIRST (the
  // plain policy would treat an APC marker as an unterminated string and eat
  // the rest of the row), then keep the safe single-line text and drop the
  // fake caret. A hostile value never gets an unsafe caret.
  const stripped = rawLine
    .replaceAll(CURSOR_MARKER, '')
    .replaceAll(FAKE_CURSOR_START_MARKER, '')
    .replaceAll(FAKE_CURSOR_END_MARKER, '')
  const safeLine = sanitizedPhysicalLine(stripped)
  return { line: fit(safeLine, width), safe: safeValue }
}

/** The current-value state chip of a Session row. ONE whole device: it is never
 *  sliced and never recoloured by selection. */
const CURRENT_CHIP_TEXT = '[current]'
const CURRENT_CHIP_CELLS = 1 + visibleWidth(CURRENT_CHIP_TEXT)
/** SB-4A: the neutral pinned state chip. ONE whole device with the SAME atomic
 *  / non-recolouring rules as `[current]`; it yields whole before a readable
 *  identity or the key status group. */
const PINNED_CHIP_TEXT = '[pinned]'
const PINNED_CHIP_CELLS = 1 + visibleWidth(PINNED_CHIP_TEXT)
const SCHEDULED_CHIP_TEXT = '[scheduled]'
const SCHEDULED_CHIP_CELLS = 1 + visibleWidth(SCHEDULED_CHIP_TEXT)

/** How an existing identity budget is split between the title and the optional
 *  disambiguating short id / whole state chips. A title-less row paints its
 *  canonical short id as the identity. `[current]` outranks `[pinned]`: the
 *  lower-priority chip yields whole instead of shrinking the title below a
 *  readable prefix. */
function identityCells(
  cells: number,
  shortId: string,
  current: boolean,
  pinned: boolean,
  scheduled: boolean,
  showId: boolean,
  titled: boolean,
): { readonly label: number; readonly id: number; readonly chip: number; readonly pinnedChip: number; readonly scheduledChip: number } {
  const chip = current && cells >= CURRENT_CHIP_CELLS + 1 ? CURRENT_CHIP_CELLS : 0
  const id = titled && showId && cells > chip + 2 + visibleWidth(shortId)
    ? 2 + visibleWidth(shortId)
    : 0
  // Pinned and scheduled are optional identity chips: each yields whole
  // before the disambiguating id or a readable title, never the reverse.
  const minimumLabel = titled ? MIN_TITLE_CELLS : 1
  const pinnedChip = pinned && cells - chip - id >= PINNED_CHIP_CELLS + minimumLabel ? PINNED_CHIP_CELLS : 0
  const scheduledChip = scheduled && cells - chip - id - pinnedChip >= SCHEDULED_CHIP_CELLS + minimumLabel
    ? SCHEDULED_CHIP_CELLS
    : 0
  return { label: Math.max(0, cells - chip - pinnedChip - scheduledChip - id), id, chip, pinnedChip, scheduledChip }
}

/** Compose the title-first identity: title (or the canonical short id when the
 *  sanitized title is empty), then only the necessary short id, then the whole
 *  current/pinned state chips. The caller has already reserved the cells. */
function composeIdentity(
  title: string | undefined,
  shortId: string,
  cells: number,
  options: { readonly selected: boolean; readonly showId: boolean; readonly current: boolean; readonly pinned: boolean; readonly scheduled: boolean },
): string {
  const titled = title !== undefined && title.trim() !== ''
  const split = identityCells(Math.max(0, cells), shortId, options.current, options.pinned, options.scheduled, options.showId, titled)
  const chip = `${split.chip === 0 ? '' : color.textMuted(` ${CURRENT_CHIP_TEXT}`)}${split.pinnedChip === 0 ? '' : color.textMuted(` ${PINNED_CHIP_TEXT}`)}${split.scheduledChip === 0 ? '' : color.textMuted(` ${SCHEDULED_CHIP_TEXT}`)}`
  if (!titled) {
    const label = truncateToWidth(shortId, Math.max(0, cells - split.chip - split.pinnedChip - split.scheduledChip), '…', false)
    return `${options.selected ? color.textStrong(label) : color.text(label)}${chip}`
  }
  const label = truncateToWidth(title, split.label, '…', false)
  const painted = options.selected ? color.textStrong(label) : color.text(label)
  const id = split.id === 0 ? '' : `  ${color.textDim(shortId)}`
  return `${painted}${id}${chip}`
}

/** The visible title prefix this row really paints in its identity slot before
 *  any disambiguating id is added. Two rows sharing it would be
 *  indistinguishable on screen, so only that colliding set keeps its short id. */
function identityTitlePrefix(
  title: string | undefined,
  shortId: string,
  cells: number,
  current: boolean,
  pinned: boolean,
  scheduled: boolean,
): string {
  if (title === undefined || title.trim() === '') return shortId
  const split = identityCells(Math.max(0, cells), shortId, current, pinned, scheduled, false, true)
  return truncateToWidth(title, split.label, '…', false)
}

/** Pad one already-truncated column to its exact cell budget. */
function padColumn(text: string, cells: number): string {
  const padding = cells - visibleWidth(text)
  return padding > 0 ? text + ' '.repeat(padding) : text
}

/** Right-align a trailing fact on one already-composed left label. */
function withTrailing(left: string, trailing: string, width: number): string {
  const room = width - visibleWidth(trailing)
  if (room <= 0) return truncateToWidth(left, width, '…', false)
  const clipped = truncateToWidth(left, room, '…', false)
  return `${clipped}${' '.repeat(Math.max(0, room - visibleWidth(clipped)))}${trailing}`
}

/** Keep the selected index inside its viewport with the smallest rebase. */
function rebaseOffset(offset: number, selected: number, count: number, viewport: number): number {
  if (viewport <= 0) return 0
  let next = offset
  if (selected < next) next = selected
  if (selected >= next + viewport) next = selected - viewport + 1
  return Math.min(Math.max(0, next), Math.max(0, count - viewport))
}

/** The disposable per-open Workspace membership projection. It is never
 *  persisted and never crosses an open; `order` only decides the label order
 *  of KNOWN workspaces and never creates a member from `order` alone. */
interface WorkspaceProjection {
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

const EMPTY_PROJECTION: WorkspaceProjection = {
  order: [],
  byId: new Map(),
  environmentsById: new Map(),
  pinned: [],
  proven: false,
}

function sameResources(
  left: readonly WorkspaceEnvironmentResource[],
  right: readonly WorkspaceEnvironmentResource[],
): boolean {
  return left.length === right.length
    && left.every((resource, index) => resource.kind === right[index]?.kind && resource.path === right[index]?.path)
}

/** Fold ONE official follow frame. Unknown `order` ids are ignored; an
 *  `upsert` appends a genuinely new WorkspaceId. */
function foldWorkspaceFrame(projection: WorkspaceProjection, frame: WorkspaceFactsFrame): WorkspaceProjection {
  switch (frame.type) {
    case 'baseline':
    case 'replace': {
      const byId = new Map<string, SessionWorkspaceFact>()
      const order: string[] = []
      for (const item of frame.items) {
        if (!byId.has(item.workspaceId)) order.push(item.workspaceId)
        byId.set(item.workspaceId, item)
      }
      const environmentsById = new Map<string, WorkspaceEnvironmentFact>()
      for (const environment of frame.environments ?? []) {
        environmentsById.set(environment.environmentId, environment)
      }
      return {
        order,
        byId,
        environmentsById,
        pinned: frame.pinnedSessionIds,
        proven: true,
      }
    }
    case 'upsert': {
      const byId = new Map(projection.byId)
      byId.set(frame.workspace.workspaceId, frame.workspace)
      const order = projection.byId.has(frame.workspace.workspaceId)
        ? projection.order
        : [...projection.order, frame.workspace.workspaceId]
      return {
        order,
        byId,
        environmentsById: projection.environmentsById,
        pinned: projection.pinned,
        proven: projection.proven,
      }
    }
    case 'environment': {
      const environmentsById = new Map(projection.environmentsById)
      environmentsById.set(frame.environment.environmentId, frame.environment)
      return { ...projection, environmentsById }
    }
    case 'environmentRemoved': {
      if (!projection.environmentsById.has(frame.environmentId)) return projection
      const environmentsById = new Map(projection.environmentsById)
      environmentsById.delete(frame.environmentId)
      return { ...projection, environmentsById }
    }
    case 'remove': {
      if (!projection.byId.has(frame.workspaceId)) return projection
      const byId = new Map(projection.byId)
      byId.delete(frame.workspaceId)
      return {
        order: projection.order.filter((id) => id !== frame.workspaceId),
        byId,
        environmentsById: projection.environmentsById,
        pinned: projection.pinned,
        proven: projection.proven,
      }
    }
    case 'order': {
      const known = frame.workspaceIds.filter((id) => projection.byId.has(id))
      const listed = new Set(known)
      return {
        order: [...known, ...projection.order.filter((id) => !listed.has(id))],
        byId: projection.byId,
        environmentsById: projection.environmentsById,
        pinned: projection.pinned,
        proven: projection.proven,
      }
    }
    case 'archived':
      // The accepted rows carry their own archive state; this renderer-local
      // membership projection never needs a second archive copy.
      return projection
    case 'pinned':
      // SB-4A: the pin set drives group leading/quota, so this projection must
      // carry the SAME official complete list the snapshot does.
      return { ...projection, pinned: frame.pinnedSessionIds }
    case 'invalidated':
      // The current generation's membership is no longer proven: drop it now
      // and keep the panel's flat fallback until a fresh baseline arrives.
      return EMPTY_PROJECTION
  }
}

/** One clickable Action Bar verb of the LAST painted frame. Every id maps onto
 *  an EXISTING panel method; the bar never grows a second navigation state. */
type SessionBarAction =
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
type WheelZoneKind = 'wheel-browse' | 'wheel-results' | 'wheel-reader' | 'wheel-inspector' | 'wheel-view'

/** One painted mouse target of the LAST frame. `xEnd` is inclusive and every
 *  range is the REAL painted cell range: a truncated/omitted target has none. */
interface HitRegion {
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

/** Whether one painted region is a wheel-only viewport row (never a click). */
function isWheelZone(kind: HitRegion['kind']): kind is WheelZoneKind {
  return kind === 'wheel-browse' || kind === 'wheel-results' || kind === 'wheel-reader' || kind === 'wheel-inspector' || kind === 'wheel-view'
}

/** One pane render: the painted lines plus the regions in pane coordinates. */
interface PaneRender {
  readonly lines: string[]
  readonly regions: readonly HitRegion[]
}

/** One physical Action Bar segment. A segment that carries an `action` is a
 *  clickable `Verb [Key]`; an action-less segment is an inert hint/fact that
 *  paints muted and never registers a hit region. */
type SessionBarSegment = ActionBarSegment & (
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

export class SessionWorkspacePanel implements Component {
  private readonly host: SessionWorkspacePanelHost
  private readonly options: SessionWorkspacePanelOptions
  private snapshot: SessionBrowserReadSnapshot = EMPTY_SNAPSHOT
  /** The one per-open Workspace membership projection (never persisted). */
  private workspaces: WorkspaceProjection = EMPTY_PROJECTION
  private workspaceRevisionSeen = -1
  private activityRevisionSeen = -1
  private workspaceError: string | undefined
  private nextCreateWorkspaceId: string | undefined
  private readonly workspaceExpanded = new Map<string, boolean>()
  private readonly workspaceHistoryLimit = new Map<string, number>()
  /** The LAST projected PiTUI tree (renderer-local, rebuilt from official facts). */
  private treeRowsCache: readonly PiTuiWorkspaceTreeRow[] = []

  /** The official Activity sample of ONE accepted roster revision. */
  private activity: readonly SessionActivityFact[] | undefined
  private status: ReadonlyMap<string, SessionBrowserStatusRow> | undefined
  private answerEligibility: readonly SessionBrowserAnswerEligibility[] | undefined
  private activityError: string | undefined
  /** The roster revision whose Activity sample was accepted OR failed last. */
  private activitySampleRevision = 0
  private defaultScope: 'current' | 'all'
  private focus: SessionWorkspaceFocus
  private searchMode: boolean
  /** The ONE typed browse selection. Every browse action derives its target by
   *  finding THIS id in the live projected rows; no second selected-* fact. */
  private selectedBrowseRowId: PiTuiWorkspaceTreeRow['id'] | undefined
  /** Whether the cursor was moved by the user. An automatic fallback may be
   *  replaced by the first official Folder once the baseline arrives; a real
   *  user selection is never stolen by a late baseline. */
  private browseSelectionUserOwned = false
  /** The search-results selection; never the browse selection. */
  private selectedSearchSessionId: string | undefined
  /** Whether the painted Load more matches footer row owns the cursor. */
  private searchMoreSelected = false
  /** Whether the last painted frame actually painted the Load more footer. */
  private lastPaintedSearchMore = false
  /** The result count frozen when the user requested the next page. */
  private searchLoadMoreAnchorCount: number | undefined
  /** The browse selection and scroll anchor saved across one global search. */
  private searchReturn: { readonly rowId: PiTuiWorkspaceTreeRow['id'] | undefined; readonly treeScrollAnchorId: string | undefined } | undefined
  /** The physical viewport offset and the painted row id it points at. The id
   *  is the anchor that survives reorders/inserts; the offset falls back only
   *  when the anchored row is gone. */
  private treeScrollOffset = 0
  private treeScrollAnchorId: string | undefined
  private lastPaintedListRows = 1
  /** The row ids actually painted in the LAST frame of each mode. Activation
   *  is admitted against this set, never against the logical roster: a row the
   *  current height/status budget did not paint cannot be opened by a blind
   *  Enter. */
  private lastPaintedBrowseIds: string[] = []
  private lastPaintedTreeIds: string[] = []
  private lastPaintedResultIds: string[] = []
  /** SB-3 page rows the LAST frame really painted: an Enter/click can never
   *  commit a row the current height did not paint. */
  private lastPaintedActionItems: readonly SessionActionItem[] = []
  private lastPaintedViewOptions: readonly SessionBrowserViewOptionId[] = []
  private lastPaintedConfirmCancel = false
  private lastPaintedConfirmStop = false
  /** The visible-title collisions of THIS frame's real identity slots. Only a
   *  colliding row keeps its short Session id; there is no persistent map and no
   *  render-triggered IO. */
  private browseIdentityIds: ReadonlySet<string> = new Set()
  private searchIdentityIds: ReadonlySet<string> = new Set()
  /** The ordered groups of the last painted frame (the stable tie-break for
   *  rows whose official `updatedAt` collides). */
  private paintedGroups: readonly SessionWorkspaceGroupView[] = []
  /** The one raw search editor. Programmatic seeds are fenced by
   *  `applyingSeed`, so only a real text change reaches the read owner. */
  private readonly searchInput = new Input({ prompt: 'Search: ' })
  /** The ONE raw title editor of the same-lease Rename page. Its value is the
   *  raw durable title; rendering is display-sanitized without rewriting it. */
  private readonly renameInput = new Input({ prompt: 'Title: ' })
  private renamePage: SessionRenamePage | undefined
  /** The ONE tagged title editor narrowed to its Folder variant (never a
   *  second page or state). */
  private folderRenamePage(): Extract<SessionRenamePage, { kind: 'folder' }> | undefined {
    return this.renamePage?.kind === 'folder' ? this.renamePage : undefined
  }
  private sessionRenamePage(): Extract<SessionRenamePage, { kind: 'session' }> | undefined {
    return this.renamePage?.kind === 'session' ? this.renamePage : undefined
  }
  private renameSubmitting = false
  private renameInputPainted = false
  /** Whether the last frame really painted the readable Save segment. A
   *  short/narrow frame that dropped it must not save on an unseen key. */
  private renameSavePainted = false
  private renameInputDisplaySafe = true
  private lastRenameInputWidth = 0
  /** The ONE per-open inline Host-directory editor; `undefined` means the
   *  editor is closed. It owns the private Input, the Host home read and the
   *  latest prefix query generation. */
  private directoryChooser: HostDirectoryChooser | undefined
  private directorySubmitting = false
  /** Whether the CURRENT frame really painted the editable Host path line.
   *  A tiny frame can have no body room; Enter must then not submit. */
  private directoryEditorPainted = false
  /** The candidate paths the LAST frame really painted. Tab/click admission is
   *  checked against this exact set, never against the logical query result. */
  private paintedDirectorySuggestionPaths: string[] = []
  private lastDirectoryInputWidth = 0
  /** Whether the LAST painted Input row was already display-safe (exact click mapping). */
  private directoryInputDisplaySafe = true
  /** ONE pending Folder-New dispatch. The object identity is the per-operation
   *  currentness fence: only the settle callback for THIS object may unlock
   *  New. A notice, timer or roster diff is never a settlement channel. */
  private newSessionPending: { readonly workspaceId: string } | undefined
  /** SB-3: the exact Session whose explicit Unarchive dispatch is in flight. */
  private unarchivePending: string | undefined
  private seedApplied = false
  private userEdited = false
  private applyingSeed = false
  private disposed = false
  /** Per-open dedupe for the one status message this panel owns. */
  private lastNotice: string | undefined
  private statusMessage: string | undefined
  /** Whether the inline editor's own status line reports an error. */
  private directoryStatusError = false
  /** The transient result-list scroll of THIS search, never a stored anchor. */
  private resultScroll = 0
  /** The ONE read-only `Space` Transcript Reader of a painted row. */
  private reader: SessionTranscriptReader | undefined
  /** The ONE full-width read-only Inspector reading; `undefined` = list mode. */
  private inspectorPage: SessionInspectorPage | undefined
  /** SB-3: the ONE same-lease Actions page of ONE painted Session row. */
  private actionsPage: SessionActionsPage | undefined
  /** SB-5: the same-lease Folder Actions/rename/confirm pages. Exactly one
   *  Session or Folder page stack owns the `actions`/`rename`/`confirm`
   *  seat at a time; a Folder page never carries a Session id. */
  private folderActionsPage: FolderActionsPage | undefined
  private folderConfirmPage: FolderConfirmPage | undefined
  private folderEnvPage: FolderEnvironmentPage | undefined
  private directoryChooserTarget: 'add-workspace' | 'folder-env' = 'add-workspace'
  private lastPaintedFolderEnvRows: string[] = []
  private lastPaintedFolderActionItems: readonly FolderActionItem[] = []
  /** The Move decision each painted row carried when the frame was drawn (the
   *  crossed Folder + the official anchor): a gesture commits THE PAINTED
   *  decision, and the shared dispatch cut re-proves it. */
  private paintedFolderMoves: Partial<Record<'move-up' | 'move-down', { readonly beforeWorkspaceId: string | undefined; readonly crossesWorkspaceId: string }>> = {}
  private lastPaintedFolderConfirm = false
  /** SB-3: the ONE Archived-sessions view page. */
  private viewPage: SessionViewPage | undefined
  /** SB-3: the explicit Stop-and-Archive confirmation. */
  private confirmPage: SessionConfirmPage | undefined
  /** Whether THIS frame really painted the Inspector page's own identity/body.
   *  A frame too short to paint it reports no target and advertises no scroll. */
  private inspectorPagePainted = false
  /** Whether THIS page frame really painted at least one scrollable body row.
   *  Its identity alone must never advertise a Scroll/Page key that does nothing. */
  private inspectorScrollPainted = false
  /** The selected Session whose inline Inspector this frame really painted (the
   *  two-column right pane). Used only for presentation-only repaint admission. */
  private lastPaintedInlineInspectorSessionId: string | undefined
  /** The body this frame really painted for the full-width page's own scroll. */
  private lastInspectorPageLines: readonly InspectorReadingLine[] = []
  private lastInspectorPageBodyRows = 0
  /** The per-open mouse gesture: one press identity, cleared by ANY content
   *  change of the last committed frame. */
  private pressed:
    | {
      readonly revision: number
      readonly kind: HitRegion['kind']
      readonly action: SessionBarAction | undefined
      readonly id: string | undefined
      readonly xStart: number
      readonly xEnd: number
      readonly line: number
      /** The LIVE terminal grant at press time. A resize before the next frame
       *  publishes revokes the gesture instead of replaying an old cell. */
      readonly rows: number
      readonly columns: number
    }
    | undefined
  /** The last frame this panel really painted, in panel-relative coordinates.
   *  The paint-time root grant is recorded beside the regions so a wheel that
   *  arrives at a terminal size this frame never covered is rejected. */
  private hitFrame: {
    readonly revision: number
    readonly regions: readonly HitRegion[]
    readonly rows: number
    readonly columns: number
  } = { revision: 0, regions: [], rows: 0, columns: 0 }
  /** Identifies the CONTENT of the last painted frame. The fork repaints the
   *  screen on the press half of a click, so a render counter would invalidate
   *  every genuine click; this revision advances only when the painted frame
   *  really changed (scroll, resize, scope, search, Activity, selection). */
  private frameRevision = 0
  private lastFrameSignature: string | undefined

  /** Commit ONE painted frame: its OWN content revision and its mouse hit map.
   *  Re-rendering identical content keeps the revision (a press-triggered
   *  repaint must not invalidate the gesture the user started). */
  private publishFrame(frame: string[], regions: readonly HitRegion[]): string[] {
    const signature = frame.join('\n')
    if (signature !== this.lastFrameSignature) {
      this.lastFrameSignature = signature
      this.frameRevision += 1
    }
    this.hitFrame = {
      revision: this.frameRevision,
      regions,
      rows: this.host.rows(),
      columns: this.host.columns(),
    }
    // PR2: report the ONE typed Session this frame really painted. The hit map
    // and the painted-id sets were committed above; the read owner owns the
    // debounce/dedup and never publishes from this render call.
    this.host.onInspectorSelection?.(this.inspectorTargetOfFrame())
    return frame
  }

  /** The exact typed Session target of the frame being published: a real
   *  painted main-Session row in Browse/Search results, or the SAME admitted
   *  id while its read-only Inspector identity page is really painted. Folder,
   *  Show more, New, Add, Reader, the inline directory editor, a page too short
   *  to paint its own body and any unpainted id are absent. */
  private inspectorTargetOfFrame(): SessionInspectorSelection | undefined {
    if (this.directoryEntryActive || this.focus === 'reader' || this.focus === 'folder-env') return undefined
    if (this.focus === 'inspector') {
      const page = this.inspectorPage
      if (page === undefined || !this.inspectorPagePainted) return undefined
      const listed = page.origin === 'search'
        ? this.snapshot.searchResults.some(result => result.row.id === page.sessionId)
        : this.view().listIds.includes(page.sessionId)
      return listed ? { sessionId: page.sessionId, origin: page.origin } : undefined
    }
    if (this.focus === 'actions') {
      if (this.folderActionsPage !== undefined) return undefined
      const page = this.actionsPage
      if (page === undefined || page.busy || this.lastPaintedActionItems.length === 0) return undefined
      if (!this.actionTargetAdmitted(page.sessionId, page.returnFocus)) return undefined
      const workspace = this.snapshot.workspace
      if (workspace !== undefined && workspace.baselineProven && workspace.revision !== page.viewRevision) return undefined
      const fact = this.frameView().rowsById.get(page.sessionId)
      if (fact === undefined || fact.archive !== page.archive || fact.pin !== page.pin) return undefined
      return {
        sessionId: page.sessionId,
        origin: page.returnFocus === 'search-results' ? 'search' : 'browse',
      }
    }
    if (this.focus === 'rename') {
      const page = this.sessionRenamePage()
      if (page === undefined || !this.actionTargetAdmitted(page.sessionId, page.returnFocus)) return undefined
      const workspace = this.snapshot.workspace
      if (workspace !== undefined && workspace.baselineProven && workspace.revision !== page.viewRevision) return undefined
      return {
        sessionId: page.sessionId,
        origin: page.returnFocus === 'search-results' ? 'search' : 'browse',
      }
    }
    if (this.searchMode) {
      const selected = this.selectedSearchSessionId
      return selected !== undefined && this.lastPaintedResultIds.includes(selected)
        ? { sessionId: selected, origin: 'search' }
        : undefined
    }
    const selected = this.selectedBrowseSessionId()
    return selected !== undefined && this.lastPaintedBrowseIds.includes(selected)
      ? { sessionId: selected, origin: 'browse' }
      : undefined
  }
  /** The ONE view of the frame being painted (built once per render). */
  private paintView: SessionWorkspaceView | undefined

  constructor(host: SessionWorkspacePanelHost, options: SessionWorkspacePanelOptions) {
    this.host = host
    this.options = options
    this.nextCreateWorkspaceId = options.currentWorkspaceId
    this.defaultScope = options.initialBrowseScope
    // Search and the inline path editor are mutually exclusive presentations:
    // the editor owns the keyboard while it is open. Resolve the editor state
    // FIRST so an initial `search + directoryEntry` open cannot keep both.
    const initialDirectoryEntry = options.initialDirectoryEntry === true
    this.searchMode = options.initialMode === 'search' && !initialDirectoryEntry
    this.focus = initialDirectoryEntry ? 'directory' : this.searchMode ? 'search' : 'list'
    if (initialDirectoryEntry) this.openDirectoryChooser(options.initialDirectoryPath)
  }

  /** Whether this panel has been released. The lease handle checks its own
   *  record as well; this flag only stops local reactions after dispose. */
  isDisposed(): boolean {
    return this.disposed
  }

  /** Ordinary snapshots refresh results and the roster. Only the one-shot
   *  `initialQuery` option may write the editor, and never after a real edit. */
  setSnapshot(snapshot: SessionBrowserReadSnapshot, options?: {
    readonly initialQuery?: string
    readonly inspectorOnly?: boolean
  }): void {
    if (this.disposed) return
    if (options?.inspectorOnly === true) {
      // Presentation-only data publication: never normalize the selection,
      // restart the editor/Activity revisions or advance any semantic target.
      // Repaint only when a real visible consumer (the inline Inspector or the
      // full-width page) may show this id's data — including a cleared/revoked
      // cut, so the previous id's numbers cannot linger on screen.
      this.snapshot = snapshot
      if (this.focus === 'inspector' || this.lastPaintedInlineInspectorSessionId !== undefined) this.host.requestRender()
      return
    }
    if (snapshot.listRevision !== this.activitySampleRevision) {
      // The roster was re-accepted: the previous sample belongs to the OLD
      // revision and may not be painted over the new one. An old positive
      // Pending is never a current answerability promise — the row falls back
      // to Unknown until THIS revision's sample is accepted.
      this.activity = undefined
      this.activityError = undefined
      this.activityRevisionSeen = -1
    }
    if (snapshot.workspace !== undefined && snapshot.workspace.revision !== this.workspaceRevisionSeen) {
      this.workspaceRevisionSeen = snapshot.workspace.revision
      const projection: WorkspaceProjection = {
        order: snapshot.workspace.facts.map(fact => fact.workspaceId),
        byId: new Map(snapshot.workspace.facts.map(fact => [fact.workspaceId, fact] as const)),
        environmentsById: new Map((snapshot.workspace.environments ?? [])
          .map(fact => [fact.environmentId, fact] as const)),
        pinned: snapshot.workspace.pinnedSessionIds,
        proven: snapshot.workspace.baselineProven,
      }
      this.workspaces = projection
      this.workspaceError = snapshot.workspace.error
      this.activity = snapshot.workspace.activity
      this.activityError = snapshot.workspace.activityError
      this.answerEligibility = snapshot.workspace.answerEligibility
      this.activitySampleRevision = snapshot.workspace.activityRevision ?? 0
      this.recomputeCurrentWorkspaceNotice()
    }
    const activitySnapshot = snapshot.workspace
    if (activitySnapshot !== undefined
      && activitySnapshot.activityRevision !== undefined
      && activitySnapshot.activityRosterRevision === snapshot.listRevision
      && activitySnapshot.activityRevision !== this.activityRevisionSeen) {
      this.activityRevisionSeen = activitySnapshot.activityRevision
      this.activity = activitySnapshot.activity
      this.activityError = activitySnapshot.activityError
      this.activitySampleRevision = snapshot.listRevision
    }
    // The Client-root answer eligibility is a LIVE gate, not a sample: every
    // publication carries its exact current value, and a revocation must drop
    // a Needs row in THIS frame even when the Activity revision did not move.
    if (activitySnapshot !== undefined) this.answerEligibility = activitySnapshot.answerEligibility
    this.status = snapshot.status?.rows
    this.snapshot = snapshot
    // An EMPTY seed is not a search: the bare `/sessions` command carries one
    // only because its command edge always passes a trimmed argument.
    if (options?.initialQuery !== undefined && options.initialQuery !== '' && !this.seedApplied && !this.userEdited) {
      this.seedApplied = true
      this.applyingSeed = true
      try {
        this.searchInput.setValue(options.initialQuery)
      } finally {
        this.applyingSeed = false
      }
      this.enterSearch('search')
    }
    this.ensureSelection()
    this.host.requestRender()
  }

  /** Publish ONE accepted official Activity sample for one roster revision.
   *  Every row STATUS and its group membership change IMMEDIATELY: a revoked
   *  answerability must never be painted as a live `Needs attention` row, not
   *  even for one frame. The cursor and the scroll anchor are preserved by
   *  Session id, so an Activity refresh never moves the selection to another
   *  Session. */
  setActivityFacts(input: SessionWorkspaceActivityFacts): void {
    if (this.disposed) return
    // A sample (including a re-published eligibility with its older facts) is
    // valid ONLY for the roster revision it was read from: a late publication
    // must never mix old facts into a newer list.
    if (input.listRevision !== this.snapshot.listRevision) return
    this.activity = input.facts
    this.answerEligibility = input.answerEligibility
    this.activityError = undefined
    this.activitySampleRevision = input.listRevision
    this.applyActivityChange()
  }

  /** A failed Activity sample: ONE visible nonfatal fact; the roster, the
   *  search and Reader stay usable and every activity fact becomes Unknown. */
  activityUnavailable(message: string): void {
    if (this.disposed) return
    this.activity = undefined
    this.activityError = message
    this.activitySampleRevision = this.snapshot.listRevision
    this.applyActivityChange()
  }

  /** Apply ONE official Workspace follow frame. Only the membership projection
   *  and the Current-intent notice change; Session rows stay the read owner's. */
  updateWorkspaces(frame: WorkspaceFactsFrame): void {
    if (this.disposed) return
    this.workspaces = foldWorkspaceFrame(this.workspaces, frame)
    this.recomputeCurrentWorkspaceNotice()
    this.ensureSelection()
    this.host.requestRender()
  }

  /** A failed/closed Workspace stream is ONE visible state; the Session list
   *  and search stay usable in All and no membership may be claimed. */
  workspaceUnavailable(message: string): void {
    if (this.disposed) return
    this.workspaceError = message
    this.workspaces = EMPTY_PROJECTION
    this.recomputeCurrentWorkspaceNotice()
    // The stream failure IS the current membership fact. A one-time missing/lost
    // Current notice that this same open set earlier is now superseded by
    // it; painting both would state two membership facts in one frame.
    if (this.lastNotice === 'current-workspace-unavailable' || this.lastNotice === 'current-workspace-lost') {
      this.lastNotice = undefined
      this.statusMessage = undefined
    }
    this.ensureSelection()
    this.host.requestRender()
  }

  invalidate(): void {
    // A live palette switch changes the Markdown theme's concrete SGR, while
    // Markdown.render caches its already-styled lines by source+width. Drop
    // that cache before the theme-driven repaint; a bare render is not enough.
    const reader = this.reader
    if (reader?.state.kind === 'ready') reader.state.document.invalidate()
    this.searchInput.invalidate()
  }

  dispose(): void {
    this.disposed = true
    this.searchMoreSelected = false
    this.lastPaintedSearchMore = false
    this.searchLoadMoreAnchorCount = undefined
    const reader = this.reader
    this.reader = undefined
    reader?.controller.abort()
    this.pressed = undefined
    const environmentPage = this.folderEnvPage
    this.folderEnvPage = undefined
    environmentPage?.checkController?.abort()
    this.closeDirectoryChooser(false)
    this.retireFolderActions()
  }

  // ── Pure view ────────────────────────────────────────────────────────────

  private workspaceFacts(): readonly SessionWorkspaceFact[] {
    const facts: SessionWorkspaceFact[] = []
    for (const workspaceId of this.workspaces.order) {
      const fact = this.workspaces.byId.get(workspaceId)
      if (fact !== undefined) facts.push(fact)
    }
    return facts
  }

  /** The view of the frame being painted; falls back to a fresh build when a
   *  handler asks outside a paint. */
  private frameView(): SessionWorkspaceView {
    return this.paintView ?? this.view()
  }

  /** The Sessionless chooser always presents the Workspace projection; the
   *  user's saved grouping is not overwritten and applies again to an ordinary
   *  Browser open. */
  private effectiveGroupMode(): SessionBrowserGroupMode {
    return this.chooserMode() ? 'workspace' : this.snapshot.groupMode ?? 'workspace'
  }

  private effectiveSortMode(): SessionBrowserSortMode {
    return this.snapshot.sortMode ?? 'activity'
  }

  private view(priorIdOrder?: readonly string[]): SessionWorkspaceView {
    return buildSessionWorkspaceView({
      rows: this.snapshot.rows,
      archiveFilter: this.snapshot.archiveFilter,
      groupMode: this.effectiveGroupMode(),
      sortMode: this.effectiveSortMode(),
      activity: this.activity,
      status: this.status,
      answerEligibility: this.answerEligibility,
      workspaces: this.workspaceFacts(),
      workspaceBaselineProven: this.workspaces.proven,
      pinnedSessionIds: this.workspaces.pinned,
      ...(this.snapshot.scheduledSessionIds === undefined
        ? {}
        : { scheduledSessionIds: this.snapshot.scheduledSessionIds }),
      currentSessionId: this.options.currentSessionId,
      ...(this.options.currentSessionId === undefined && this.nextCreateWorkspaceId !== undefined
        ? { nextCreateWorkspaceId: this.nextCreateWorkspaceId }
        : {}),
      ...(priorIdOrder === undefined ? {} : { priorIdOrder }),
    })
  }

  /** The real eligible corpus count of the current mode. Flat has no Folder
   *  groups, so summing group ids would paint 0; every mode's `listIds` is the
   *  ONE eligible corpus and never double-counts. */
  private visibleSessionCount(view: SessionWorkspaceView = this.frameView()): number {
    return view.listIds.length
  }

  /** The groups to paint: ALWAYS the live classification. An Activity update
   *  is a fact change, never a deferred animation. */
  private displayGroups(view: SessionWorkspaceView): readonly SessionWorkspaceGroupView[] {
    return view.groups
  }

  /** The ONE reaction to a new Activity sample or a lost eligibility: repaint
   *  the live facts and keep the cursor on its own Session id. */
  private applyActivityChange(): void {
    this.ensureSelection()
    this.host.requestRender()
  }

  /** Re-derive the ONE Current Workspace notice after each official frame. */
  private recomputeCurrentWorkspaceNotice(): void {
    if (!this.workspaces.proven) return
    const current = currentWorkspaceOf(this.workspaceFacts(), this.options.currentSessionId)
    if (current !== undefined) {
      if (this.lastNotice === 'current-workspace-unavailable' || this.lastNotice === 'current-workspace-lost') {
        this.lastNotice = undefined
        this.statusMessage = undefined
      }
      return
    }
    if (this.options.currentSessionId !== undefined && this.defaultScope === 'current') {
      this.notifyOnce('current-workspace-unavailable', 'Current workspace unavailable — showing all workspaces')
      this.defaultScope = 'all'
    }
  }
  private officialWorkspaceIds(): ReadonlySet<string> {
    return new Set(this.workspaces.byId.keys())
  }

  /** The ONE projected PiTUI tree of this frame: the shared visible official
   *  rows plus only the action rows this open can really reach. */
  private treeRows(view: SessionWorkspaceView = this.view()): readonly PiTuiWorkspaceTreeRow[] {
    const selected = this.treeRowsCache.find(row => row.id === this.selectedBrowseRowId)
    const selectedSessionId = selected?.kind === 'session' ? selected.sessionId : undefined
    const base = visibleWorkspaceBrowserRows(view, {
      expanded: this.workspaceExpanded,
      historyLimit: this.workspaceHistoryLimit,
    }, selectedSessionId, this.options.currentSessionId)
    const rows = projectPiTuiWorkspaceTree(base, this.officialWorkspaceIds(), {
      mode: this.options.initialDirectoryChooser === true ? 'choose-directory' : 'browse',
      canAddDirectory: this.host.onAddDirectory !== undefined,
      canNewSession: this.host.onNewSession !== undefined,
      currentQuietBlankWorkspaceId: view.currentQuietBlankWorkspaceId,
    })
    this.treeRowsCache = rows
    return rows
  }

  private treeRowById(id: string | undefined): PiTuiWorkspaceTreeRow | undefined {
    return id === undefined ? undefined : this.treeRowsCache.find(row => row.id === id)
  }

  private selectedBrowseRow(): PiTuiWorkspaceTreeRow | undefined {
    return this.treeRowById(this.selectedBrowseRowId)
  }

  private selectedBrowseSessionId(): string | undefined {
    const row = this.selectedBrowseRow()
    return row?.kind === 'session' ? row.sessionId : undefined
  }

  /** The EXACT typed row a painted selected-row bar action belongs to. It must
   *  agree with the region's captured target at activation time. */
  private currentBarTargetId(): string | undefined {
    if (this.searchMode && this.focus === 'search-results') return this.selectedSearchSessionId
    const row = this.selectedBrowseRow()
    if (row === undefined) return undefined
    return row.kind === 'session' ? row.sessionId : row.id
  }

  private folderRowOf(row: PiTuiWorkspaceTreeRow): PiTuiWorkspaceTreeRow | undefined {
    if (row.kind === 'folder') {
      if (row.parentWorkspaceId === undefined) return undefined
      return this.treeRowsCache.find(candidate => candidate.kind === 'folder' && candidate.workspaceId === row.parentWorkspaceId)
    }
    if (row.kind === 'addDirectory') return undefined
    return this.treeRowsCache.find(candidate => candidate.kind === 'folder' && candidate.workspaceId === row.workspaceId)
  }

  /** The initial selection from the CURRENT official facts only. */
  private initialBrowseRowId(
    rows: readonly PiTuiWorkspaceTreeRow[],
    view: SessionWorkspaceView,
  ): PiTuiWorkspaceTreeRow['id'] | undefined {
    if (this.options.currentSessionId !== undefined) {
      const current = rows.find(row => row.kind === 'session' && row.sessionId === this.options.currentSessionId)
      if (current !== undefined) return current.id
    }
    const currentFolder = view.currentWorkspaceId === undefined
      ? undefined
      : rows.find(row => row.kind === 'folder' && row.workspaceId === view.currentWorkspaceId)
    if (currentFolder !== undefined) return currentFolder.id
    const nextFolder = view.nextCreateWorkspaceId === undefined
      ? undefined
      : rows.find(row => row.kind === 'folder' && row.workspaceId === view.nextCreateWorkspaceId)
    if (nextFolder !== undefined) return nextFolder.id
    const firstFolder = rows.find(row => row.kind === 'folder')
    if (firstFolder !== undefined) return firstFolder.id
    const add = rows.find(row => row.kind === 'addDirectory')
    if (add !== undefined) return add.id
    return rows[0]?.id
  }

  /** The nearest surviving Folder to a row that disappeared, preferring the
   *  row that used to FOLLOW it (the original visual position). */
  private nearestFolderId(
    previous: readonly PiTuiWorkspaceTreeRow[],
    removedIndex: number,
    rows: readonly PiTuiWorkspaceTreeRow[],
  ): PiTuiWorkspaceTreeRow['id'] | undefined {
    const ids = new Set(rows.map(row => row.id))
    for (let index = removedIndex; index < previous.length; index += 1) {
      const candidate = previous[index]
      if (candidate?.kind === 'folder' && ids.has(candidate.id)) return candidate.id
    }
    for (let index = Math.min(removedIndex, previous.length - 1); index >= 0; index -= 1) {
      const candidate = previous[index]
      if (candidate?.kind === 'folder' && ids.has(candidate.id)) return candidate.id
    }
    return undefined
  }

  /** Whether the captured page's exact Session is still in the SAME admitted
   *  Browse/Search corpus. A Workspace revision cannot prove roster/search
   *  membership, so the page and every write admission use this predicate. */
  private actionTargetAdmitted(sessionId: string, returnFocus: 'list' | 'search-results'): boolean {
    return returnFocus === 'search-results'
      ? this.snapshot.searchResults.some(result => result.row.id === sessionId)
      : this.view().listIds.includes(sessionId)
  }

  /** Whether this captured page actually paints a pin/unpin verb. Pages whose
   *  pin fact was unknown (or whose capability is absent) keep the existing
   *  archive-only page behavior. */
  private pinOfferedBy(page: SessionActionsPage): boolean {
    if (page.pin === 'pinned') return this.host.onUnpinSession !== undefined
    if (page.pin === 'unpinned') return this.host.onPinSession !== undefined
    return false
  }

  /** A non-busy pin page belongs to the exact accepted view revision and pin
   *  fact it captured. A newer revision, lost proof, or changed archive/pin
   *  fact makes the painted verb stale. */
  private stalePinPage(view: SessionWorkspaceView, page: SessionActionsPage): boolean {
    if (page.busy || !this.pinOfferedBy(page)) return false
    const workspace = this.snapshot.workspace
    if (workspace === undefined || !workspace.baselineProven) return true
    if (workspace.revision !== page.viewRevision) return true
    const fact = view.rowsById.get(page.sessionId)
    if (fact === undefined) return false
    return fact.archive !== page.archive || fact.pin !== page.pin
  }

  /** Final synchronous admission after the busy repaint: the page, seat,
   *  captured revision, corpus target and both metadata facts must still be
   *  exactly the ones the user committed. This never promotes a newer live
   *  revision as proof for the earlier painted row. */
  private pinAdmissionCurrent(page: SessionActionsPage): boolean {
    if (this.disposed || this.actionsPage !== page || this.focus !== 'actions') return false
    const workspace = this.snapshot.workspace
    if (workspace === undefined || !workspace.baselineProven || workspace.revision !== page.viewRevision) return false
    const fact = this.view().rowsById.get(page.sessionId)
    if (fact === undefined) return false
    if (fact.archive !== page.archive || fact.pin !== page.pin) return false
    return this.actionTargetAdmitted(page.sessionId, page.returnFocus)
  }

  /** SB-4C: the renderer-local live proof of the ORIGINAL Fork gesture. It
   *  deliberately reuses the ordinary page/seat/painted-target admission and
   *  adds no copied revision/format snapshot: the read owner owns the accepted
   *  row/query proof and the action owner owns the live root archive fact. */
  private forkAdmissionCurrent(page: SessionActionsPage): boolean {
    if (this.disposed || this.actionsPage !== page || this.focus !== 'actions') return false
    return this.actionTargetAdmitted(page.sessionId, page.returnFocus)
  }

  private archiveOutcomeStatus(outcome: SessionArchiveActionOutcome): string {
    if (outcome.kind === 'stale') return 'Archive unavailable — view changed'
    if (outcome.kind === 'needs-confirmation') return 'Not archived · Session is still active'
    return outcome.notice
  }

  /** Keep a surviving typed selection; only a selection that left the visible
   *  tree is re-anchored (a late projection never resets the cursor). */
  private ensureSelection(): void {
    const view = this.view()
    const resultIds = this.snapshot.searchResults.map(result => result.row.id)
    // SB-5: the same-lease environment page is a snapshot of one accepted
    // default environment. A lost proof, changed binding or deleted environment
    // retires the page (and any chooser opened from it) back to Browse.
    const environmentPage = this.folderEnvPage
    if (environmentPage !== undefined && !environmentPage.busy
      && !this.folderEnvironmentCurrent(environmentPage)) {
      environmentPage.checkController?.abort()
      environmentPage.checkController = undefined
      if (this.directoryChooser !== undefined && this.directoryChooserTarget === 'folder-env') {
        this.closeDirectoryChooser(false)
      }
      this.closeFolderEnvironment(false)
      this.focus = 'list'
      this.statusMessage = 'Workspace folders unavailable — view changed'
    } else if (environmentPage !== undefined && !environmentPage.busy
      && !environmentPage.edited && this.folderEnvironmentCurrent(environmentPage)) {
      const latest = this.workspaces.environmentsById.get(environmentPage.environmentId)?.resources
      if (latest !== undefined) {
        const nextResources = latest.map(resource => ({ kind: 'dir' as const, path: resource.path }))
        if (!sameResources(environmentPage.baselineResources, nextResources)) {
          environmentPage.baselineResources = nextResources
          environmentPage.draftResources = [...nextResources]
          environmentPage.selectedIndex = Math.min(environmentPage.selectedIndex, nextResources.length)
          environmentPage.checkController?.abort()
          environmentPage.checkController = undefined
          environmentPage.unavailablePaths = new Set()
          this.startEnvironmentCheck(environmentPage)
        }
      }
    }
    // SB-5: a Folder page is a snapshot of the accepted root revision. Once a
    // newer accepted view (or a lost proof) retires it, the page returns to
    // Browse; the typed selection survives and a pending request keeps its page
    // until its own settlement.
    const folderActions = this.folderActionsPage
    if (folderActions !== undefined) {
      const fact = this.workspaces.byId.get(folderActions.workspaceId)
      if (fact !== undefined) {
        folderActions.title = fact.title
        folderActions.path = fact.path
      }
    }
    if (this.focus === 'actions' && folderActions !== undefined && folderActions.busy !== true
      && this.folderPageStale(folderActions)) {
      this.retireFolderActions()
      this.folderConfirmPage = undefined
      this.focus = 'list'
    }
    const folderRename = this.folderRenamePage()
    if (folderRename !== undefined && !this.renameSubmitting && this.folderPageStale(folderRename)) {
      this.renamePage = undefined
      this.renameSubmitting = false
      this.retireFolderActions()
      this.focus = 'list'
      this.statusMessage = 'Rename unavailable — view changed'
    }
    const renamePage = this.sessionRenamePage()
    if (renamePage !== undefined && !this.renameSubmitting
      && (!this.actionTargetAdmitted(renamePage.sessionId, renamePage.returnFocus)
        || (this.snapshot.workspace !== undefined
          && this.snapshot.workspace.baselineProven
          && this.snapshot.workspace.revision !== renamePage.viewRevision))) {
      this.renamePage = undefined
      this.renameSubmitting = false
      this.actionsPage = undefined
      this.confirmPage = undefined
      if (this.focus === 'rename' || this.focus === 'actions' || this.focus === 'confirm') {
        this.focus = renamePage.returnFocus
      }
      this.statusMessage = 'Rename unavailable — view changed'
    }
    const confirmPage = this.confirmPage
    if (confirmPage !== undefined
      && !this.actionTargetAdmitted(confirmPage.sessionId, confirmPage.returnFocus)) {
      this.confirmPage = undefined
      if (this.focus === 'confirm') this.focus = confirmPage.returnFocus
    }
    // SB-4A: a non-busy pin/unpin page is a snapshot of the accepted root
    // revision and pin fact. Once a newer accepted view (or a lost proof)
    // makes that offer stale, retire the page back to its legal context
    // instead of painting the old verb as still legal. The selection survives;
    // a pending request keeps its page until its own settlement.
    const stalePin = this.actionsPage
    // Scope this SB-4A rule to the ACTUAL Actions seat. A danger confirmation
    // is a different owner with its own lifetime and pending stop settlement;
    // an unrelated pin/Workspace revision must never retire it. The same
    // normalization runs when Cancel returns to the parent Actions page.
    if (this.focus === 'actions' && this.confirmPage === undefined
      && stalePin !== undefined && this.stalePinPage(view, stalePin)) {
      this.actionsPage = undefined
      this.focus = stalePin.returnFocus
    }
    const actionsPage = this.actionsPage
    if (actionsPage !== undefined
      && !this.actionTargetAdmitted(actionsPage.sessionId, actionsPage.returnFocus)) {
      this.actionsPage = undefined
      this.confirmPage = undefined
      if (this.focus === 'actions' || this.focus === 'confirm') this.focus = actionsPage.returnFocus
    }
    // A Reader pins its OWN Session id. If that Session is no longer listed (a
    // roster refresh, a search change or another Client removing it), the
    // Reader exits to its previous focus and aborts the one read; it must never
    // silently show — or switch to — whatever row the selection re-anchored to.
    if (this.reader !== undefined && !(this.searchMode ? resultIds : view.listIds).includes(this.reader.sessionId)) {
      const returnFocus = this.reader.returnFocus
      this.reader.controller.abort()
      this.reader = undefined
      if (this.focus === 'reader') this.focus = returnFocus
      this.host.requestRender()
    }
    // The full-width Inspector page pins the SAME admitted id. If it leaves the
    // accepted roster/search state, leave the page and run the normal selection
    // fallback — never keep reading a vanished target and never silently swap
    // the page to whatever row the fallback selects.
    const inspectorPage = this.inspectorPage
    if (inspectorPage !== undefined
      && !(inspectorPage.origin === 'search' ? resultIds : view.listIds).includes(inspectorPage.sessionId)) {
      this.inspectorPage = undefined
      if (this.focus === 'inspector') this.focus = inspectorPage.returnFocus
    }
    if (this.searchMode) {
      // The visible rows ARE the Host+metadata results; the browse selection
      // and anchor stay untouched until the user leaves the search.
      if (this.searchLoadMoreAnchorCount !== undefined
        && resultIds.length > this.searchLoadMoreAnchorCount) {
        this.selectedSearchSessionId = this.snapshot.searchResults[this.searchLoadMoreAnchorCount]!.row.id
        this.searchMoreSelected = false
        this.searchLoadMoreAnchorCount = undefined
      }
      if (this.snapshot.searchLoadingMore !== true && this.snapshot.searchState !== 'loading') {
        this.searchLoadMoreAnchorCount = undefined
      }
      if (resultIds.length === 0) {
        this.selectedSearchSessionId = undefined
        this.searchMoreSelected = false
        this.searchLoadMoreAnchorCount = undefined
        return
      }
      if (this.searchMoreSelected) {
        if (!this.searchLoadMoreOffered() || this.snapshot.searchLoadingMore === true) {
          this.searchMoreSelected = false
          if (!this.searchLoadMoreOffered()) this.searchLoadMoreAnchorCount = undefined
          this.selectedSearchSessionId = resultIds[resultIds.length - 1]!
        }
        return
      }
      if (!resultIds.includes(this.selectedSearchSessionId ?? '')) this.selectedSearchSessionId = resultIds[0]!
      return
    }
    const previous = this.treeRowsCache
    const previousSelection = this.selectedBrowseRowId
    const rows = this.treeRows(view)
    if (rows.some(row => row.id === previousSelection)) {
      // An AUTOMATIC fallback (loading frame / flat pre-baseline roster) yields
      // to the preferred CURRENT Session / next-create / first official Folder
      // once the real tree arrives. A cursor the USER moved is never stolen by
      // a late projection or baseline.
      if (!this.browseSelectionUserOwned) {
        this.selectedBrowseRowId = this.initialBrowseRowId(rows, view)
      }
      return
    }
    let nextId: PiTuiWorkspaceTreeRow['id'] | undefined
    if (previousSelection !== undefined) {
      const previousIndex = previous.findIndex(row => row.id === previousSelection)
      const previousRow = previousIndex < 0 ? undefined : previous[previousIndex]
      const parent = previousRow === undefined ? undefined : this.folderRowOf(previousRow)
      if (parent !== undefined && rows.some(row => row.id === parent.id)) nextId = parent.id
      else if (previousIndex >= 0) nextId = this.nearestFolderId(previous, previousIndex, rows)
    }
    this.selectedBrowseRowId = nextId ?? this.initialBrowseRowId(rows, view)
  }

  private notifyOnce(key: string, message: string): void {
    if (this.lastNotice === key) return
    this.lastNotice = key
    this.statusMessage = message
  }

  // ── Input ───────────────────────────────────────────────────────────────

  handleInput(data: string): void {
    if (this.disposed) return
    if (this.directoryEntryActive) {
      this.handleDirectoryInput(data)
      return
    }
    if (this.focus === 'rename') {
      this.handleRenameInput(data)
      return
    }
    if (matchesKey(data, Key.escape)) {
      this.handleEscape()
      return
    }
    if (this.focus === 'folder-env') {
      if (this.folderEnvPage !== undefined) this.handleFolderEnvironmentInput(data)
      return
    }
    if (this.focus === 'actions') {
      if (this.folderActionsPage !== undefined) this.handleFolderActionsInput(data)
      else this.handleActionsInput(data)
      return
    }
    if (this.focus === 'view') {
      this.handleViewInput(data)
      return
    }
    if (this.focus === 'confirm') {
      if (this.folderConfirmPage !== undefined) this.handleFolderConfirmInput(data)
      else this.handleConfirmInput(data)
      return
    }
    // F3/F4 are root list/result chords: the search editor, Reader, Inspector
    // and inline path editor keep their own keyboard and never cross seats.
    if (this.focus === 'list' || this.focus === 'search-results') {
      if (matchesKey(data, SESSION_WORKSPACE_CHORDS.actions.keys[0])) {
        if (this.selectedBrowseRow()?.kind === 'folder' && this.focus === 'list') this.openFolderActions()
        else this.openActions()
        return
      }
      if (matchesKey(data, SESSION_WORKSPACE_CHORDS.view.keys[0])) {
        this.openView()
        return
      }
    }
    if (this.focus === 'search') {
      this.handleSearchInput(data)
      return
    }
    if (this.focus === 'reader') {
      this.handleReaderInput(data)
      return
    }
    if (this.focus === 'inspector') {
      this.handleInspectorInput(data)
      return
    }
    if (this.focus === 'search-results') {
      this.handleResultsInput(data)
      return
    }
    this.handleListInput(data)
    this.host.requestRender()
  }

  private handleEscape(): void {
    if (this.focus === 'folder-env') {
      if (this.folderEnvPage !== undefined && this.folderEnvPage.busy !== true) this.closeFolderEnvironment(true)
      return
    }
    if (this.focus === 'confirm') {
      // An already dispatched stop/archive/removal cannot be cancelled by
      // leaving the page; its ONE result still settles the notice.
      if (this.folderConfirmPage !== undefined) {
        if (this.folderConfirmPage.busy !== true) this.closeFolderConfirm()
        return
      }
      if (this.confirmPage?.busy !== true) this.closeConfirm()
      return
    }
    if (this.focus === 'actions') {
      if (this.folderActionsPage !== undefined) {
        if (this.folderActionsPage.busy !== true) this.closeFolderActions()
        return
      }
      if (this.actionsPage?.busy !== true) this.closeActions()
      return
    }
    if (this.focus === 'view') {
      this.closeView()
      return
    }
    if (this.focus === 'inspector') {
      this.closeInspector()
      return
    }
    if (this.focus === 'reader') {
      this.closeReader()
      return
    }
    if (this.focus === 'search-results') {
      this.focus = 'search'
      this.host.requestRender()
      return
    }
    if (this.searchMode) {
      this.leaveSearch()
      return
    }
    this.host.onClose()
  }

  /** `Space` opens the ONE full-width Reader of the selected PAINTED Session row only. */
  private openReader(): void {
    if (this.focus !== 'list' && this.focus !== 'search-results') return
    if (this.snapshot.resumePending) return
    const target = this.focus === 'search-results' ? this.selectedSearchSessionId : this.selectedBrowseSessionId()
    if (target === undefined) return
    const painted = this.focus === 'search-results' ? this.lastPaintedResultIds : this.lastPaintedBrowseIds
    if (!painted.includes(target)) return
    const reader: SessionTranscriptReader = {
      sessionId: target,
      returnFocus: this.focus === 'search-results' ? 'search-results' : 'list',
      controller: new AbortController(),
      state: { kind: 'loading' },
      scrollRow: 0,
    }
    this.reader = reader
    this.focus = 'reader'
    this.host.requestRender()
    // A reentrant close during the paint request owns the newer state: the
    // captured Reader is already invalid and must never start its read.
    if (this.reader !== reader || reader.controller.signal.aborted || this.disposed) return
    let pending: Promise<SessionMarkdownReadResult>
    try {
      pending = this.host.readMarkdown(reader.sessionId, reader.controller.signal)
    } catch (error) {
      this.failReader(reader, error)
      return
    }
    pending.then(
      result => this.settleReader(reader, result),
      error => this.failReader(reader, error),
    ).catch(error => this.failReader(reader, error))
  }

  private closeReader(requestRender = true): void {
    const reader = this.reader
    if (reader === undefined) return
    this.reader = undefined
    this.focus = reader.returnFocus
    reader.controller.abort()
    if (requestRender && !this.disposed) this.host.requestRender()
  }

  /** The ONE async currentness fence of the captured Reader object. */
  private readerCurrent(reader: SessionTranscriptReader): boolean {
    if (this.disposed || this.reader !== reader || reader.controller.signal.aborted) return false
    const listed = this.searchMode
      ? this.snapshot.searchResults.map(result => result.row.id)
      : this.view().listIds
    return listed.includes(reader.sessionId)
  }

  private settleReader(reader: SessionTranscriptReader, result: SessionMarkdownReadResult): void {
    if (!this.readerCurrent(reader)) return
    if (result.kind === 'ready') {
      if (result.markdown.length > SESSION_READER_MAX_SOURCE_CODE_UNITS) {
        reader.state = { kind: 'too-large' }
        this.host.requestRender()
        return
      }
      const safe = sanitizeDisplayText(result.markdown)
      reader.state = {
        kind: 'ready',
        document: new Markdown(safe, 0, 0, markdownTheme, undefined, HOST_MARKDOWN_OPTIONS),
      }
      reader.scrollRow = 0
    } else {
      reader.state = { kind: result.kind }
    }
    this.host.requestRender()
  }

  private failReader(reader: SessionTranscriptReader, error: unknown): void {
    if (!this.readerCurrent(reader)) return
    if (isCancellation(error)) return
    const message = sanitizedPhysicalLine(safeErrorMessage(error))
    reader.state = {
      kind: 'error',
      message: message.length <= SESSION_READER_MAX_ERROR_CODE_UNITS
        ? message
        : `${message.slice(0, SESSION_READER_MAX_ERROR_CODE_UNITS)}…`,
    }
    this.host.requestRender()
  }

  private handleReaderInput(data: string): void {
    const reader = this.reader
    if (reader === undefined) return
    if (matchesKey(data, Key.up)) return this.scrollReader(-1)
    if (matchesKey(data, Key.down)) return this.scrollReader(1)
    if (matchesKey(data, Key.pageUp)) return this.scrollReader(-Math.max(1, this.lastPaintedListRows - 1))
    if (matchesKey(data, Key.pageDown)) return this.scrollReader(Math.max(1, this.lastPaintedListRows - 1))
    if (matchesKey(data, Key.home)) {
      reader.scrollRow = 0
      return this.host.requestRender()
    }
    if (matchesKey(data, Key.end)) {
      reader.scrollRow = Number.MAX_SAFE_INTEGER
      return this.host.requestRender()
    }
    if (data === ' ' || matchesKey(data, Key.space)) return this.closeReader()
    // Enter is deliberately inert: this surface never resumes, returns or
    // changes the Session from inside the Reader.
  }

  private scrollReader(delta: number): void {
    const reader = this.reader
    if (reader === undefined) return
    reader.scrollRow = Math.max(0, reader.scrollRow + delta)
    this.host.requestRender()
  }

  /** `F2`/the painted Inspect verb opens the ONE read-only Inspector page for
   *  the SAME typed Session row the list already reported. It changes no
   *  selection, starts no read of its own and never resumes a Session. */
  private openInspector(): void {
    if (this.focus !== 'list' && this.focus !== 'search-results') return
    // A chooser's job is to pick an existing Workspace, not read Sessions.
    if (this.chooserMode()) return
    if (this.snapshot.resumePending || this.newSessionPending !== undefined) return
    const target = this.focus === 'search-results' ? this.selectedSearchSessionId : this.selectedBrowseSessionId()
    if (target === undefined) return
    const painted = this.focus === 'search-results' ? this.lastPaintedResultIds : this.lastPaintedBrowseIds
    if (!painted.includes(target)) return
    const page: SessionInspectorPage = {
      sessionId: target,
      origin: this.searchMode ? 'search' : 'browse',
      returnFocus: this.focus === 'search-results' ? 'search-results' : 'list',
      anchor: undefined,
    }
    this.inspectorPage = page
    this.focus = 'inspector'
    this.host.requestRender()
  }

  private closeInspector(): void {
    const page = this.inspectorPage
    if (page === undefined) return
    this.inspectorPage = undefined
    this.focus = page.returnFocus
    this.host.requestRender()
  }

  /** The Inspector page scrolls its OWN reading body. Enter/Space/F2 are inert:
   *  this page never resumes, returns or writes a Session. */
  private handleInspectorInput(data: string): void {
    const page = this.inspectorPage
    if (page === undefined) return
    if (matchesKey(data, Key.up)) return this.scrollInspectorPage(-1)
    if (matchesKey(data, Key.down)) return this.scrollInspectorPage(1)
    if (matchesKey(data, Key.pageUp)) return this.scrollInspectorPage(-Math.max(1, this.lastPaintedListRows - 1))
    if (matchesKey(data, Key.pageDown)) return this.scrollInspectorPage(Math.max(1, this.lastPaintedListRows - 1))
    if (matchesKey(data, Key.home)) {
      page.anchor = { token: '', offset: 0, ordinal: 0 }
      return this.host.requestRender()
    }
    if (matchesKey(data, Key.end)) {
      page.anchor = { token: '', offset: 0, ordinal: Number.MAX_SAFE_INTEGER }
      return this.host.requestRender()
    }
  }

  private scrollInspectorPage(delta: number): void {
    const page = this.inspectorPage
    if (page === undefined) return
    const start = this.inspectorReadingStart(
      page.anchor,
      this.lastInspectorPageLines,
      this.lastInspectorPageBodyRows,
    )
    const next = Math.min(
      Math.max(0, start + delta),
      Math.max(0, this.lastInspectorPageLines.length - this.lastInspectorPageBodyRows),
    )
    page.anchor = this.inspectorAnchorAt(this.lastInspectorPageLines, next)
    this.host.requestRender()
  }

  // ── SB-3: same-lease Actions / View / danger confirmation ───────────────

  /** The painted selected Session row this gesture may manage. Only a row the
   *  LAST frame really painted is admitted, exactly like Resume/Read/Inspect. */
  private selectedSessionTarget(): {
    readonly sessionId: string
    readonly returnFocus: 'list' | 'search-results'
    readonly viewRevision: number
    readonly fact: SessionWorkspaceRowFact
  } | undefined {
    if (this.focus !== 'list' && this.focus !== 'search-results') return undefined
    if (this.chooserMode() || this.directoryEntryActive) return undefined
    if (this.snapshot.resumePending || this.newSessionPending !== undefined) return undefined
    const returnFocus = this.focus
    const sessionId = returnFocus === 'search-results' ? this.selectedSearchSessionId : this.selectedBrowseSessionId()
    if (sessionId === undefined) return undefined
    const painted = returnFocus === 'search-results' ? this.lastPaintedResultIds : this.lastPaintedBrowseIds
    if (!painted.includes(sessionId)) return undefined
    const fact = this.frameView().rowsById.get(sessionId)
    if (fact === undefined) return undefined
    return {
      sessionId,
      returnFocus,
      viewRevision: this.snapshot.workspace?.revision ?? 0,
      fact,
    }
  }

  /** The SAME selected row may be a roster row or a typed Search result; a
   *  Search result must keep its real format/title facts for the Actions page. */
  private rowOf(sessionId: string): SessionBrowserRow | undefined {
    return this.snapshot.rows.find(row => row.id === sessionId)
      ?? this.snapshot.searchResults.find(result => result.row.id === sessionId)?.row
  }

  private sessionTitleOf(sessionId: string): string | undefined {
    const title = this.rowOf(sessionId)?.title
    if (title === undefined || title === '') return undefined
    return sanitizedPhysicalLine(title)
  }

  /** F3: open the same-lease Actions page of the painted selected Session row. */
  private openActions(): void {
    const target = this.selectedSessionTarget()
    if (target === undefined) return
    const archived = target.fact.archive === 'archived'
    const hasCopy = this.host.onCopySessionId !== undefined
    const pinVerb = target.fact.pin === 'pinned'
      ? this.host.onUnpinSession
      : target.fact.pin === 'unpinned' ? this.host.onPinSession : undefined
    const row = this.rowOf(target.sessionId)
    const formatStatus = row?.formatStatus
    const renameOffered = this.host.onRenameSession !== undefined
      && this.host.onRenameAdmission !== undefined
      && (formatStatus === 'current'
        || (formatStatus === undefined && target.sessionId === this.options.currentSessionId))
    // SB-4C: root archive=current, a real main Session row and a known
    // non-migration format. An unreported format is NOT a refusal: the
    // lifecycle's independent known-migration preflight owns that truth.
    const forkOffered = !archived
      && this.host.onForkSession !== undefined
      && formatStatus !== 'migration-required'
    const hasMutation = archived
      ? this.host.onUnarchiveSession !== undefined
      : this.host.onArchiveSession !== undefined || pinVerb !== undefined || renameOffered || forkOffered
    if (!hasCopy && !hasMutation) return
    this.actionsPage = {
      sessionId: target.sessionId,
      returnFocus: target.returnFocus,
      viewRevision: target.viewRevision,
      archive: target.fact.archive,
      pin: target.fact.pin,
      formatStatus,
      index: 0,
      busy: false,
      pending: undefined,
    }
    this.focus = 'actions'
    this.host.requestRender()
  }

  private closeActions(): void {
    const page = this.actionsPage
    if (page === undefined) return
    this.actionsPage = undefined
    this.confirmPage = undefined
    this.focus = page.returnFocus
    this.host.requestRender()
  }

  /** Whether this composition has at least one real Session action owner. */
  private canManageSessions(): boolean {
    return this.host.onCopySessionId !== undefined
      || this.host.onArchiveSession !== undefined
      || this.host.onUnarchiveSession !== undefined
      || this.host.onPinSession !== undefined
      || this.host.onUnpinSession !== undefined
      || this.host.onRenameSession !== undefined
      || this.host.onForkSession !== undefined
  }

  private actionItems(page: SessionActionsPage): readonly SessionActionItem[] {
    if (page.archive === 'archived') {
      const items: SessionActionItem[] = []
      if (this.host.onUnarchiveSession !== undefined) items.push('unarchive')
      if (this.host.onCopySessionId !== undefined) items.push('copy')
      return items
    }
    const items: SessionActionItem[] = []
    if (this.host.onCopySessionId !== undefined) items.push('copy')
    // An unprovable archive fact is not permission to write either way: only
    // the read-only Copy remains.
    const archiveKnownCurrent = page.archive === 'current'
    if (archiveKnownCurrent && this.host.onArchiveSession !== undefined
      && (this.host.archiveCurrentSupported !== false
        || page.sessionId !== this.options.currentSessionId)) items.push('archive')
    if (archiveKnownCurrent) {
      if (page.pin === 'unpinned' && this.host.onPinSession !== undefined) items.push('pin')
      else if (page.pin === 'pinned' && this.host.onUnpinSession !== undefined) items.push('unpin')
      if (this.host.onRenameSession !== undefined
        && this.host.onRenameAdmission !== undefined
        && (page.formatStatus === 'current'
          || (page.formatStatus === undefined && page.sessionId === this.options.currentSessionId))) {
        items.push('rename')
      }
      // SB-4C: the publication-only verb. Root archive is already proven
      // current by this branch; a known migration-required row offers nothing.
      if (this.host.onForkSession !== undefined && page.formatStatus !== 'migration-required') {
        items.push('fork')
      }
    }
    return items
  }

  private actionItemLabel(item: SessionActionItem): string {
    switch (item) {
      case 'copy': return 'Copy Session ID'
      case 'archive': return 'Archive session'
      case 'unarchive': return 'Unarchive'
      case 'pin': return 'Pin session [P]'
      case 'unpin': return 'Unpin session [P]'
      case 'rename': return 'Rename session [R]'
      case 'fork': return 'Fork session [F]'
    }
  }

  private handleActionsInput(data: string): void {
    const page = this.actionsPage
    if (page === undefined || page.busy) return
    const items = this.actionItems(page)
    if (items.length === 0) return
    if (matchesKey(data, Key.up)) {
      page.index = (page.index - 1 + items.length) % items.length
      return this.host.requestRender()
    }
    if (matchesKey(data, Key.down)) {
      page.index = (page.index + 1) % items.length
      return this.host.requestRender()
    }
    if (matchesKey(data, Key.home)) {
      page.index = 0
      return this.host.requestRender()
    }
    if (matchesKey(data, Key.end)) {
      page.index = items.length - 1
      return this.host.requestRender()
    }
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      const item = items[Math.min(page.index, items.length - 1)]!
      if (this.lastPaintedActionItems.includes(item)) this.runActionItem(item)
      return
    }
    // The menu owns input while it is open: the bare letters are only the
    // same semantic items, never a second action taxonomy. `p` is the ONE
    // local pin/unpin shortcut and only exists while this exact page paints
    // the applicable verb.
    const shortcut: SessionActionItem | undefined = data === 'c'
      ? 'copy'
      : data === 'a'
        ? 'archive'
        : data === 'u'
          ? 'unarchive'
          : data === 'p'
            ? page.pin === 'pinned' ? 'unpin' : page.pin === 'unpinned' ? 'pin' : undefined
            : data === 'r'
              ? 'rename'
              : data === 'f'
                ? 'fork'
                : undefined
    if (shortcut === undefined) return
    const index = items.indexOf(shortcut)
    if (index < 0 || !this.lastPaintedActionItems.includes(shortcut)) return
    page.index = index
    this.runActionItem(shortcut)
  }

  private runActionItem(item: SessionActionItem): void {
    const page = this.actionsPage
    if (page === undefined || page.busy || this.unarchivePending === page.sessionId) return
    if (!this.actionTargetAdmitted(page.sessionId, page.returnFocus)) {
      this.actionsPage = undefined
      if (this.focus === 'actions') this.focus = page.returnFocus
      this.host.requestRender()
      return
    }
    if (!this.actionItems(page).includes(item)) return
    // Only a row the LAST frame really painted may commit.
    if (!this.lastPaintedActionItems.includes(item)) return
    if (item === 'rename') {
      const admission = this.host.onRenameAdmission?.({
        sessionId: page.sessionId,
        viewRevision: page.viewRevision,
        ...(page.formatStatus === undefined ? {} : { formatStatus: page.formatStatus }),
        origin: page.returnFocus,
      })
      if (admission === undefined) return
      if (admission.kind === 'editable') {
        this.openRename(page, admission)
        return
      }
      this.actionsPage = undefined
      this.focus = page.returnFocus
      this.statusMessage = admission.kind === 'stale' ? 'Rename unavailable — view changed' : admission.notice
      this.host.requestRender()
      return
    }
    if (item === 'fork') {
      const run = this.host.onForkSession
      if (run === undefined) return
      page.busy = true
      page.pending = item
      this.host.requestRender()
      // The busy repaint can synchronously retire/replace this page. Fork does
      // not make pin a prerequisite; its ONE live predicate is the original
      // page/seat/painted target, while the shared owner adds the accepted-row
      // query and live root archive at the real dispatch cut.
      if (!this.forkAdmissionCurrent(page)) {
        page.busy = false
        page.pending = undefined
        if (this.actionsPage === page) {
          this.actionsPage = undefined
          this.focus = page.returnFocus
        }
        this.statusMessage = 'Fork unavailable — view changed'
        this.host.requestRender()
        return
      }
      const target: SessionForkTarget = {
        sessionId: page.sessionId,
        viewRevision: page.viewRevision,
        ...(page.formatStatus === undefined ? {} : { formatStatus: page.formatStatus }),
        origin: page.returnFocus,
      }
      const liveSeat = (): boolean => this.forkAdmissionCurrent(page)
      let pending: Promise<SessionForkActionOutcome>
      try {
        pending = run(target, liveSeat)
      } catch (error) {
        this.failForkPage(page, error)
        return
      }
      pending.then(
        outcome => this.settleForkOutcome(page, outcome),
        error => this.failForkPage(page, error),
      )
      return
    }
    if (item === 'copy') {
      const copy = this.host.onCopySessionId
      if (copy === undefined) return
      page.busy = true
      page.pending = item
      this.host.requestRender()
      let pending: Promise<boolean>
      try {
        pending = copy(page.sessionId)
      } catch (error) {
        page.busy = false
        page.pending = undefined
        this.statusMessage = 'Copy failed'
        this.host.requestRender()
        return
      }
      pending.then((delivered) => {
        if (this.disposed || this.actionsPage !== page) return
        page.busy = false
        page.pending = undefined
        // OSC 52 emission has no ACK; the shared policy's boolean is the one
        // truthful "delivered" result it can report.
        this.statusMessage = delivered ? 'Session ID copied' : 'Copy failed'
        this.host.requestRender()
      }, () => {
        if (this.disposed || this.actionsPage !== page) return
        page.busy = false
        page.pending = undefined
        this.statusMessage = 'Copy failed'
        this.host.requestRender()
      })
      return
    }
    const run = item === 'archive'
      ? this.host.onArchiveSession
      : item === 'unarchive'
        ? this.host.onUnarchiveSession
        : item === 'pin'
          ? this.host.onPinSession
          : this.host.onUnpinSession
    if (run === undefined) return
    page.busy = true
    page.pending = item
    this.host.requestRender()
    // The busy repaint can synchronously run editor/renderer reconciliation.
    // Pin/unpin therefore re-admits the exact page, seat, captured revision,
    // corpus target and both facts in ONE synchronous cut immediately before
    // the callback; a reentrant retirement/seat change dispatches nothing.
    if ((item === 'pin' || item === 'unpin') && !this.pinAdmissionCurrent(page)) {
      if (this.actionsPage === page) {
        page.busy = false
        page.pending = undefined
        this.actionsPage = undefined
        this.confirmPage = undefined
        if (this.focus === 'actions') this.focus = page.returnFocus
        this.statusMessage = item === 'pin' ? 'Pin unavailable — view changed' : 'Unpin unavailable — view changed'
        this.host.requestRender()
      }
      return
    }
    let pending: Promise<SessionArchiveActionOutcome>
    try {
      pending = run(page.sessionId, page.viewRevision)
    } catch (error) {
      this.failActionPage(page, error)
      return
    }
    pending.then(
      outcome => this.settleActionOutcome(page, outcome, item),
      error => this.failActionPage(page, error),
    )
  }

  /** Open the raw title editor for the exact painted Actions target. The
   *  Actions page stays as the return context; Save re-proves its revision. */
  private openRename(page: SessionActionsPage, admission: { readonly intent: SessionRenameIntent; readonly title: SessionBrowserRenameTitle }): void {
    if (this.host.onRenameSession === undefined || page.busy) return
    this.renamePage = {
      kind: 'session',
      sessionId: page.sessionId,
      returnFocus: page.returnFocus,
      viewRevision: page.viewRevision,
      formatStatus: page.formatStatus,
      intent: admission.intent,
    }
    this.renameInput.setValue(admission.title.kind === 'known' ? admission.title.value : '')
    this.renameInput.focused = true
    this.renameSubmitting = false
    this.renameInputPainted = false
    this.renameSavePainted = false
    this.statusMessage = undefined
    this.focus = 'rename'
    this.host.requestRender()
  }

  /** Retire the open Folder Actions page. A pending follow-only Move wait
   *  belongs to this page: leaving ends it without touching the ACKed write. */
  private retireFolderActions(): void {
    this.folderActionsPage?.abandonFollow?.()
    this.folderActionsPage = undefined
  }

  /** Leave the editor. `keepActions` returns to the Actions page; otherwise
   *  the whole page stack returns to the captured list/result seat. */
  /** Leave the shared editor. A Session page returns to its Actions page or
   *  its captured list/result seat; a Folder page returns to the Folder
   *  Actions page or the Browse list. Both clear the ONE tagged page and its
   *  painted-input/Save admission. */
  private closeRename(keepActions: boolean): void {
    const page = this.renamePage
    if (page === undefined) return
    if (page.kind === 'folder') {
      this.closeFolderRename(keepActions)
      return
    }
    this.renamePage = undefined
    this.renameSubmitting = false
    this.renameInputPainted = false
    this.renameSavePainted = false
    if (keepActions && this.actionsPage !== undefined) {
      this.focus = 'actions'
    } else {
      this.actionsPage = undefined
      this.confirmPage = undefined
      this.focus = page.returnFocus
    }
    this.host.requestRender()
  }

  private handleRenameInput(data: string): void {
    if (this.renamePage === undefined || this.renameSubmitting) return
    // Esc/Enter follow the ONE page's tag: the shared editor closes/saves
    // through the same route for a Session or a Folder target.
    if (matchesKey(data, Key.escape)) {
      this.closeRename(true)
      return
    }
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      if (this.renamePage.kind === 'folder') this.saveFolderRename()
      else this.saveRename()
      return
    }
    this.renameInput.focused = true
    this.renameInput.handleInput(data)
    this.host.requestRender()
  }

  private saveRename(): void {
    const page = this.sessionRenamePage()
    const rename = this.host.onRenameSession
    if (page === undefined || rename === undefined || this.renameSubmitting) return
    if (!this.renameInputPainted || !this.renameSavePainted) return
    const rawTitle = this.renameInput.getValue()
    if (rawTitle.trim() === '') {
      this.statusMessage = 'Session title must contain visible characters'
      this.host.requestRender()
      return
    }
    if (!this.actionTargetAdmitted(page.sessionId, page.returnFocus)) {
      this.closeRename(false)
      this.statusMessage = 'Rename unavailable — view changed'
      return
    }
    const intent = page.intent
    this.renameSubmitting = true
    this.statusMessage = undefined
    this.host.requestRender()
    // Reentrant final seat: a busy repaint may have retired/replaced this
    // editor or the painted target. Never dispatch on the old page then.
    const liveSeat = (): boolean => !this.disposed && this.renamePage === page
      && this.focus === 'rename' && this.actionTargetAdmitted(page.sessionId, page.returnFocus)
    if (!liveSeat()) {
      this.renameSubmitting = false
      this.statusMessage = 'Rename unavailable — view changed'
      this.host.requestRender()
      return
    }
    let pending: Promise<SessionRenameActionOutcome>
    try {
      pending = rename(intent, rawTitle, liveSeat)
    } catch (error) {
      this.renameSubmitting = false
      this.statusMessage = sanitizedPhysicalLine(safeErrorMessage(error))
      this.host.requestRender()
      return
    }
    pending.then(
      outcome => this.settleRenameOutcome(page, outcome),
      error => {
        if (this.disposed) return
        this.renameSubmitting = false
        this.statusMessage = sanitizedPhysicalLine(safeErrorMessage(error))
        this.host.requestRender()
      },
    )
  }

  private settleRenameOutcome(page: SessionRenamePage, outcome: SessionRenameActionOutcome): void {
    if (this.disposed) return
    this.renameSubmitting = false
    if (this.renamePage !== page) {
      this.statusMessage = this.renameOutcomeStatus(outcome)
      this.host.requestRender()
      return
    }
    switch (outcome.kind) {
      case 'renamed':
      case 'committed-with-cleanup-issue':
        this.statusMessage = outcome.notice
        this.closeRename(false)
        return
      case 'refused':
        this.statusMessage = outcome.notice
        this.host.requestRender()
        return
      case 'busy':
        this.statusMessage = outcome.notice
        this.host.requestRender()
        return
      case 'stale':
        this.statusMessage = 'Rename unavailable — view changed'
        this.closeRename(false)
        return
      case 'open-required':
      case 'unavailable':
      case 'indeterminate':
        this.statusMessage = outcome.notice
        this.closeRename(false)
        return
    }
  }

  private renameOutcomeStatus(outcome: SessionRenameActionOutcome): string {
    if (outcome.kind === 'stale') return 'Rename unavailable — view changed'
    return outcome.notice
  }

  private failActionPage(page: SessionActionsPage, error: unknown): void {
    if (this.disposed) return
    if (this.actionsPage !== page) {
      this.statusMessage = sanitizedPhysicalLine(safeErrorMessage(error))
      this.host.requestRender()
      return
    }
    page.busy = false
    page.pending = undefined
    this.actionsPage = undefined
    this.confirmPage = undefined
    this.focus = page.returnFocus
    this.statusMessage = sanitizedPhysicalLine(safeErrorMessage(error))
    this.host.requestRender()
  }

  private settleActionOutcome(
    page: SessionActionsPage,
    outcome: SessionArchiveActionOutcome,
    item: SessionActionItem,
  ): void {
    if (this.disposed) return
    if (this.actionsPage !== page) {
      // The accepted corpus retired this page while the mutation was in flight.
      // Report the ONE terminal result without touching the successor page or
      // reopening a confirmation for the gone target.
      this.statusMessage = this.actionOutcomeStatus(outcome, item)
      this.host.requestRender()
      return
    }
    page.busy = false
    page.pending = undefined
    if (outcome.kind === 'needs-confirmation') {
      // The Host proved active work: only an explicit confirmation may dispatch
      // the ONE `stopActivity:true` follow-up. Cancel dispatches nothing.
      this.confirmPage = {
        sessionId: page.sessionId,
        returnFocus: page.returnFocus,
        viewRevision: page.viewRevision,
        activity: outcome.activity,
        index: 0,
        busy: false,
      }
      this.focus = 'confirm'
      this.host.requestRender()
      return
    }
    this.actionsPage = undefined
    this.focus = page.returnFocus
    this.statusMessage = this.actionOutcomeStatus(outcome, item)
    this.host.requestRender()
  }

  /** The ONE truthful status of a settled Actions verb. A stale view is never
   *  reported with another verb's wording. */
  private actionOutcomeStatus(outcome: SessionArchiveActionOutcome, item: SessionActionItem): string {
    if (outcome.kind === 'needs-confirmation') return 'Not archived · Session is still active'
    if (outcome.kind !== 'stale') return outcome.notice
    switch (item) {
      case 'pin': return 'Pin unavailable — view changed'
      case 'unpin': return 'Unpin unavailable — view changed'
      default: return 'Archive unavailable — view changed'
    }
  }

  /** SB-4C: settle the ONE Fork gesture. The page context is committed before
   *  any notice; a page retired while the Host work was in flight keeps its
   *  business result out of the successor page (the canonical id remains in the
   *  refreshed roster). */
  private settleForkOutcome(page: SessionActionsPage, outcome: SessionForkActionOutcome): void {
    if (this.disposed) return
    if (this.actionsPage !== page) return
    page.busy = false
    page.pending = undefined
    this.actionsPage = undefined
    this.focus = page.returnFocus
    this.statusMessage = this.forkOutcomeStatus(outcome)
    this.host.requestRender()
  }

  private forkOutcomeStatus(outcome: SessionForkActionOutcome): string {
    return outcome.kind === 'stale' ? 'Fork unavailable — view changed' : outcome.notice
  }

  /** A Fork rejection belongs to the ORIGINAL page only. A page retired while
   *  the Host work was in flight keeps its real error in the shared owner's
   *  diagnostics but never writes it into the successor page. */
  private failForkPage(page: SessionActionsPage, error: unknown): void {
    if (this.disposed || this.actionsPage !== page) return
    page.busy = false
    page.pending = undefined
    this.actionsPage = undefined
    this.focus = page.returnFocus
    this.statusMessage = sanitizedPhysicalLine(safeErrorMessage(error))
    this.host.requestRender()
  }

  // ── SB-5: same-lease Folder Actions / rename / Remove confirmation ──────

  /** The painted official Folder this gesture may manage. Only a registered
   *  row the LAST frame really painted is admitted; synthetic groups, the
   *  Search results and an unknown baseline expose no registration write. */
  private selectedFolderTarget(): {
    readonly workspaceId: string
    readonly title: string
    readonly path: string
    readonly viewRevision: number
    readonly promoted: boolean
  } | undefined {
    // Browse AND the sessionless chooser expose a painted official Folder's
    // management; the chooser keeps its own Enter/Use/expand primary untouched.
    if (this.focus !== 'list' || this.searchMode || this.directoryEntryActive) return undefined
    if (this.snapshot.resumePending || this.newSessionPending !== undefined) return undefined
    const row = this.selectedBrowseRow()
    if (row === undefined || row.kind !== 'folder') return undefined
    if (!this.lastPaintedTreeIds.includes(row.id)) return undefined
    const fact = this.workspaces.byId.get(row.workspaceId)
    if (fact === undefined || !this.workspaces.proven) return undefined
    const treeRow = this.treeRowsCache.find(candidate => candidate.id === row.id)
    return {
      workspaceId: fact.workspaceId,
      title: fact.title,
      path: fact.path,
      viewRevision: this.snapshot.workspace?.revision ?? 0,
      promoted: treeRow?.kind === 'folder' && (treeRow.current || treeRow.next),
    }
  }

  /** F3 on a painted official Folder: open its same-lease Actions page. */
  private openFolderActions(): void {
    const target = this.selectedFolderTarget()
    if (target === undefined) return
    const page: FolderActionsPage = {
      workspaceId: target.workspaceId,
      title: target.title,
      path: target.path,
      viewRevision: target.viewRevision,
      selected: undefined,
      busy: false,
      pending: undefined,
      followPending: false,
      abandonFollow: undefined,
    }
    // The page opens on its FIRST currently offered verb (by identity).
    page.selected = this.folderActionItems(page)[0]
    if (page.selected === undefined) return
    this.folderActionsPage = page
    this.actionsPage = undefined
    this.confirmPage = undefined
    this.focus = 'actions'
    this.host.requestRender()
  }

  private folderTargetOf(page: FolderActionsPage | Extract<SessionRenamePage, { kind: 'folder' }> | FolderConfirmPage): WorkspaceFolderTarget {
    return { workspaceId: page.workspaceId, viewRevision: page.viewRevision }
  }

  /** Whether the captured Folder page still addresses a registered row of the
   *  CURRENT accepted ready view. The root revision is deliberately NOT the
   *  business authority here: an unrelated Session archive/pin or another
   *  Folder's upsert bumps it without invalidating this target. A late event
   *  from one of this panel's own retired pages is refused by the page/seat
   *  identity instead (`folderActionsPage !== page`). */
  private folderPageCurrent(page: { readonly workspaceId: string }): boolean {
    if (this.disposed) return false
    const workspace = this.snapshot.workspace
    if (workspace === undefined || !workspace.baselineProven) return false
    return this.workspaces.proven && this.workspaces.byId.has(page.workspaceId)
  }

  private folderMoveOffered(page: FolderActionsPage, direction: WorkspaceMoveDirection): boolean {
    return this.host.onMoveWorkspace !== undefined
      && this.host.workspaceMoveAnchor?.(this.folderTargetOf(page), direction) !== undefined
  }

  /** The Folder Actions menu. Rename and Remove need their owners; each Move
   *  direction is painted only while the real accepted order offers a legal
   *  anchor (an edge has no executable Move). */
  private folderActionItems(page: FolderActionsPage): readonly FolderActionItem[] {
    const items: FolderActionItem[] = []
    const fact = this.workspaces.byId.get(page.workspaceId)
    if (this.host.onUpdateWorkspaceEnvironment !== undefined
      && fact?.defaultEnvironmentId !== undefined
      && this.workspaces.environmentsById.has(fact.defaultEnvironmentId)) {
      items.push('edit-folders')
    }
    if (this.host.onRenameWorkspace !== undefined) items.push('rename')
    // While THIS page still waits for its own Move's follow, the real order has
    // not landed: no next Move is offered until it does (never a row that
    // could only be refused).
    if (!page.followPending) {
      if (this.folderMoveOffered(page, 'up')) items.push('move-up')
      if (this.folderMoveOffered(page, 'down')) items.push('move-down')
    }
    if (this.host.onArchiveAllWorkspaceSessions !== undefined) items.push('archive-all')
    if (this.host.onRemoveWorkspace !== undefined) items.push('remove')
    return items
  }

  private folderActionItemLabel(page: FolderActionsPage, item: FolderActionItem): string {
    switch (item) {
      case 'edit-folders': return 'Edit folders [E]'
      case 'rename': return 'Rename workspace [R]'
      case 'move-up': return 'Move up [U]'
      case 'move-down': return 'Move down [D]'
      case 'archive-all': return 'Archive all sessions [A]'
      case 'remove': return 'Remove workspace [X]'
    }
  }

  /** The raw Host order line of the Folder menu, read at PAINT time from the
   *  SAME accepted order the painted Move decisions were derived from (never a
   *  position or promotion cached when the page opened). It exists for an edge
   *  Folder and for a single registration (1 / 1); the promotion note is painted
   *  only when the CURRENT Current/Next promotion really differs from Host order. */
  private folderOrderLine(page: FolderActionsPage): string | undefined {
    const position = this.host.workspaceOrderPosition?.(this.folderTargetOf(page))
    if (position === undefined) return undefined
    const order = `Host order: ${position.hostPosition} / ${position.hostCount}`
    // The promotion is a fact of the Folder's OWN current tree row, read at
    // paint time (never cached when the page opened).
    const row = this.treeRows().find((candidate) => candidate.kind === 'folder' && candidate.workspaceId === page.workspaceId)
    const promoted = row?.kind === 'folder' && (row.current || row.next)
    return promoted && position.hostPosition !== 1 ? `${order} · Current/Next shown first` : order
  }

  /** Whether a non-busy Folder page was retired by the accepted root view. */
  private folderPageStale(page: { readonly workspaceId: string }): boolean {
    return !this.folderPageCurrent(page)
  }

  /** The synchronous page/seat proof a dispatched Folder write re-proves after
   *  its busy repaint; the shared owner adds the root/target/anchor facts. */
  private folderLiveAdmission(page: { readonly workspaceId: string; readonly viewRevision: number }): () => boolean {
    return (): boolean => {
      if (this.disposed || this.focus !== 'actions' || this.folderActionsPage !== page) return false
      return this.folderPageCurrent(page) && this.actionTargetAdmittedFolder(page.workspaceId)
    }
  }

  private actionTargetAdmittedFolder(workspaceId: string): boolean {
    // The typed Browse selection must still name that Folder: the page was
    // opened from its really painted row, and the accepted-view revision is
    // re-proved separately by `folderPageCurrent` (an Actions page paints no
    // tree rows of its own).
    const row = this.selectedBrowseRow()
    return row !== undefined && row.kind === 'folder' && row.workspaceId === workspaceId
  }

  /** Keyboard of the Folder Actions page: Up/Down only move the highlight;
   *  bare r/u/d/x commit only the item this frame really painted. */
  private handleFolderActionsInput(data: string): void {
    const page = this.folderActionsPage
    if (page === undefined || page.busy) return
    const items = this.folderActionItems(page)
    if (items.length === 0) return
    const at = page.selected === undefined ? -1 : items.indexOf(page.selected)
    const moveTo = (next: number): void => {
      page.selected = items[(next + items.length) % items.length]!
      this.host.requestRender()
    }
    if (matchesKey(data, Key.up)) return moveTo(at < 0 ? items.length - 1 : at - 1)
    if (matchesKey(data, Key.down)) return moveTo(at < 0 ? 0 : at + 1)
    if (matchesKey(data, Key.home)) return moveTo(0)
    if (matchesKey(data, Key.end)) return moveTo(items.length - 1)
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      // The commit is the SELECTED verb itself, re-proved against the current
      // projection and the painted frame — never "whatever now sits at the old
      // position".
      const item = page.selected
      if (item !== undefined && items.includes(item) && this.lastPaintedFolderActionItems.includes(item)) this.runFolderActionItem(item)
      return
    }
    const shortcut: FolderActionItem | undefined = data === 'e' ? 'edit-folders'
      : data === 'r' ? 'rename'
        : data === 'u' ? 'move-up'
          : data === 'd' ? 'move-down'
            : data === 'a' ? 'archive-all'
              : data === 'x' ? 'remove'
                : undefined
    if (shortcut === undefined) return
    if (!items.includes(shortcut) || !this.lastPaintedFolderActionItems.includes(shortcut)) return
    page.selected = shortcut
    this.runFolderActionItem(shortcut)
  }

  private runFolderActionItem(item: FolderActionItem): void {
    const page = this.folderActionsPage
    if (page === undefined || page.busy) return
    if (!this.folderActionItems(page).includes(item)) return
    if (!this.actionTargetAdmittedFolder(page.workspaceId)) {
      this.closeFolderActions()
      this.statusMessage = 'Workspace action unavailable — view changed'
      this.host.requestRender()
      return
    }
    switch (item) {
      case 'edit-folders':
        this.openFolderEnvironment(page)
        return
      case 'rename':
        if (this.host.onRenameWorkspace === undefined) return
        this.renamePage = { kind: 'folder', workspaceId: page.workspaceId, title: page.title, viewRevision: page.viewRevision }
        this.renameInput.setValue(page.title)
        this.renameInput.focused = true
        this.renameSubmitting = false
        this.renameInputPainted = false
        this.renameSavePainted = false
        this.statusMessage = undefined
        this.focus = 'rename'
        this.host.requestRender()
        return
      case 'remove':
        this.folderConfirmPage = {
          kind: 'remove',
          workspaceId: page.workspaceId,
          title: page.title,
          path: page.path,
          viewRevision: page.viewRevision,
          index: 0,
          busy: false,
        }
        this.focus = 'confirm'
        this.host.requestRender()
        return
      case 'archive-all':
        if (this.host.onArchiveAllWorkspaceSessions === undefined) return
        this.folderConfirmPage = {
          kind: 'archive-all',
          workspaceId: page.workspaceId,
          title: page.title,
          path: page.path,
          viewRevision: page.viewRevision,
          index: 0,
          busy: false,
        }
        this.focus = 'confirm'
        this.host.requestRender()
        return
      case 'move-up':
      case 'move-down':
        this.runFolderMove(item === 'move-up' ? 'up' : 'down')
    }
  }

  /** ONE registry-order move. The anchor is derived by the shared owner from
   *  the SAME captured revision; success keeps this menu and re-derives the
   *  legal directions from the real accepted order (never the old anchor). */
  private runFolderMove(direction: WorkspaceMoveDirection): void {
    const page = this.folderActionsPage
    const run = this.host.onMoveWorkspace
    if (page === undefined || run === undefined || page.busy || page.followPending) return
    if (!this.folderMoveOffered(page, direction)) return
    // The anchor the user is committing against; the shared owner refuses the
    // move if an external reorder already changed this neighbour relation.
    const expectedAnchor = this.paintedFolderMoves[direction === 'up' ? 'move-up' : 'move-down']
    if (expectedAnchor === undefined) return
    page.busy = true
    page.pending = direction === 'up' ? 'move-up' : 'move-down'
    this.host.requestRender()
    if (!this.folderLiveAdmission(page)()) {
      page.busy = false
      page.pending = undefined
      this.closeFolderActions()
      this.statusMessage = 'Move unavailable — view changed'
      this.host.requestRender()
      return
    }
    let pending: Promise<WorkspaceActionOutcome>
    try {
      pending = run({ ...this.folderTargetOf(page), expectedAnchor }, direction, this.folderLiveAdmission(page))
    } catch (error) {
      this.failFolderPage(safeErrorMessage(error))
      return
    }
    pending.then(outcome => this.settleFolderMove(page, outcome), error => this.failFolderPage(safeErrorMessage(error)))
  }

  /** The ONE settled Move. A stale page reports the real result without
   *  touching its successor; a page whose follow has not landed yet is no
   *  longer busy (the official write is ACKed) and only waits for the real
   *  observation to present the order — Back/Close stays legal meanwhile and
   *  a second Move is refused until the wait ends. */
  private settleFolderMove(page: FolderActionsPage, outcome: WorkspaceActionOutcome): void {
    if (this.disposed) {
      // The write settled AFTER the panel was disposed: its follow observer
      // must not outlive the surface (the official write keeps its result).
      if (outcome.kind === 'moved') outcome.abandon?.()
      return
    }
    if (this.folderActionsPage !== page) {
      if (outcome.kind === 'moved') outcome.abandon?.()
      this.statusMessage = this.folderOutcomeStatus(outcome, 'Move')
      this.host.requestRender()
      return
    }
    switch (outcome.kind) {
      case 'moved':
        this.statusMessage = outcome.notice
        if (outcome.settled) {
          this.refreshFolderActionsAfterMove()
          return
        }
        // Follow-only wait: the ACK proved the write; leaving the page ends
        // the wait without touching that settled write.
        page.busy = false
        page.pending = undefined
        page.followPending = true
        page.abandonFollow = outcome.abandon
        outcome.followed.then(() => {
          if (this.disposed || this.folderActionsPage !== page) return
          this.refreshFolderActionsAfterMove()
        })
        this.host.requestRender()
        return
      case 'refused':
      case 'busy':
        page.busy = false
        page.pending = undefined
        this.statusMessage = outcome.notice
        this.host.requestRender()
        return
      case 'indeterminate':
        page.busy = false
        page.pending = undefined
        this.statusMessage = outcome.notice
        this.closeFolderActions()
        this.host.requestRender()
        return
      default:
        page.busy = false
        page.pending = undefined
        this.statusMessage = this.folderOutcomeStatus(outcome, 'Move')
        this.closeFolderActions()
        this.host.requestRender()
    }
  }

  /** After a settled Move the SAME menu stays open against the real accepted
   *  view: the raw position, the promotion note and both legal directions are
   *  re-derived from the current snapshot; a page whose target left the view is
   *  retired. (The Browse selection is unchanged; only the list-focus guard of
   *  `selectedFolderTarget` does not apply while this page owns the seat.) */
  private refreshFolderActionsAfterMove(): void {
    const page = this.folderActionsPage
    if (page === undefined) return
    page.busy = false
    page.pending = undefined
    page.followPending = false
    page.abandonFollow = undefined
    const selected = this.selectedBrowseRow()
    const fact = this.workspaces.byId.get(page.workspaceId)
    if (selected === undefined || selected.kind !== 'folder' || selected.workspaceId !== page.workspaceId || fact === undefined) {
      this.closeFolderActions()
      return
    }
    page.title = fact.title
    page.path = fact.path
    // The selected verb survives only if the CURRENT projection still offers it.
    if (page.selected !== undefined && !this.folderActionItems(page).includes(page.selected)) page.selected = undefined
    this.host.requestRender()
  }

  private folderOutcomeStatus(
    outcome: WorkspaceActionOutcome,
    verb: 'Rename' | 'Move' | 'Archive' | 'Remove' | 'Edit folders',
  ): string {
    if (outcome.kind === 'stale') return `${verb} unavailable — view changed`
    return outcome.notice
  }

  /** Leaving the Folder pages ends a follow-only wait (the official write
   *  stays as ACKed); a busy mutation is never closed through this path. */
  private closeFolderActions(): void {
    this.retireFolderActions()
    this.renamePage = undefined
    this.folderConfirmPage = undefined
    if (this.focus === 'actions' || this.focus === 'rename' || this.focus === 'confirm') this.focus = 'list'
    this.host.requestRender()
  }

  private failFolderPage(message: string): void {
    if (this.disposed) return
    const page = this.folderActionsPage
    if (page === undefined) return
    page.busy = false
    page.pending = undefined
    this.statusMessage = sanitizedPhysicalLine(message)
    this.closeFolderActions()
  }

  private closeFolderRename(keepActions: boolean): void {
    const page = this.folderRenamePage()
    if (page === undefined) return
    this.renamePage = undefined
    this.renameSubmitting = false
    this.renameInputPainted = false
    this.renameSavePainted = false
    if (keepActions && this.folderActionsPage !== undefined) {
      this.focus = 'actions'
    } else {
      this.retireFolderActions()
      this.folderConfirmPage = undefined
      this.focus = 'list'
    }
    this.host.requestRender()
  }

  private saveFolderRename(): void {
    const page = this.folderRenamePage()
    const rename = this.host.onRenameWorkspace
    if (page === undefined || rename === undefined || this.renameSubmitting) return
    if (!this.renameInputPainted || !this.renameSavePainted) return
    const rawTitle = this.renameInput.getValue()
    // A blank value is only an operability guard; the Host owns the official
    // trim/uniqueness decision and its real refusal keeps the edit intact.
    if (rawTitle.trim() === '') {
      this.statusMessage = 'Workspace title must contain visible characters'
      this.host.requestRender()
      return
    }
    if (!this.folderPageCurrent(page) || !this.actionTargetAdmittedFolder(page.workspaceId)) {
      this.closeFolderRename(false)
      this.statusMessage = 'Rename unavailable — view changed'
      return
    }
    this.renameSubmitting = true
    this.statusMessage = undefined
    this.host.requestRender()
    const liveSeat = (): boolean => !this.disposed && this.folderRenamePage() === page
      && this.focus === 'rename' && this.folderPageCurrent(page)
      && this.actionTargetAdmittedFolder(page.workspaceId)
    if (!liveSeat()) {
      this.renameSubmitting = false
      this.statusMessage = 'Rename unavailable — view changed'
      this.host.requestRender()
      return
    }
    let pending: Promise<WorkspaceActionOutcome>
    try {
      pending = rename(this.folderTargetOf(page), rawTitle, liveSeat)
    } catch (error) {
      this.renameSubmitting = false
      this.statusMessage = sanitizedPhysicalLine(safeErrorMessage(error))
      this.host.requestRender()
      return
    }
    pending.then(outcome => this.settleFolderRename(page, outcome), error => {
      if (this.disposed) return
      this.renameSubmitting = false
      this.statusMessage = sanitizedPhysicalLine(safeErrorMessage(error))
      this.host.requestRender()
    })
  }

  private settleFolderRename(page: Extract<SessionRenamePage, { kind: 'folder' }>, outcome: WorkspaceActionOutcome): void {
    if (this.disposed) return
    this.renameSubmitting = false
    if (this.folderRenamePage() !== page) {
      this.statusMessage = this.folderOutcomeStatus(outcome, 'Rename')
      this.host.requestRender()
      return
    }
    switch (outcome.kind) {
      case 'renamed':
        this.statusMessage = outcome.notice
        this.closeFolderRename(false)
        return
      case 'refused':
      case 'busy':
        // A real refusal (e.g. a name conflict) keeps the user's edit intact.
        this.statusMessage = outcome.notice
        this.host.requestRender()
        return
      case 'stale':
        this.statusMessage = 'Rename unavailable — view changed'
        this.closeFolderRename(false)
        return
      default:
        this.statusMessage = outcome.notice
        this.closeFolderRename(false)
    }
  }

  /** Keyboard of the Remove confirmation. The dangerous row is selectable only
   *  while this frame really painted it; Up/Down toggle, Enter commits. */
  private handleFolderConfirmInput(data: string): void {
    const page = this.folderConfirmPage
    if (page === undefined || page.busy) return
    if (matchesKey(data, Key.up) || matchesKey(data, Key.down)
      || matchesKey(data, Key.left) || matchesKey(data, Key.right)
      || matchesKey(data, Key.tab)) {
      page.index = page.index === 0 && this.lastPaintedFolderConfirm ? 1 : 0
      return this.host.requestRender()
    }
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) this.runFolderConfirmSelection()
  }

  private closeFolderConfirm(): void {
    const page = this.folderConfirmPage
    if (page === undefined) return
    this.folderConfirmPage = undefined
    this.focus = this.folderActionsPage === undefined ? 'list' : 'actions'
    if (this.folderActionsPage !== undefined && this.folderPageStale(this.folderActionsPage)) this.closeFolderActions()
    this.host.requestRender()
  }

  private runFolderConfirmSelection(): void {
    const page = this.folderConfirmPage
    if (page === undefined || page.busy) return
    if (page.index === 0) {
      this.closeFolderConfirm()
      return
    }
    const run = page.kind === 'archive-all' ? this.host.onArchiveAllWorkspaceSessions : this.host.onRemoveWorkspace
    if (run === undefined) return
    // A commit row the current frame did not paint is not a decision target.
    if (!this.lastPaintedFolderConfirm) return
    if (!this.folderPageCurrent(page) || !this.actionTargetAdmittedFolder(page.workspaceId)) {
      this.folderConfirmPage = undefined
      this.retireFolderActions()
      this.focus = 'list'
      this.statusMessage = `${page.kind === 'archive-all' ? 'Archive' : 'Remove'} unavailable — view changed`
      this.host.requestRender()
      return
    }
    page.busy = true
    this.host.requestRender()
    const liveSeat = (): boolean => !this.disposed && this.folderConfirmPage === page
      && this.focus === 'confirm' && this.folderPageCurrent(page)
      && this.actionTargetAdmittedFolder(page.workspaceId)
    let pending: Promise<WorkspaceActionOutcome>
    try {
      pending = run(this.folderTargetOf(page), liveSeat)
    } catch (error) {
      this.failFolderConfirm(safeErrorMessage(error))
      return
    }
    pending.then(outcome => {
      if (this.disposed) return
      if (this.folderConfirmPage !== page) {
        this.statusMessage = this.folderOutcomeStatus(outcome, page.kind === 'archive-all' ? 'Archive' : 'Remove')
        this.host.requestRender()
        return
      }
      page.busy = false
      this.folderConfirmPage = undefined
      this.retireFolderActions()
      this.focus = 'list'
      this.statusMessage = this.folderOutcomeStatus(outcome, page.kind === 'archive-all' ? 'Archive' : 'Remove')
      this.host.requestRender()
    }, error => this.failFolderConfirm(safeErrorMessage(error)))
  }

  private failFolderConfirm(message: string): void {
    if (this.disposed) return
    const page = this.folderConfirmPage
    if (page === undefined) return
    page.busy = false
    this.folderConfirmPage = undefined
    this.retireFolderActions()
    this.focus = 'list'
    this.statusMessage = sanitizedPhysicalLine(message)
    this.host.requestRender()
  }

  /** Whether the environment page still addresses the accepted default
   *  environment of its still-registered Workspace. */
  private folderEnvironmentCurrent(page: FolderEnvironmentPage): boolean {
    if (this.disposed) return false
    const workspace = this.snapshot.workspace
    if (workspace === undefined || !workspace.baselineProven) return false
    if (!this.workspaces.proven) return false
    const fact = this.workspaces.byId.get(page.workspaceId)
    return fact !== undefined
      && fact.defaultEnvironmentId === page.environmentId
      && this.workspaces.environmentsById.has(page.environmentId)
  }

  /** Open the same-lease Workspace folders page of the Folder's default
   *  environment and start its one availability probe. */
  private openFolderEnvironment(page: FolderActionsPage): void {
    if (this.host.onUpdateWorkspaceEnvironment === undefined) return
    const fact = this.workspaces.byId.get(page.workspaceId)
    const environmentId = fact?.defaultEnvironmentId
    if (fact === undefined || environmentId === undefined || environmentId === '') return
    const environment = this.workspaces.environmentsById.get(environmentId)
    if (environment === undefined) return
    const resources = environment.resources.map(resource => ({ kind: 'dir' as const, path: resource.path }))
    const environmentPage: FolderEnvironmentPage = {
      workspaceId: page.workspaceId,
      environmentId,
      title: fact.title,
      viewRevision: page.viewRevision,
      baselineResources: resources,
      draftResources: [...resources],
      edited: false,
      selectedIndex: 0,
      unavailablePaths: new Set<string>(),
      checkController: undefined,
      busy: false,
      errorMessage: undefined,
    }
    this.folderEnvPage = environmentPage
    this.focus = 'folder-env'
    this.statusMessage = undefined
    this.startEnvironmentCheck(environmentPage)
    this.host.requestRender()
  }

  private startEnvironmentCheck(page: FolderEnvironmentPage): void {
    page.checkController?.abort()
    page.checkController = undefined
    const check = this.host.onCheckWorkspaceEnvironmentResources
    if (check === undefined) return
    const controller = new AbortController()
    page.checkController = controller
    let pending: Promise<WorkspaceEnvironmentCheckResult>
    try {
      pending = check([...page.draftResources], controller.signal)
    } catch (error) {
      page.checkController = undefined
      if (page.errorMessage === undefined) page.errorMessage = sanitizedPhysicalLine(safeErrorMessage(error))
      return
    }
    pending.then(
      result => this.settleEnvironmentCheck(page, controller, result),
      error => this.failEnvironmentCheck(page, controller, error),
    )
  }

  private settleEnvironmentCheck(
    page: FolderEnvironmentPage,
    controller: AbortController,
    result: WorkspaceEnvironmentCheckResult,
  ): void {
    if (this.disposed || this.folderEnvPage !== page || page.checkController !== controller
      || controller.signal.aborted || !this.folderEnvironmentCurrent(page)) return
    page.checkController = undefined
    if (result.kind === 'ok') {
      page.unavailablePaths = new Set(result.unavailablePaths)
    } else if (page.errorMessage === undefined) {
      page.errorMessage = sanitizedPhysicalLine(result.message)
    }
    this.host.requestRender()
  }

  private failEnvironmentCheck(
    page: FolderEnvironmentPage,
    controller: AbortController,
    error: unknown,
  ): void {
    if (this.disposed || this.folderEnvPage !== page || page.checkController !== controller
      || controller.signal.aborted || !this.folderEnvironmentCurrent(page)) return
    page.checkController = undefined
    if (page.errorMessage === undefined) page.errorMessage = sanitizedPhysicalLine(safeErrorMessage(error))
    this.host.requestRender()
  }

  /** Leave the folders editor. `keepActions` returns to the same Folder
   *  Actions page when it is still current; every other path retires the
   *  Folder page stack and returns to Browse. */
  private closeFolderEnvironment(keepActions: boolean): void {
    const page = this.folderEnvPage
    if (page === undefined) return
    page.checkController?.abort()
    page.checkController = undefined
    this.folderEnvPage = undefined
    if (keepActions && this.folderActionsPage !== undefined && !this.folderPageStale(this.folderActionsPage)) {
      this.focus = 'actions'
    } else {
      this.retireFolderActions()
      this.focus = 'list'
    }
    this.host.requestRender()
  }

  private handleFolderEnvironmentInput(data: string): void {
    const page = this.folderEnvPage
    if (page === undefined || page.busy) return
    const entries = page.draftResources.length + 1
    page.selectedIndex = Math.min(Math.max(0, page.selectedIndex), entries - 1)
    const moveTo = (next: number): void => {
      page.selectedIndex = (next + entries) % entries
      this.host.requestRender()
    }
    if (matchesKey(data, Key.up)) return moveTo(page.selectedIndex - 1)
    if (matchesKey(data, Key.down)) return moveTo(page.selectedIndex + 1)
    if (matchesKey(data, Key.home)) return moveTo(0)
    if (matchesKey(data, Key.end)) return moveTo(entries - 1)
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      if (page.selectedIndex === page.draftResources.length) this.openFolderEnvironmentChooser()
      return
    }
    if (data === 'm') return this.makeEnvironmentMain()
    if (data === 'x') return this.removeEnvironmentFolder()
    if (data === 'a') return this.openFolderEnvironmentChooser()
    if (data === 's') return this.saveFolderEnvironment()
  }

  private makeEnvironmentMain(): void {
    const page = this.folderEnvPage
    if (page === undefined || page.busy) return
    const index = page.selectedIndex
    if (index <= 0 || index >= page.draftResources.length) return
    const resource = page.draftResources[index]!
    if (page.unavailablePaths.has(resource.path)) return
    const next = [...page.draftResources]
    next.splice(index, 1)
    next.unshift(resource)
    page.draftResources = next
    page.selectedIndex = 0
    page.edited = true
    page.errorMessage = undefined
    this.statusMessage = undefined
    this.host.requestRender()
  }

  private removeEnvironmentFolder(): void {
    const page = this.folderEnvPage
    if (page === undefined || page.busy) return
    const index = page.selectedIndex
    if (index < 0 || index >= page.draftResources.length || page.draftResources.length <= 1) return
    const next = page.draftResources.filter((_, candidate) => candidate !== index)
    page.draftResources = next
    page.selectedIndex = Math.min(index, next.length)
    page.edited = true
    page.errorMessage = undefined
    this.statusMessage = undefined
    this.host.requestRender()
  }

  private openFolderEnvironmentChooser(): void {
    const page = this.folderEnvPage
    if (page === undefined || page.busy || this.directoryChooser !== undefined) return
    this.statusMessage = undefined
    this.directoryStatusError = false
    this.openDirectoryChooser(undefined, 'folder-env')
  }

  private saveFolderEnvironment(): void {
    const page = this.folderEnvPage
    if (page === undefined || page.busy) return
    if (!this.folderEnvironmentCurrent(page)) {
      this.statusMessage = 'Edit folders unavailable — view changed'
      this.closeFolderEnvironment(false)
      return
    }
    const update = this.host.onUpdateWorkspaceEnvironment
    if (update === undefined) return
    if (sameResources(page.draftResources, page.baselineResources)) {
      this.closeFolderEnvironment(true)
      return
    }
    page.busy = true
    page.errorMessage = undefined
    this.statusMessage = undefined
    this.host.requestRender()
    const liveSeat = (): boolean => !this.disposed && this.folderEnvPage === page
      && this.focus === 'folder-env' && this.folderEnvironmentCurrent(page)
    if (!liveSeat()) {
      page.busy = false
      this.statusMessage = 'Edit folders unavailable — view changed'
      this.closeFolderEnvironment(false)
      return
    }
    let pending: Promise<WorkspaceActionOutcome>
    try {
      pending = update(
        { workspaceId: page.workspaceId, viewRevision: page.viewRevision },
        page.environmentId,
        page.draftResources,
        liveSeat,
      )
    } catch (error) {
      page.busy = false
      page.errorMessage = sanitizedPhysicalLine(safeErrorMessage(error))
      this.host.requestRender()
      return
    }
    pending.then(
      outcome => this.settleFolderEnvironment(page, outcome),
      error => this.failFolderEnvironment(page, error),
    )
  }

  private settleFolderEnvironment(page: FolderEnvironmentPage, outcome: WorkspaceActionOutcome): void {
    if (this.disposed) return
    if (this.folderEnvPage !== page) {
      this.statusMessage = this.folderOutcomeStatus(outcome, 'Edit folders')
      this.host.requestRender()
      return
    }
    switch (outcome.kind) {
      case 'environment-updated':
        this.statusMessage = outcome.notice
        this.closeFolderEnvironment(false)
        return
      case 'refused':
        page.busy = false
        page.errorMessage = outcome.notice
        if (outcome.code === 'workspace/environment-resources-invalid') this.startEnvironmentCheck(page)
        this.host.requestRender()
        return
      case 'busy':
        page.busy = false
        page.errorMessage = outcome.notice
        this.host.requestRender()
        return
      case 'stale':
        this.statusMessage = this.folderOutcomeStatus(outcome, 'Edit folders')
        this.closeFolderEnvironment(false)
        return
      case 'indeterminate':
      case 'unavailable':
        this.statusMessage = outcome.notice
        this.closeFolderEnvironment(false)
        return
      default:
        this.statusMessage = this.folderOutcomeStatus(outcome, 'Edit folders')
        this.closeFolderEnvironment(false)
    }
  }

  private failFolderEnvironment(page: FolderEnvironmentPage, error: unknown): void {
    if (this.disposed || this.folderEnvPage !== page) return
    page.busy = false
    page.errorMessage = sanitizedPhysicalLine(safeErrorMessage(error))
    this.host.requestRender()
  }

  /** The busy row of the in-flight Actions verb, so a pin never claims it is
   *  archiving. */
  private actionPendingLabel(page: SessionActionsPage): string {
    switch (page.pending) {
      case 'copy': return 'Copying…'
      case 'archive': return 'Archiving…'
      case 'unarchive': return 'Unarchiving…'
      case 'pin': return 'Pinning…'
      case 'unpin': return 'Unpinning…'
      case 'fork': return 'Forking…'
      default: return page.archive === 'archived' ? 'Unarchiving…' : 'Archiving…'
    }
  }

  /** F4: open the same-lease View Options page (Group/Sort/Archived). */
  private openView(): void {
    if (this.host.onSetViewOption === undefined) return
    if (this.chooserMode() || this.directoryEntryActive) return
    if (this.snapshot.resumePending || this.newSessionPending !== undefined) return
    this.viewPage = {
      returnFocus: this.focus === 'search-results' ? 'search-results' : 'list',
      index: 0,
      offset: 0,
    }
    this.focus = 'view'
    this.host.requestRender()
  }

  private closeView(): void {
    const page = this.viewPage
    if (page === undefined) return
    this.viewPage = undefined
    this.focus = page.returnFocus
    this.host.requestRender()
  }

  private handleViewInput(data: string): void {
    const page = this.viewPage
    if (page === undefined) return
    if (matchesKey(data, Key.up)) {
      page.index = (page.index - 1 + VIEW_OPTION_COUNT) % VIEW_OPTION_COUNT
      return this.host.requestRender()
    }
    if (matchesKey(data, Key.down)) {
      page.index = (page.index + 1) % VIEW_OPTION_COUNT
      return this.host.requestRender()
    }
    if (matchesKey(data, Key.home)) {
      page.index = 0
      return this.host.requestRender()
    }
    if (matchesKey(data, Key.end)) {
      page.index = VIEW_OPTION_COUNT - 1
      return this.host.requestRender()
    }
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      const option = viewOptionAt(page.index)
      if (this.lastPaintedViewOptions.includes(option.id)) this.applyViewOption(option.option)
    }
  }

  /** ONE View selection applies immediately to the SAME Browse view and
   *  returns to it; there is no Save/Apply step and no Host write. */
  private applyViewOption(option: SessionBrowserViewOption): void {
    const page = this.viewPage
    if (page === undefined) return
    // Commit the return BEFORE the owner can synchronously notify/render.
    this.viewPage = undefined
    this.focus = page.returnFocus
    this.host.onSetViewOption?.(option)
    this.host.requestRender()
  }

  /** The View page's ONE keyboard/wheel position move. Keyboard wraps; the
   *  wheel navigates within the real eight-candidate range. */
  private moveViewSelection(delta: number): void {
    const page = this.viewPage
    if (page === undefined || delta === 0) return
    page.index = Math.min(Math.max(0, page.index + delta), VIEW_OPTION_COUNT - 1)
    this.host.requestRender()
  }

  private closeConfirm(): void {
    const page = this.confirmPage
    if (page === undefined) return
    this.confirmPage = undefined
    this.focus = this.actionsPage === undefined ? page.returnFocus : 'actions'
    // Cancel returns to the parent Actions page; apply the existing stale-page
    // normalization BEFORE painting the old pin offer. If the captured pin
    // page is stale it is retired to the original legal Browse/Search context.
    this.ensureSelection()
    this.host.requestRender()
  }

  private handleConfirmInput(data: string): void {
    const page = this.confirmPage
    if (page === undefined || page.busy) return
    if (matchesKey(data, Key.up) || matchesKey(data, Key.down)
      || matchesKey(data, Key.left) || matchesKey(data, Key.right)
      || matchesKey(data, Key.tab)) {
      // Stop & Archive is selectable only while the whole decision is readable.
      page.index = page.index === 0 && this.lastPaintedConfirmStop ? 1 : 0
      return this.host.requestRender()
    }
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      this.runConfirmSelection()
    }
  }

  private runConfirmSelection(): void {
    const page = this.confirmPage
    if (page === undefined || page.busy) return
    if (page.index === 0) {
      this.closeConfirm()
      return
    }
    if (!this.actionTargetAdmitted(page.sessionId, page.returnFocus)) {
      this.confirmPage = undefined
      this.actionsPage = undefined
      this.focus = page.returnFocus
      this.host.requestRender()
      return
    }
    const run = this.host.onConfirmArchiveStop
    if (run === undefined) return
    // A commit row the current frame did not paint is not a decision target.
    if (!this.lastPaintedConfirmStop) return
    page.busy = true
    this.host.requestRender()
    let pending: Promise<SessionArchiveActionOutcome>
    try {
      pending = run(page.sessionId, page.viewRevision)
    } catch (error) {
      this.failConfirmPage(page, error)
      return
    }
    pending.then((outcome) => {
      if (this.disposed) return
      if (this.confirmPage !== page) {
        this.statusMessage = this.archiveOutcomeStatus(outcome)
        this.host.requestRender()
        return
      }
      page.busy = false
      this.confirmPage = undefined
      this.actionsPage = undefined
      this.focus = page.returnFocus
      this.statusMessage = this.archiveOutcomeStatus(outcome)
      this.host.requestRender()
    }, error => this.failConfirmPage(page, error))
  }

  private failConfirmPage(page: SessionConfirmPage, error: unknown): void {
    if (this.disposed) return
    if (this.confirmPage !== page) {
      this.statusMessage = sanitizedPhysicalLine(safeErrorMessage(error))
      this.host.requestRender()
      return
    }
    page.busy = false
    this.confirmPage = undefined
    this.actionsPage = undefined
    this.focus = page.returnFocus
    this.statusMessage = sanitizedPhysicalLine(safeErrorMessage(error))
    this.host.requestRender()
  }

  /** Open the ONE per-open inline Host-directory editor. The initial recovery
   *  path and the user's Add row/mouse entry all share this same entry. */
  private openDirectoryChooser(
    initialPath?: string,
    target: 'add-workspace' | 'folder-env' = 'add-workspace',
  ): void {
    if (this.directoryChooser !== undefined) return
    this.directoryChooserTarget = target
    this.directoryChooser = new HostDirectoryChooser({
      list: this.host.onListDirectory,
      onChange: () => {
        if (!this.disposed) this.host.requestRender()
      },
    }, initialPath)
    this.focus = 'directory'
    this.directoryChooser.begin()
    this.host.requestRender()
  }

  /** Release the editor and its Host reads. An owner-origin close (a
   *  registered path / the whole panel lease) passes `false` to avoid a paint
   *  request for a surface that is already retiring. */
  private closeDirectoryChooser(requestRender = true): void {
    const chooser = this.directoryChooser
    if (chooser === undefined) return
    const target = this.directoryChooserTarget
    this.directoryChooserTarget = 'add-workspace'
    this.directoryChooser = undefined
    chooser.dispose()
    this.statusMessage = undefined
    this.directoryStatusError = false
    this.paintedDirectorySuggestionPaths = []
    this.directoryEditorPainted = false
    this.focus = target === 'folder-env' && this.folderEnvPage !== undefined ? 'folder-env' : 'list'
    if (requestRender && !this.disposed) this.host.requestRender()
  }

  /** The editor is OPEN exactly when its ONE controller exists. */
  private get directoryEntryActive(): boolean {
    return this.directoryChooser !== undefined
  }

  private handleDirectoryInput(data: string): void {
    const chooser = this.directoryChooser
    if (chooser === undefined || this.directorySubmitting) return
    if (matchesKey(data, Key.escape)) {
      // The FIRST Esc only hides a genuinely painted suggestion block; the
      // second (or the first when nothing was painted) returns to the tree.
      if (this.paintedDirectorySuggestionPaths.length > 0) {
        chooser.hideSuggestions()
        this.host.requestRender()
        return
      }
      this.closeDirectoryChooser()
      return
    }
    if (matchesKey(data, Key.shift(Key.tab))) return
    if (matchesKey(data, Key.up) || matchesKey(data, Key.down)) {
      // Arrow selection is admitted ONLY against candidates this frame really
      // painted; a logical query result on an unpainted tiny frame is inert.
      if (this.paintedDirectorySuggestionPaths.length === 0) return
      chooser.handleInput(data)
      this.host.requestRender()
      return
    }
    if (matchesKey(data, Key.tab)) {
      const snapshot = chooser.snapshot()
      const selected = snapshot.candidates[snapshot.selectedIndex]
      if (selected === undefined) return
      if (!this.paintedDirectorySuggestionPaths.includes(selected.path)) return
      this.statusMessage = undefined
      this.directoryStatusError = false
      chooser.acceptPaintedCandidate(selected.path)
      this.host.requestRender()
      return
    }
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      this.handleDirectorySubmit()
      return
    }
    const before = chooser.input.getValue()
    chooser.handleInput(data)
    if (chooser.input.getValue() !== before) {
      this.statusMessage = undefined
      this.directoryStatusError = false
      this.host.requestRender()
    }
  }

  private handleDirectorySubmit(): void {
    if (this.directorySubmitting) return
    // Submit only a path this frame really painted: on a frame too short for
    // the input row, Enter must not verify an unseen/prefilled path.
    if (!this.directoryEditorPainted) return
    const chooser = this.directoryChooser
    if (chooser === undefined) return
    const folderEnvironment = this.directoryChooserTarget === 'folder-env'
    const onAddDirectory = this.host.onAddDirectory
    if (!folderEnvironment && onAddDirectory === undefined) return
    // The value is submitted VERBATIM: a meaningful trailing space/segment is
    // never trimmed into another path. Only empty and a shape that is
    // definitely non-absolute for the KNOWN Host dialect are refused here;
    // while the Host dialect is unknown the Host resolve remains the judge.
    const raw = chooser.input.getValue()
    if (raw.trim() === '') {
      this.statusMessage = 'Enter an absolute Host path.'
      this.directoryStatusError = true
      this.host.requestRender()
      return
    }
    const snapshot = chooser.snapshot()
    if (snapshot.hostHome !== undefined) {
      const query = hostDirectoryQuery(raw, snapshot.hostHome)
      if (query.kind === 'invalid') {
        this.statusMessage = query.reason
        this.directoryStatusError = true
        this.host.requestRender()
        return
      }
      if (query.kind === 'empty') return
    }
    if (folderEnvironment) {
      const page = this.folderEnvPage
      if (page === undefined || page.busy) {
        this.closeDirectoryChooser(false)
        this.host.requestRender()
        return
      }
      this.closeDirectoryChooser(false)
      const existing = page.draftResources.findIndex(resource => resource.path === raw)
      if (existing >= 0) {
        page.selectedIndex = existing
        this.statusMessage = 'Folder already listed'
      } else {
        page.draftResources = [...page.draftResources, { kind: 'dir', path: raw }]
        page.selectedIndex = page.draftResources.length - 1
        page.edited = true
        page.errorMessage = undefined
        this.statusMessage = undefined
      }
      this.host.requestRender()
      return
    }
    chooser.hideSuggestions()
    this.directorySubmitting = true
    this.statusMessage = undefined
    this.directoryStatusError = false
    this.host.requestRender()
    onAddDirectory!(raw, (outcome) => {
      if (this.disposed) return
      this.directorySubmitting = false
      if (outcome.kind === 'registered') {
        this.nextCreateWorkspaceId = outcome.workspaceId
        if (this.options.initialDirectoryChooser === true) {
          this.closeDirectoryChooser(false)
          this.host.onClose()
          return
        }
        this.closeDirectoryChooser(false)
        this.statusMessage = `Directory added: ${outcome.path}`
        this.directoryStatusError = false
      } else {
        // A Host refusal keeps the raw value editable; the chooser was hidden
        // for the pending verification and a real edit queries again.
        this.statusMessage = outcome.message
        this.directoryStatusError = true
      }
      this.host.requestRender()
    }, this.chooserMode() ? { activateOnSuccess: true } : undefined)
  }

  private chooserMode(): boolean {
    return this.options.initialDirectoryChooser === true
  }

  /** The ONE Folder-New dispatch: ONE per-operation pending object, settled
   *  only by that operation's own owner callback. A late callback from an
   *  earlier operation/open can never unlock a newer one. */
  private startNewSession(workspaceId: string): void {
    if (this.newSessionPending !== undefined) return
    const pending = { workspaceId }
    this.newSessionPending = pending
    this.host.onNewSession?.(workspaceId, (_outcome) => {
      if (this.disposed) return
      if (this.newSessionPending !== pending) return
      this.newSessionPending = undefined
      this.host.requestRender()
    })
  }

  private handleListInput(data: string): void {
    const rows = this.treeRows()
    if (matchesKey(data, Key.up)) return this.moveBrowseSelection(-1)
    if (matchesKey(data, Key.down)) return this.moveBrowseSelection(1)
    if (matchesKey(data, Key.pageUp)) return this.moveBrowseSelection(-Math.max(1, this.lastPaintedListRows - 1))
    if (matchesKey(data, Key.pageDown)) return this.moveBrowseSelection(Math.max(1, this.lastPaintedListRows - 1))
    if (matchesKey(data, Key.home)) return this.selectBrowseIndex(0)
    if (matchesKey(data, Key.end)) return this.selectBrowseIndex(rows.length - 1)
    if (matchesKey(data, Key.tab)) return this.jumpWorkspace(1)
    if (matchesKey(data, Key.shift(Key.tab))) return this.jumpWorkspace(-1)
    if (matchesKey(data, Key.right)) return this.expandSelectedFolder()
    if (matchesKey(data, Key.left)) return this.collapseOrParent()
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) return this.activateSelectedBrowseRow()
    if (matchesKey(data, SESSION_WORKSPACE_CHORDS.inspect.keys[0])) {
      this.openInspector()
      return
    }
    if (data === ' ' || matchesKey(data, Key.space)) {
      this.openReader()
      return
    }
    if (data === '/') {
      this.enterSearch('search')
      return
    }
    if (data.length > 0 && !/[\x00-\x1f\x7f]/u.test(data) && !data.includes('\x1b')) {
      this.enterSearch('search')
      this.searchInput.setValue(data)
      this.host.onQueryChange(data)
    }
  }

  private handleSearchInput(data: string): void {
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      // The safe two-Enter contract: the first Enter only moves focus to the
      // first REAL result; a second Enter from the result list is the resume.
      if (this.snapshot.searchResults.length > 0) {
        this.searchMoreSelected = false
        this.searchLoadMoreAnchorCount = undefined
        this.selectedSearchSessionId = this.snapshot.searchResults[0]!.row.id
        this.focus = 'search-results'
        this.host.requestRender()
      }
      return
    }
    if (matchesKey(data, Key.down)) {
      if (this.snapshot.searchResults.length > 0) {
        this.searchMoreSelected = false
        this.searchLoadMoreAnchorCount = undefined
        this.selectedSearchSessionId = this.snapshot.searchResults[0]!.row.id
        this.focus = 'search-results'
        this.host.requestRender()
      }
      return
    }
    if (matchesKey(data, Key.tab)) {
      // An active query keeps Tab INSIDE the global search (input → results):
      // a browse tab can never hide the Host's global hits. An empty query is
      // the plain browse focus ring, so Tab returns to the Session List.
      if (this.searchInput.getValue() !== '' && this.snapshot.searchResults.length > 0) {
        this.searchMoreSelected = false
        this.searchLoadMoreAnchorCount = undefined
        this.selectedSearchSessionId = this.snapshot.searchResults[0]!.row.id
        this.focus = 'search-results'
        this.host.requestRender()
      } else if (this.searchInput.getValue() === '') {
        this.leaveSearch()
      }
      return
    }
    if (matchesKey(data, Key.shift(Key.tab))) {
      this.leaveSearch()
      return
    }
    const before = this.searchInput.getValue()
    this.searchInput.handleInput(data)
    const after = this.searchInput.getValue()
    if (after === before || this.applyingSeed) return
    this.userEdited = true
    this.searchMoreSelected = false
    this.searchLoadMoreAnchorCount = undefined
    this.host.onQueryChange(after)
  }

  private handleResultsInput(data: string): void {
    if (matchesKey(data, Key.up)) return this.moveSelection(-1)
    if (matchesKey(data, Key.down)) return this.moveSelection(1)
    if (matchesKey(data, Key.pageUp)) return this.moveSelection(-Math.max(1, this.lastPaintedListRows - 1))
    if (matchesKey(data, Key.pageDown)) return this.moveSelection(Math.max(1, this.lastPaintedListRows - 1))
    if (matchesKey(data, Key.home)) return this.selectIndex(0)
    if (matchesKey(data, Key.end)) {
      const max = this.maxSearchResultIndex()
      if (max >= 0) this.selectIndex(max)
      return
    }
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      if (this.searchMoreSelected) {
        if (this.lastPaintedSearchMore) this.loadMoreSearch()
        return
      }
      // Search results are flat Session rows: a Folder/Show-more selection
      // that belongs to the browse tree (kept as the browse selection while the
      // user searches) can never absorb the result-list Enter.
      this.resumeSelected()
      return
    }
    if (data === ' ' || matchesKey(data, Key.space)) {
      this.openReader()
      return
    }
    if (matchesKey(data, SESSION_WORKSPACE_CHORDS.inspect.keys[0])) {
      this.openInspector()
      return
    }
    if (matchesKey(data, Key.backspace)) {
      this.focus = 'search'
      this.host.requestRender()
      return
    }
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.shift(Key.tab))) {
      this.focus = 'search'
      this.host.requestRender()
    }
  }

  private moveBrowseSelection(delta: number): void {
    const rows = this.treeRows()
    if (rows.length === 0) return
    this.browseSelectionUserOwned = true
    const current = rows.findIndex(row => row.id === this.selectedBrowseRowId)
    const next = Math.min(Math.max(0, (current < 0 ? 0 : current) + delta), rows.length - 1)
    this.selectedBrowseRowId = rows[next]!.id
    this.host.requestRender()
  }

  private selectBrowseIndex(index: number): void {
    const rows = this.treeRows()
    if (rows.length === 0) return
    this.browseSelectionUserOwned = true
    this.selectedBrowseRowId = rows[Math.min(Math.max(0, index), rows.length - 1)]!.id
    this.host.requestRender()
  }

  /** Tab/Shift+Tab: ONE step between Folder TITLES, skipping their children. */
  private jumpWorkspace(direction: 1 | -1): void {
    const rows = this.treeRows()
    const folders = rows.filter((row): row is Extract<PiTuiWorkspaceTreeRow, { kind: 'folder' }> => row.kind === 'folder')
    if (folders.length === 0) return
    this.browseSelectionUserOwned = true
    const selected = this.selectedBrowseRow()
    let index = -1
    if (selected?.kind === 'folder') {
      index = folders.findIndex(folder => folder.id === selected.id)
    } else if (selected !== undefined && selected.kind !== 'addDirectory') {
      index = folders.findIndex(folder => folder.workspaceId === selected.workspaceId)
    }
    if (index < 0) {
      this.selectedBrowseRowId = (direction > 0 ? folders[0]! : folders[folders.length - 1]!).id
    } else {
      this.selectedBrowseRowId = folders[(index + direction + folders.length) % folders.length]!.id
    }
    this.host.requestRender()
  }

  /** Right: expand a collapsed Folder, or enter its first visible child. */
  private expandSelectedFolder(): void {
    const row = this.selectedBrowseRow()
    if (row?.kind !== 'folder') return
    this.browseSelectionUserOwned = true
    if (!row.expanded) {
      this.toggleWorkspace(row.workspaceId)
      return
    }
    const rows = this.treeRows()
    const index = rows.findIndex(candidate => candidate.id === row.id)
    if (index < 0) return
    // The first real DIRECT child may itself be a nested Folder or the inline
    // New action: Right only MOVES onto it; Enter is still its own verb. A
    // following sibling is never a child, so an expanded empty Folder is inert.
    const child = rows.slice(index + 1).find((candidate) => {
      if (candidate.kind === 'addDirectory' || candidate.depth !== row.depth + 1) return false
      return candidate.kind === 'folder'
        ? candidate.parentWorkspaceId === row.workspaceId
        : candidate.workspaceId === row.workspaceId
    })
    if (child === undefined) return
    this.selectedBrowseRowId = child.id
    this.host.requestRender()
  }

  /** Left: focus the parent Folder of a child row, or collapse an expanded Folder. */
  private collapseOrParent(): void {
    const row = this.selectedBrowseRow()
    if (row === undefined) return
    this.browseSelectionUserOwned = true
    if (row.kind === 'folder') {
      if (row.expanded) {
        this.toggleWorkspace(row.workspaceId)
        return
      }
      if (row.parentWorkspaceId === undefined) return
      const parent = this.treeRows().find(candidate => candidate.kind === 'folder' && candidate.workspaceId === row.parentWorkspaceId)
      if (parent !== undefined) this.selectedBrowseRowId = parent.id
      return
    }
    if (row.kind === 'addDirectory') return
    const parent = this.treeRows().find(candidate => candidate.kind === 'folder' && candidate.workspaceId === row.workspaceId)
    if (parent === undefined) return
    this.selectedBrowseRowId = parent.id
    this.host.requestRender()
  }

  private activateSelectedBrowseRow(): void {
    const row = this.selectedBrowseRow()
    if (row === undefined) return
    this.browseSelectionUserOwned = true
    if (!this.lastPaintedTreeIds.includes(row.id)) return
    switch (row.kind) {
      case 'folder':
        if (this.chooserMode() && this.options.currentSessionId === undefined && this.workspaces.byId.has(row.workspaceId)) {
          const workspace = this.workspaces.byId.get(row.workspaceId)!
          // Commit the local selection BEFORE the callback: an owner that closes
          // this panel synchronously must not be overwritten afterwards.
          this.selectedBrowseRowId = row.id
          this.host.onUseDirectory?.(workspace.workspaceId, workspace.path)
          this.host.onClose()
          return
        }
        this.toggleWorkspace(row.workspaceId)
        return
      case 'newSession':
        this.startNewSession(row.workspaceId)
        return
      case 'addDirectory':
        this.openDirectoryChooser()
        return
      case 'showMore':
        this.revealMore(row.workspaceId)
        return
      case 'session':
        this.resumeSelected()
        return
    }
  }

  /** The archived row's ONE explicit recovery verb: dispatch the exact painted
   *  target + observation revision. A newer view makes the gesture stale before
   *  any write; the result is stated truthfully and the row is never opened. */
  private unarchiveSession(sessionId: string): void {
    if (this.unarchivePending !== undefined || this.disposed) return
    const fact = this.searchMode
      ? this.snapshot.searchResults.find(result => result.row.id === sessionId)?.row
      : this.frameView().rowsById.get(sessionId)
    if (fact?.archive !== 'archived') return
    const painted = this.searchMode ? this.lastPaintedResultIds : this.lastPaintedBrowseIds
    if (!painted.includes(sessionId)) return
    const run = this.host.onUnarchiveSession
    if (run === undefined) return
    this.unarchivePending = sessionId
    this.host.requestRender()
    let pending: Promise<SessionArchiveActionOutcome>
    try {
      pending = run(sessionId, this.snapshot.workspace?.revision ?? 0)
    } catch (error) {
      this.unarchivePending = undefined
      this.statusMessage = sanitizedPhysicalLine(safeErrorMessage(error))
      this.host.requestRender()
      return
    }
    pending.then((outcome) => {
      if (this.disposed) return
      this.unarchivePending = undefined
      this.statusMessage = outcome.kind === 'stale'
        ? 'Archive unavailable — view changed'
        : outcome.kind === 'needs-confirmation'
          ? 'Not archived · Session is still active'
          : outcome.notice
      this.host.requestRender()
    }, (error) => {
      if (this.disposed) return
      this.unarchivePending = undefined
      this.statusMessage = sanitizedPhysicalLine(safeErrorMessage(error))
      this.host.requestRender()
    })
  }

  private toggleWorkspace(workspaceId: string): void {
    this.browseSelectionUserOwned = true
    const folder = this.treeRows().find(row => row.kind === 'folder' && row.workspaceId === workspaceId)
    if (folder?.kind !== 'folder') return
    const expanded = !folder.expanded
    this.workspaceExpanded.set(workspaceId, expanded)
    if (expanded && !this.workspaceHistoryLimit.has(workspaceId)) {
      const view = this.view()
      const isPriority = workspaceId === view.currentWorkspaceId || workspaceId === view.nextCreateWorkspaceId
      this.workspaceHistoryLimit.set(workspaceId, isPriority ? 8 : 5)
    }
    this.selectedBrowseRowId = folder.id
    this.host.requestRender()
  }

  private revealMore(workspaceId: string): void {
    this.browseSelectionUserOwned = true
    const folder = this.treeRows().find(row => row.kind === 'folder' && row.workspaceId === workspaceId)
    const wasExpanded = folder?.kind === 'folder' && folder.expanded
    this.workspaceExpanded.set(workspaceId, true)
    if (!wasExpanded) {
      // Not reachable from the painted tree (Show more only exists on an
      // expanded Folder), but keep the historical one-shot expansion semantics
      // for a direct caller: reveal the shared manual five and stay on More.
      this.workspaceHistoryLimit.set(workspaceId, 5)
      this.selectedBrowseRowId = `more:${workspaceId}`
      this.ensureSelection()
      this.host.requestRender()
      return
    }
    const view = this.view()
    // The ordinary Recent sequence is `priority === 'recent' && !pinned`: a
    // known pin is always visible and never consumes the history quota, so it
    // must not lengthen or anchor a `Show more` page.
    const orderedRecentIds = view.groups
      .find(group => group.workspaceId === workspaceId)?.ids
      .filter((id) => {
        const fact = view.rowsById.get(id)
        return fact !== undefined && isOrdinaryRecentRow(fact)
      }) ?? []
    const old = this.effectiveHistoryLimit(view, workspaceId)
    const batch = Math.max(5, this.lastPaintedListRows)
    const target = Math.min(orderedRecentIds.length, old + batch)
    const oldTreeIds = new Set(this.treeRows(view).map(row => row.id))
    this.workspaceHistoryLimit.set(workspaceId, target)
    // `Show more` reveals a whole painted list page. Put the typed cursor on the
    // FIRST Session this activation really added: a row the old tree already
    // forced visible (Current/selected) is not a new reveal.
    const newlyPainted = orderedRecentIds.slice(old, target)
      .find(id => !oldTreeIds.has(`session:${id}`))
    this.selectedBrowseRowId = newlyPainted === undefined
      ? (target < orderedRecentIds.length ? `more:${workspaceId}` : `workspace:${workspaceId}`)
      : `session:${newlyPainted}`
    // Keep the old scroll anchor: the NEXT render rebases it to make the new
    // selection visible instead of jumping to the end of the list.
    this.ensureSelection()
    this.host.requestRender()
  }

  private searchLoadMoreOffered(): boolean {
    return this.searchMode
      && this.snapshot.searchState === 'ready'
      && this.snapshot.hasMore
      && this.host.onLoadMoreSearch !== undefined
  }

  private loadMoreSearch(): void {
    if (this.disposed || !this.searchLoadMoreOffered() || this.snapshot.searchLoadingMore === true) return
    if (this.searchMoreSelected) this.searchLoadMoreAnchorCount = this.snapshot.searchResults.length
    this.host.onLoadMoreSearch!()
  }

  private maxSearchResultIndex(): number {
    const rows = this.snapshot.searchResults
    return rows.length === 0
      ? -1
      : (this.searchLoadMoreOffered() && this.snapshot.searchLoadingMore !== true ? rows.length : rows.length - 1)
  }

  private moveSelection(delta: number): void {
    const rows = this.snapshot.searchResults.map(result => result.row.id)
    const max = this.maxSearchResultIndex()
    if (max < 0) return
    const current = this.searchMoreSelected
      ? rows.length
      : rows.findIndex(rowId => rowId === this.selectedSearchSessionId)
    const next = Math.min(Math.max(0, (current < 0 ? 0 : current) + delta), max)
    this.selectIndex(next)
  }

  private selectIndex(index: number): void {
    const rows = this.snapshot.searchResults.map(result => result.row.id)
    const max = this.maxSearchResultIndex()
    if (max < 0) return
    const clamped = Math.min(Math.max(0, index), max)
    this.searchLoadMoreAnchorCount = undefined
    if (clamped === rows.length) {
      this.searchMoreSelected = true
      this.selectedSearchSessionId = undefined
    } else {
      this.searchMoreSelected = false
      this.selectedSearchSessionId = rows[clamped]!
    }
    this.host.requestRender()
  }

  private resumeSelected(): void {
    // Reader Enter is inert. Only the two list surfaces can reach the guarded
    // Open/Return admission, and only through a row this frame really painted.
    if (this.focus !== 'list' && this.focus !== 'search-results') return
    if (this.snapshot.resumePending) return
    const target = this.searchMode
      ? this.selectedSearchSessionId
      : this.selectedBrowseSessionId()
    if (target === undefined) return
    const listed = this.searchMode
      ? this.snapshot.searchResults.map(result => result.row.id)
      : this.view().listIds
    if (!listed.includes(target)) return
    const painted = this.searchMode ? this.lastPaintedResultIds : this.lastPaintedBrowseIds
    if (!painted.includes(target)) return
    // SB-3: archive classification comes BEFORE the current-row Return. An
    // archived actual-current row is READ-ONLY and its ONE Enter verb is the
    // existing Unarchive; an unknown fact never opens or returns.
    const searchRow = this.searchMode
      ? this.snapshot.searchResults.find(result => result.row.id === target)?.row
      : undefined
    const fact = searchRow ?? this.frameView().rowsById.get(target)
    if (fact?.archive === 'archived') {
      if (this.host.onUnarchiveSession !== undefined && this.unarchivePending === undefined) {
        this.unarchiveSession(target)
      } else if (this.host.onUnarchiveSession === undefined) {
        this.statusMessage = 'Session archived — resolve or unarchive'
        this.host.requestRender()
      }
      return
    }
    if (fact?.archive === 'unknown' || this.frameView().rowsById.get(target)?.openable === false) {
      this.statusMessage = 'Archive unavailable — Session archive state is unknown'
      this.host.requestRender()
      return
    }
    // Activating the Session this Browser was opened from returns to it: the
    // Browser closes and the Session, draft, turn and writer stay untouched.
    // This is the SAME guarded admission as a Resume, decided only after the
    // listed/painted/archive gates, and it never emits a Resume intent.
    if (target === this.options.currentSessionId) {
      this.host.onClose()
      return
    }
    this.host.onResume(target)
  }

  // ── Search / selector ───────────────────────────────────────────────────

  private enterSearch(focus: 'search' | 'search-results'): void {
    // The inline Host path editor and the global search are NEVER concurrent:
    // the editor owns the keyboard until Enter/Cancel settles it.
    if (this.directoryEntryActive) return
    if (!this.searchMode) {
      this.searchReturn = { rowId: this.selectedBrowseRowId, treeScrollAnchorId: this.treeScrollAnchorId }
    }
    this.searchMode = true
    this.focus = focus
    this.ensureSelection()
    this.host.requestRender()
  }

  private leaveSearch(): void {
    this.searchMode = false
    this.focus = 'list'
    this.searchMoreSelected = false
    this.searchLoadMoreAnchorCount = undefined
    this.selectedBrowseRowId = this.searchReturn?.rowId
    this.treeScrollAnchorId = this.searchReturn?.treeScrollAnchorId
    this.searchReturn = undefined
    this.ensureSelection()
    this.host.requestRender()
  }

  // ── Mouse (last painted frame only) ─────────────────────────────────────

  private regionAt(x: number, y: number): HitRegion | undefined {
    for (const region of this.hitFrame.regions) {
      if (region.line !== y) continue
      if (x >= region.xStart && x <= region.xEnd) return region
    }
    return undefined
  }

  onCellPress(x: number, y: number): void {
    if (this.disposed) return
    const region = this.regionAt(x, y)
    // A wheel-only viewport row is inert for the click path: a press on its
    // blank cells behaves like the previously unpainted background (no press).
    this.pressed = region === undefined || isWheelZone(region.kind)
      ? undefined
      : {
        revision: this.hitFrame.revision,
        kind: region.kind,
        action: region.action,
        id: region.id,
        xStart: region.xStart,
        xEnd: region.xEnd,
        line: region.line,
        rows: this.host.rows(),
        columns: this.host.columns(),
      }
    // Click-to-position on the input this frame really painted. The panel
    // stays the keyboard owner; only the private Input's cursor moves.
    if (region?.kind === 'directory-input' && this.directoryInputDisplaySafe
      && this.directoryChooser !== undefined && !this.directorySubmitting) {
      this.directoryChooser.input.handleMouse({
        type: 'press',
        button: 'left',
        x,
        y: 0,
        screenX: x,
        screenY: y,
        width: this.lastDirectoryInputWidth,
        height: 1,
        shift: false,
        alt: false,
        ctrl: false,
      })
      this.host.requestRender()
    }
    // SB-4B: the SAME click-to-position contract for the raw title editor.
    if (region?.kind === 'rename-input' && this.renameInputDisplaySafe
      && this.renamePage !== undefined && !this.renameSubmitting) {
      this.renameInput.handleMouse({
        type: 'press',
        button: 'left',
        x,
        y: 0,
        screenX: x,
        screenY: y,
        width: this.lastRenameInputWidth,
        height: 1,
        shift: false,
        alt: false,
        ctrl: false,
      })
      this.host.requestRender()
    }
  }

  onCellClick(x: number, y: number): void {
    if (this.disposed) return
    const pressed = this.pressed
    this.pressed = undefined
    if (pressed === undefined) return
    // The frame the user pressed must still be the frame at the release: a
    // scroll/resize/search/Activity/content change between the two halves
    // drops the gesture instead of activating a target that appeared later.
    // A resize that has NOT repainted yet leaves the previous frame revision in
    // place, so the LIVE grant is re-proved too: an old physical cell can never
    // replay a bar action after the terminal moved.
    if (this.host.rows() !== pressed.rows || this.host.columns() !== pressed.columns) return
    if (pressed.revision !== this.hitFrame.revision) return
    const region = this.regionAt(x, y)
    if (region === undefined
      || region.kind !== pressed.kind
      || region.action !== pressed.action
      || region.id !== pressed.id
      || region.xStart !== pressed.xStart
      || region.xEnd !== pressed.xEnd
      || region.line !== pressed.line) return
    this.activateRegion(region)
  }

  /** The ONE wheel-only target the LAST painted frame published under this
   *  cell. A click region that shares the cell is never a wheel source. */
  private wheelZoneAt(x: number, y: number): HitRegion | undefined {
    for (const region of this.hitFrame.regions) {
      if (region.line !== y || !isWheelZone(region.kind)) continue
      if (x >= region.xStart && x <= region.xEnd) return region
    }
    return undefined
  }

  /** Consume every wheel that reaches this leased screen and route only a
   *  valid last-painted pane row onto the pane's EXISTING selection/scroll
   *  method. Primary clicks keep their own `onCellPress`/`onCellClick` pair. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.disposed || event.type !== 'wheel') return undefined
    // Every wheel belongs to this leased surface: it is never left to the
    // background Transcript's `routeWheel`, even when it hits no scroll pane.
    const consumed: TuiMouseEventResult = { handled: true, render: false }
    const frame = this.hitFrame
    // Act only on the frame the user really sees: a resize that has not
    // repainted yet, or an event grant that is not this frame's root box,
    // leaves the old hit map inert.
    if (this.host.rows() !== frame.rows
      || this.host.columns() !== frame.columns
      || event.height !== frame.rows
      || event.width !== frame.columns) return consumed
    const delta = event.wheelDelta ?? 0
    if (delta === 0) return consumed
    const zone = this.wheelZoneAt(event.x, event.y)
    if (zone === undefined) return consumed
    switch (zone.kind) {
      case 'wheel-browse':
        if (this.focus !== 'list' || this.searchMode || this.directoryEntryActive) return consumed
        this.pressed = undefined
        this.moveBrowseSelection(delta)
        return consumed
      case 'wheel-results':
        if (!this.searchMode || this.directoryEntryActive
          || (this.focus !== 'search' && this.focus !== 'search-results')) return consumed
        this.pressed = undefined
        this.focus = 'search-results'
        this.moveSelection(delta)
        return consumed
      case 'wheel-reader':
        if (this.focus !== 'reader' || this.reader === undefined || this.reader.state.kind !== 'ready') return consumed
        this.pressed = undefined
        this.scrollReader(delta)
        return consumed
      case 'wheel-inspector':
        // Only the full-width reading page owns an inspector scroll region. The
        // inline right Overview is passive: the root consumed the wheel but the
        // pane owns no scrollport, no selection and no anchor.
        this.pressed = undefined
        if (this.focus === 'inspector' && this.inspectorPage !== undefined) this.scrollInspectorPage(delta)
        return consumed
      case 'wheel-view':
        // The grouped View page owns its own body navigation; the wheel moves
        // the same cursor the keyboard uses, within the real row range.
        if (this.focus !== 'view' || this.viewPage === undefined) return consumed
        this.pressed = undefined
        this.moveViewSelection(delta)
        return consumed
    }
  }

  private activateRegion(region: HitRegion): void {
    // The inline path editor owns the WHOLE interaction while it is open:
    // a mouse press on a tree row must not start a second operation (New,
    // Add, More, Folder) behind it. While the editor owns the interaction only
    // its OWN input/suggestion targets and the ONE bar's verify/cancel verbs
    // reach their handlers; the verbs stay inert while the Host verification
    // pends.
    if (this.directoryEntryActive) {
      if (this.directorySubmitting) return
      switch (region.kind) {
        case 'directory-input':
          // Cursor positioning already happened on the press half.
          return
        case 'directory-suggestion': {
          if (region.id === undefined) return
          const chooser = this.directoryChooser
          if (chooser === undefined) return
          // Only the candidate this frame really painted may act; its identity
          // is the official full Host path, never a display name/row index.
          if (!this.paintedDirectorySuggestionPaths.includes(region.id)) return
          this.statusMessage = undefined
          this.directoryStatusError = false
          chooser.acceptPaintedCandidate(region.id)
          this.host.requestRender()
          return
        }
        case 'bar-action':
          // The painted Esc verb is the SAME two-layer ladder the key follows:
          // hide a visible suggestion block first, otherwise leave the editor.
          if (region.action === 'verify') this.handleDirectorySubmit()
          else if (region.action === 'cancel') this.handleDirectoryInput('\x1b')
          return
        default:
          return
      }
    }
    switch (region.kind) {
      case 'rename-input':
        return
      case 'bar-action': {
        // The bar only re-enters the EXISTING keyboard/currentness path; it
        // never calls a Host intent or writes navigation state directly. Every
        // selected-row action re-proves the SAME typed target it painted, so a
        // stale press can never act on a same-looking replacement.
        const selectedAction = region.action === 'open' || region.action === 'peek'
          || region.action === 'inspect' || region.action === 'activate-row'
        if (selectedAction
          && (region.id === undefined || region.id !== this.currentBarTargetId())) return
        switch (region.action) {
          case 'close': return this.handleEscape()
          case 'open': return this.resumeSelected()
          case 'peek': return this.openReader()
          case 'inspect': return this.openInspector()
          case 'results': return this.handleSearchInput('\r') // the keyboard Enter byte, same entry
          case 'search-load-more':
            if (this.focus === 'search-results' && this.lastPaintedSearchMore) this.loadMoreSearch()
            return
          case 'verify': return this.handleDirectorySubmit()
          case 'cancel': return this.handleDirectoryInput('\x1b')
          case 'activate-row': return this.activateSelectedBrowseRow()
          case 'actions':
            if (region.id === this.currentBarTargetId()) {
              const row = this.selectedBrowseRow()
              if (row?.kind === 'folder' && this.focus === 'list') this.openFolderActions()
              else this.openActions()
            }
            return
          case 'unarchive': {
            const selectedSessionId = this.focus === 'search-results'
              ? this.selectedSearchSessionId
              : this.selectedBrowseSessionId()
            if (region.id !== undefined && region.id === selectedSessionId) this.unarchiveSession(region.id)
            return
          }
          case 'view': return this.openView()
          case 'rename-save':
            if (this.focus === 'rename') {
              if (this.renamePage?.kind === 'folder') this.saveFolderRename()
              else this.saveRename()
            }
            return
          case 'rename-cancel':
            if (this.focus === 'rename') this.closeRename(true)
            return
          case 'page-select': {
            if (this.focus === 'actions') {
              const folderPage = this.folderActionsPage
              if (folderPage !== undefined) {
                if (folderPage.busy) return
                const folderItem = folderPage.selected
                if (folderItem !== undefined && this.folderActionItems(folderPage).includes(folderItem)
                  && this.lastPaintedFolderActionItems.includes(folderItem)) this.runFolderActionItem(folderItem)
                return
              }
              const page = this.actionsPage
              if (page === undefined || page.busy) return
              const items = this.actionItems(page)
              const item = items[Math.min(page.index, items.length - 1)]
              if (item !== undefined) this.runActionItem(item)
              return
            }
            if (this.focus === 'view') {
              const page = this.viewPage
              if (page !== undefined) {
                const option = viewOptionAt(page.index)
                if (this.lastPaintedViewOptions.includes(option.id)) this.applyViewOption(option.option)
              }
              return
            }
            if (this.focus === 'confirm') {
              if (this.folderConfirmPage !== undefined) this.runFolderConfirmSelection()
              else this.runConfirmSelection()
            }
            return
          }
          case 'page-back':
            if (this.focus === 'actions') {
              if (this.folderActionsPage !== undefined) this.closeFolderActions()
              else this.closeActions()
            } else if (this.focus === 'view') this.closeView()
            else if (this.focus === 'confirm') {
              if (this.folderConfirmPage !== undefined) this.closeFolderConfirm()
              else this.closeConfirm()
            }
            return
          case 'confirm-cancel':
            if (this.folderConfirmPage !== undefined) this.closeFolderConfirm()
            else this.closeConfirm()
            return
          case 'confirm-select':
            if (this.folderConfirmPage !== undefined) this.runFolderConfirmSelection()
            else this.runConfirmSelection()
            return
          case 'folder-env-make-main':
            if (this.focus === 'folder-env') this.makeEnvironmentMain()
            return
          case 'folder-env-remove':
            if (this.focus === 'folder-env') this.removeEnvironmentFolder()
            return
          case 'folder-env-add':
            if (this.focus === 'folder-env') this.openFolderEnvironmentChooser()
            return
          case 'folder-env-save':
            if (this.focus === 'folder-env') this.saveFolderEnvironment()
            return
          case 'folder-env-back':
            if (this.focus === 'folder-env' && this.folderEnvPage?.busy !== true) this.closeFolderEnvironment(true)
            return
        }
        return
      }
      case 'folder-env-row': {
        const page = this.folderEnvPage
        if (page === undefined || page.busy || this.focus !== 'folder-env' || region.id === undefined) return
        if (!this.lastPaintedFolderEnvRows.includes(region.id)) return
        if (region.id === '__add__') {
          this.openFolderEnvironmentChooser()
          return
        }
        const index = page.draftResources.findIndex(resource => resource.path === region.id)
        if (index < 0) return
        page.selectedIndex = index
        this.host.requestRender()
        return
      }
      case 'page-row': {
        if (region.id === undefined) return
        if (this.focus === 'actions') {
          const folderPage = this.folderActionsPage
          if (folderPage !== undefined) {
            if (folderPage.busy) return
            const folderItem = (region.id.startsWith('folder:')
              ? region.id.slice('folder:'.length)
              : undefined) as FolderActionItem | undefined
            if (folderItem === undefined || !this.folderActionItems(folderPage).includes(folderItem)
              || !this.lastPaintedFolderActionItems.includes(folderItem)) return
            // A row click only selects that verb's identity: the explicit
            // Select/Enter (or a painted menu shortcut) is the ONE commit route.
            folderPage.selected = folderItem
            this.host.requestRender()
            return
          }
          const page = this.actionsPage
          if (page === undefined || page.busy) return
          const item = this.actionItems(page).find(candidate => candidate === region.id) as SessionActionItem | undefined
          if (item === undefined || !this.lastPaintedActionItems.includes(item)) return
          page.index = this.actionItems(page).indexOf(item)
          this.runActionItem(item)
          return
        }
        if (this.focus === 'view') {
          const option = SESSION_BROWSER_VIEW_OPTIONS.find(candidate => candidate.id === region.id)
          const page = this.viewPage
          const index = option === undefined ? -1 : SESSION_BROWSER_VIEW_OPTIONS.indexOf(option)
          if (option === undefined || index < 0 || page === undefined
            || !this.lastPaintedViewOptions.includes(option.id)) return
          page.index = index
          // PiTUI page rows commit on the real painted click; the shared owner
          // applies exactly this one option and the page returns to Browse.
          this.applyViewOption(option.option)
          return
        }
        if (this.focus === 'confirm') {
          const folderConfirm = this.folderConfirmPage
          if (folderConfirm !== undefined) {
            if (folderConfirm.busy) return
            if (region.id === 'folder-cancel') {
              folderConfirm.index = 0
              this.closeFolderConfirm()
              return
            }
            if (region.id === 'folder-confirm' && this.lastPaintedFolderConfirm) {
              folderConfirm.index = 1
              this.runFolderConfirmSelection()
            }
            return
          }
          const page = this.confirmPage
          if (page === undefined || page.busy) return
          if (region.id === 'cancel') {
            page.index = 0
            this.closeConfirm()
            return
          }
          if (region.id === 'stop' && this.lastPaintedConfirmStop) {
            page.index = 1
            this.runConfirmSelection()
          }
        }
        return
      }
      case 'folder-toggle': {
        if (region.id === undefined) return
        this.browseSelectionUserOwned = true
        this.selectedBrowseRowId = `workspace:${region.id}`
        this.toggleWorkspace(region.id)
        return
      }
      case 'tree-row': {
        if (region.id === undefined) return
        this.browseSelectionUserOwned = true
        this.selectedBrowseRowId = region.id
        const row = this.selectedBrowseRow()
        if (row === undefined) return
        // A Session click only selects; Enter is the guarded Resume verb. An
        // explicit New / Add / More click IS its named action, executed only
        // after the selection was committed.
        if (row.kind === 'newSession') this.startNewSession(row.workspaceId)
        else if (row.kind === 'addDirectory') this.openDirectoryChooser()
        else if (row.kind === 'showMore') this.revealMore(row.workspaceId)
        else if (row.kind === 'folder') {
          // The Sessionless Welcome chooses an existing official Workspace; every
          // ordinary Browse Folder title/blank click (and only once) is the same
          // toggle the disclosure and the keyboard Folder verb run.
          if (this.chooserMode() && this.options.currentSessionId === undefined) {
            if (!this.workspaces.byId.has(row.workspaceId)) return
            const workspace = this.workspaces.byId.get(row.workspaceId)!
            this.host.onUseDirectory?.(workspace.workspaceId, workspace.path)
            this.host.onClose()
            return
          }
          this.toggleWorkspace(row.workspaceId)
          return
        }
        break
      }
      case 'result': {
        if (region.id === undefined) return
        this.searchMoreSelected = false
        this.searchLoadMoreAnchorCount = undefined
        this.selectedSearchSessionId = region.id
        this.focus = 'search-results'
        break
      }
      case 'search-more': {
        if (!this.searchMode || !this.lastPaintedSearchMore || this.snapshot.searchLoadingMore === true) return
        this.focus = 'search-results'
        this.searchMoreSelected = true
        this.selectedSearchSessionId = undefined
        this.loadMoreSearch()
        return
      }
      case 'search': {
        this.focus = 'search'
        break
      }
      case 'search-hint': {
        if (this.directoryEntryActive) return
        this.enterSearch('search')
        return
      }
      case 'view-hint': {
        if (this.directoryEntryActive) return
        this.openView()
        return
      }
    }
    this.host.requestRender()
  }

  // ── Rendering ───────────────────────────────────────────────────────────

  render(width: number): string[] {
    // Every frame re-establishes which ids are really visible and WHICH CELLS
    // they own: a resize, a status row or a result update can remove the
    // selected row entirely.
    this.lastPaintedBrowseIds = []
    this.lastPaintedTreeIds = []
    this.lastPaintedResultIds = []
    this.lastPaintedSearchMore = false
    this.lastPaintedActionItems = []
    this.lastPaintedFolderActionItems = []
    this.lastPaintedFolderEnvRows = []
    this.lastPaintedFolderConfirm = false
    this.lastPaintedViewOptions = []
    this.lastPaintedConfirmCancel = false
    this.lastPaintedConfirmStop = false
    this.browseIdentityIds = new Set()
    this.searchIdentityIds = new Set()
    this.lastPaintedInlineInspectorSessionId = undefined
    this.inspectorPagePainted = false
    this.inspectorScrollPainted = false
    this.directoryEditorPainted = false
    this.paintedDirectorySuggestionPaths = []
    this.directoryInputDisplaySafe = true
    const view = this.view(this.paintedGroups.flatMap(group => group.ids))
    this.paintedGroups = view.groups
    this.paintView = view
    const height = Math.max(0, this.host.rows())
    if (height === 0) return this.publishFrame([], [])
    // Refresh the projected tree BEFORE the header/action bar so both state
    // the CURRENT selection's real target.
    this.treeRows(view)
    const header = this.renderHeader(width)
    if (height === 1) return this.publishFrame([header.line], header.regions)
    if (height === 2) {
      // No body row exists: the action bar is built from the EMPTY painted set,
      // so it can never advertise an unpainted activation. It still owns the
      // physical second row, and only the segments really painted there get a
      // hit region.
      const actionBar = this.renderActionBar(width)
      return this.publishFrame(
        [header.line, actionBar.line],
        [...header.regions, ...actionBar.regions.map(region => ({ ...region, line: 1 }))],
      )
    }
    if (height === 3) {
      const body = this.renderBody(width, 1)
      // The footer is built AFTER the body: it only advertises actions the
      // frame really painted/admits.
      const actionBar = this.renderActionBar(width)
      const bodyLine = body.lines[0] ?? this.renderStatusLines(width)[0] ?? ''
      const regions = body.regions
        .filter(region => region.line === 0)
        .map(region => ({ ...region, line: 1 }))
      // Header 0, body 1, the ONE physical Action Bar 2.
      regions.push(...actionBar.regions.map(region => ({ ...region, line: 2 })))
      this.paintView = undefined
      return this.publishFrame([header.line, bodyLine, actionBar.line], regions)
    }
    if (this.focus === 'reader' && height < 6) {
      // A 4/5-row Reader keeps one real body row and the physical Back row. The
      // context line is the first thing to yield so the body is never hidden.
      const lines: string[] = [header.line]
      if (height >= 5) lines.push(this.renderReaderContext(width))
      lines.push(color.border('─'.repeat(Math.max(1, width))))
      const bodyTop = lines.length
      const bodyBudget = Math.max(0, height - lines.length - 1)
      const body = this.renderBody(width, bodyBudget)
      const actionBar = this.renderActionBar(width)
      for (let index = 0; index < bodyBudget; index += 1) lines.push(fit(body.lines[index] ?? '', width))
      const regions = body.regions
        .filter(region => region.line < bodyBudget)
        .map(region => ({ ...region, line: region.line + bodyTop }))
      const barLine = lines.length
      lines.push(actionBar.line)
      regions.push(...actionBar.regions.map(region => ({ ...region, line: barLine })))
      this.paintView = undefined
      return this.publishFrame(lines.slice(0, height), regions)
    }
    const lines: string[] = [header.line]
    const regions: HitRegion[] = [...header.regions]
    // The global search keeps its context line; a plain Browse frame has ONE
    // header and never repeats the Current Session or an All-workspaces scope.
    if (this.focus === 'reader') lines.push(this.renderReaderContext(width))
    else if (this.searchMode && this.focus !== 'actions' && this.focus !== 'view' && this.focus !== 'confirm'
      && this.focus !== 'folder-env') {
      lines.push(this.renderSearchContext(width))
    }
    lines.push(color.border('─'.repeat(Math.max(1, width))))
    // A 4/5-row terminal keeps ONE header line and ONE body row so the Esc row
    // never disappears; from 6 rows both rules fit.
    const bottomLines = height >= 6 ? 2 : 1
    const bodyBudget = Math.max(0, height - lines.length - bottomLines)
    const bodyTop = lines.length
    const body = this.renderBody(width, bodyBudget)
    const actionBar = this.renderActionBar(width)
    for (let index = 0; index < bodyBudget; index += 1) {
      lines.push(fit(body.lines[index] ?? '', width))
    }
    for (const region of body.regions) {
      if (region.line >= bodyBudget) continue
      regions.push({ ...region, line: region.line + bodyTop })
    }
    if (height >= 6) lines.push(color.border('─'.repeat(Math.max(1, width))))
    // The ONE physical last row owns the bar's real painted spans.
    const barLine = lines.length
    lines.push(actionBar.line)
    regions.push(...actionBar.regions.map(region => ({ ...region, line: barLine })))
    this.paintView = undefined
    return this.publishFrame(lines.slice(0, height), regions)
  }

  private renderHeader(width: number): { readonly line: string; readonly regions: readonly HitRegion[] } {
    if ((this.focus === 'folder-env'
      || (this.directoryEntryActive && this.directoryChooserTarget === 'folder-env'))
      && this.folderEnvPage !== undefined) {
      const identity = ` · ${sanitizedPhysicalLine(this.folderEnvPage.title)}`
      return { line: fit(`${color.textStrong('Edit folders')}${color.textMuted(identity)}`, width), regions: [] }
    }
    if (this.focus === 'actions' && this.folderActionsPage !== undefined) {
      const identity = ` · ${sanitizedPhysicalLine(this.folderActionsPage.title)}`
      return { line: fit(`${color.textStrong('Workspace Actions')}${color.textMuted(identity)}`, width), regions: [] }
    }
    if (this.focus === 'confirm' && this.folderConfirmPage !== undefined) {
      const title = sanitizedPhysicalLine(this.folderConfirmPage.title)
      if (this.folderConfirmPage.kind === 'archive-all') {
        return { line: fit(color.textStrong(`Archive all sessions in "${title}"?`), width), regions: [] }
      }
      const identity = ` · ${title}`
      return { line: fit(`${color.textStrong('Remove workspace?')}${color.textMuted(identity)}`, width), regions: [] }
    }
    const folderRename = this.folderRenamePage()
    if (this.focus === 'rename' && folderRename !== undefined) {
      const identity = ` · ${sanitizedPhysicalLine(folderRename.title)}`
      return { line: fit(`${color.textStrong('Rename workspace')}${color.textMuted(identity)}`, width), regions: [] }
    }
    if (this.focus === 'actions' || this.focus === 'confirm') {
      const page = this.focus === 'actions' ? this.actionsPage : this.confirmPage
      // An empty body already withholds the page's own commit rows; the header
      // may still name the page identity, never a Session it did not paint.
      const identity = page === undefined ? '' : ` · ${sanitizedPhysicalLine(shortSessionId(page.sessionId))}`
      const title = this.focus === 'actions' ? 'Session Actions' : 'Stop and archive?'
      return { line: fit(`${color.textStrong(title)}${color.textMuted(identity)}`, width), regions: [] }
    }
    if (this.focus === 'view') {
      return { line: fit(color.textStrong('View Options'), width), regions: [] }
    }
    if (this.focus === 'rename') {
      const page = this.sessionRenamePage()
      const identity = page === undefined ? '' : ` · ${sanitizedPhysicalLine(shortSessionId(page.sessionId))}`
      return { line: fit(`${color.textStrong('Rename session')}${color.textMuted(identity)}`, width), regions: [] }
    }
    if (this.focus === 'inspector') {
      // The full-width read-only Inspector names the SAME target it reads and
      // never advertises a second / Search entry behind that page.
      const shortId = this.inspectorPage === undefined
        ? ''
        : ` · ${sanitizedPhysicalLine(shortSessionId(this.inspectorPage.sessionId))}`
      return { line: fit(`${color.textStrong('Session Inspector')}${color.textMuted(shortId)}`, width), regions: [] }
    }
    const title = this.chooserMode() ? 'Choose workspace' : 'Sessions'
    const filter = this.snapshot.archiveFilter
    const filterLabel = filter === 'only' ? 'Archived only' : filter === 'show' ? 'Archived shown' : undefined
    // A non-default Group/Sort is named in the SAME Browse context row. Search
    // does not imply a Browse order, so it keeps the historical count/filter.
    const groupMode = this.effectiveGroupMode()
    const sortMode = this.effectiveSortMode()
    // An explicit Flat is a real user choice at every proof state; a Tree claim
    // needs the official membership the tree nests. An unavailable baseline
    // paints the honest flat fallback and never claims the saved Tree view.
    const groupLabel = this.searchMode || groupMode === 'workspace'
      ? undefined
      : groupMode === 'flat' ? 'Flat' : this.workspaces.proven ? 'Tree' : undefined
    const sortLabel = this.searchMode || sortMode === 'activity' ? undefined : 'Updated'
    const modeParts = [groupLabel, sortLabel, filterLabel].filter((part): part is string => part !== undefined)
    const baseCount = ` · ${this.visibleSessionCount()}`
    const baseLeft = `${color.textStrong(title)}${color.textMuted(baseCount)}`
    const leftWithAllModes = `${baseLeft}${color.textMuted(modeParts.map(part => ` · ${part}`).join(''))}`
    if (this.directoryEntryActive || this.focus === 'reader') {
      // The inline path editor and the Reader each own the keyboard: no visible
      // or clickable / Search target may enter another presentation behind them.
      return { line: fit(leftWithAllModes, width), regions: [] }
    }
    // The header owns the View entry point and Search; both are real painted
    // targets only while this frame's root list owns the input.
    // The Sessionless chooser refuses the View page, so it must not paint its
    // hint either: a painted entry that the same frame's route rejects is an
    // inert affordance. The TSP chooser suppresses the same entry.
    const showView = this.host.onSetViewOption !== undefined && !this.chooserMode()
      && (this.focus === 'list' || this.focus === 'search-results')
    const viewText = `View [${SESSION_WORKSPACE_CHORDS.view.label}]`
    const trailingText = showView ? `${viewText} · / Search` : '/ Search'
    const trailing = color.textMuted(trailingText)
    // The header is ONE row: keep the complete count/status whole and drop a
    // whole non-default mode part (Group, then Sort, then Archive) instead of
    // slicing a word when the right-hand entry leaves too few cells.
    let modeLabel = ''
    for (const part of modeParts) {
      const candidate = `${modeLabel} · ${part}`
      if (visibleWidth(baseLeft) + visibleWidth(color.textMuted(candidate)) + 1 + visibleWidth(trailing) <= width) {
        modeLabel = candidate
      }
    }
    const left = `${baseLeft}${color.textMuted(modeLabel)}`
    const line = withTrailing(left, trailing, width)
    const regions: HitRegion[] = []
    if (width > visibleWidth(trailing)) {
      const start = width - visibleWidth(trailing)
      if (showView) {
        regions.push({ kind: 'view-hint', xStart: start, xEnd: start + visibleWidth(viewText) - 1, line: 0 })
      }
      const searchStart = width - visibleWidth('/ Search')
      regions.push({ kind: 'search-hint', xStart: searchStart, xEnd: width - 1, line: 0 })
    }
    return { line, regions }
  }

  /** The fixed Search context row. Its right-hand status is the ONE place the
   *  routine search health is stated, so a loading/unavailable/ready update
   *  never inserts or removes a body row. `Metadata only` observes the CURRENT
   *  UI capability (it is not proof that the user disabled an index, and a
   *  normal Host disconnect can reach it); only a real provider failure is
   *  `Search failed` and it still keeps its own diagnostic status line. */
  private renderSearchContext(width: number): string {
    const snapshot = this.snapshot
    let trailing: string
    if (snapshot.searchState === 'error') {
      trailing = color.error('Search failed')
    } else if (snapshot.searchState === 'unavailable') {
      trailing = color.textMuted('Metadata only')
    } else if (snapshot.searchState === 'loading') {
      trailing = color.textMuted('Searching content…')
    } else if (snapshot.searchLoadingMore === true) {
      trailing = color.textMuted('Loading more…')
    } else if (snapshot.searchState === 'ready' && snapshot.searchError !== undefined) {
      trailing = color.error('Load more failed')
    } else if (snapshot.searchState === 'ready' && snapshot.hasMore) {
      trailing = snapshot.searchComplete === false
        ? color.textMuted(
            snapshot.searchProgressState === 'indexing'
              ? 'Indexing… · Refine for more'
              : 'Index incomplete · Refine for more',
          )
        : color.textMuted('Refine for more')
    } else if (snapshot.searchState === 'ready' && snapshot.searchComplete === false) {
      trailing = color.textMuted(snapshot.searchProgressState === 'indexing' ? 'Indexing…' : 'Index incomplete')
    } else {
      trailing = color.textMuted('Esc back')
    }
    const left = color.textDim('Search all workspaces')
    // The status is a complete phrase, never a half word: when both regions
    // cannot fit, keep the left identity and drop the right status entirely.
    if (visibleWidth(left) + 1 + visibleWidth(trailing) > width) {
      return truncateToWidth(left, width, '…', false)
    }
    return withTrailing(left, trailing, width)
  }

  /** The Reader's fixed second line: identity, provenance and read-only scope.
   *  A narrow frame drops WHOLE trailing facts before it slices a word. */
  private renderReaderContext(width: number): string {
    const reader = this.reader
    const identity = sanitizedPhysicalLine(
      reader === undefined ? 'Transcript' : `Transcript · ${shortSessionId(reader.sessionId)}`,
    )
    const full = `${identity} · Committed · Read-only`
    const withReadOnly = `${identity} · Read-only`
    const text = visibleWidth(full) <= width
      ? full
      : visibleWidth(withReadOnly) <= width
        ? withReadOnly
        : visibleWidth(identity) <= width
          ? identity
          : full
    return fit(color.textDim(truncateToWidth(text, width, '…', false)), width)
  }

  /** Compose one body frame: single column, or the wide two-column layout. */
  private renderBody(width: number, budget: number): PaneRender {
    if (budget <= 0) return { lines: [], regions: [] }
    // The Reader and the full-width Inspector page own the WHOLE real body
    // width in every layout: no Browse column, right pane or local action row.
    if (this.focus === 'reader') return this.renderReaderPane(width, budget)
    if (this.focus === 'inspector') return this.renderInspectorPage(width, budget)
    // SB-3: the Actions/View/confirmation pages are the same lease's body, not
    // a second screen or overlay seat.
    if (this.focus === 'actions') return this.renderActionsPage(width, budget)
    if (this.focus === 'view') return this.renderViewPage(width, budget)
    if (this.focus === 'confirm') return this.renderConfirmPage(width, budget)
    if (this.focus === 'rename') return this.renderRenamePage(width, budget)
    if (this.focus === 'folder-env') {
      return this.folderEnvPage === undefined
        ? { lines: [], regions: [] }
        : this.renderFolderEnvironmentPage(this.folderEnvPage, width, budget)
    }
    if (this.directoryEntryActive && this.directoryChooserTarget === 'folder-env'
      && this.folderEnvPage !== undefined) {
      return this.renderFolderEnvironmentChooser(width, budget)
    }
    // The inline Host directory editor owns the keyboard and its status/error
    // lines: it keeps the FULL body width instead of being squeezed into the
    // list column. It is a transient editor, not the two-column Browse reading.
    if (this.directoryEntryActive) return this.renderSingleColumn(width, budget)
    if (this.host.rows() < WIDE_MIN_ROWS || width < WIDE_MIN_COLUMNS) {
      return this.renderSingleColumn(width, budget)
    }
    const leftWidth = Math.min(
      Math.max(WIDE_LEFT_MIN_CELLS, Math.floor(width * 0.65)),
      width - 2 - WIDE_RIGHT_MIN_CELLS,
    )
    const rightWidth = width - leftWidth - 2
    if (rightWidth < WIDE_RIGHT_MIN_CELLS) return this.renderSingleColumn(width, budget)
    // The wide layout's FRAME-LEVEL facts (the search editor and the
    // status/error lines) span the whole frame: a long Host refusal must never
    // be truncated to the list column and hand the user half an error.
    const head: string[] = []
    const headRegions: HitRegion[] = []
    if (this.searchMode) {
      this.searchInput.focused = this.focus === 'search'
      head.push(fit(this.searchInput.render(width)[0] ?? '', width))
      headRegions.push({ kind: 'search', xStart: 0, xEnd: Math.max(0, width - 1), line: 0 })
    }
    head.push(...this.renderStatusLines(width))
    const paneBudget = budget - head.length
    // Two columns need the FIXED Inspector identity region plus at least one
    // real fact row. This threshold is state-independent: a loading/error
    // update can never change the list/right split.
    if (paneBudget < INSPECTOR_SPLIT_MIN_BUDGET) return this.renderSingleColumn(width, budget)
    const left = this.searchMode
      ? this.renderSearchPane(leftWidth, paneBudget, false)
      : this.renderListPane(leftWidth, paneBudget, false)
    const right = this.renderPreviewPane(rightWidth, paneBudget, width)
    const lines: string[] = [...head]
    const regions: HitRegion[] = [...headRegions, ...left.regions].map(region => ({
      ...region,
      line: region.line + head.length,
    }))
    for (const region of right.regions) {
      regions.push({
        ...region,
        xStart: region.xStart + leftWidth + 2,
        xEnd: region.xEnd + leftWidth + 2,
        line: region.line + head.length,
      })
    }
    for (let index = 0; index < paneBudget; index += 1) {
      const leftLine = left.lines[index] ?? ''
      const rightLine = right.lines[index] ?? ''
      lines.push(`${fit(leftLine, leftWidth)}  ${fit(rightLine, rightWidth)}`)
    }
    return { lines: lines.slice(0, budget), regions }
  }

  private renderSingleColumn(width: number, budget: number): PaneRender {
    if (this.focus === 'reader') return this.renderReaderPane(width, budget)
    return this.searchMode
      ? this.renderSearchPane(width, budget, true)
      : this.renderListPane(width, budget, true)
  }

  /** The ordinary-history watermark a group paints NOW: this open's manual or
   *  automatically raised value, otherwise the shared default (Current/Next
   *  eight, every other Workspace zero). */
  private effectiveHistoryLimit(view: SessionWorkspaceView, workspaceId: string): number {
    return this.workspaceHistoryLimit.get(workspaceId)
      ?? (workspaceId === view.currentWorkspaceId || workspaceId === view.nextCreateWorkspaceId ? 8 : 0)
  }

  /**
   * Spend the REAL free rows of this ORDINARY Browse frame on ordinary history
   * of the groups that are already expanded. The Sessionless `Choose workspace`
   * chooser never calls this: it selects an existing Workspace, so its spare
   * height must not fill with unrelated Session rows. ONE step raises ONE group
   * by one row and is charged the rows it really adds: a Session the shared
   * projection already forces visible (the selected/current one) costs nothing,
   * and finishing a group also drops its `Show more` row. Rounds fill
   * Current/Next first and then rotate the other expanded Folders in official
   * order, so one large Workspace cannot take the whole spare of its siblings.
   * Nothing here expands a collapsed Folder, lowers a watermark, persists state
   * or issues IO: the grown tree is re-projected against the real budget and
   * only then written into the ONE `workspaceHistoryLimit` map (monotone, per
   * open). A cursor the grown tree no longer paints re-anchors through the
   * existing fallback in the same frame, so no invisible target ever survives a
   * growth.
   */
  private growWorkspaceHistory(view: SessionWorkspaceView, listCapacity: number): void {
    if (listCapacity < 1) return
    const base = this.treeRows(view)
    if (base.length >= listCapacity) return
    const selected = base.find(row => row.id === this.selectedBrowseRowId)
    const selectedSessionId = selected?.kind === 'session' ? selected.sessionId : undefined
    const expanded = new Set<string>()
    for (const row of base) {
      if (row.kind === 'folder' && row.expanded) expanded.add(row.workspaceId)
    }
    const recentIds = new Map<string, readonly string[]>()
    for (const group of view.groups) {
      if (!expanded.has(group.workspaceId)) continue
      // A Folder auto-expanded ONLY to reveal a descendant is not a place to
      // spend unrelated ordinary history: its own quota stays zero. A Folder
      // the user really expanded (or More'd) and one opened by its OWN
      // Current/Next/active/pin proof remain eligible, exactly like the
      // single-Folder view.
      const userExpanded = this.workspaceHistoryLimit.has(group.workspaceId)
        || this.workspaceExpanded.get(group.workspaceId) === true
      if (!userExpanded && !workspaceOwnDefaultExpanded(view, group.workspaceId)) continue
      // Only an already drained watermark skips the roster filter; the real
      // ordinary recent count is the ONE growth ceiling, never a fixed
      // automatic cap. A known pin is always visible and never charges the
      // history quota, so it is excluded from the grown sequence.
      const ids = group.ids.filter((id) => {
        const fact = view.rowsById.get(id)
        return fact !== undefined && isOrdinaryRecentRow(fact)
      })
      if (this.effectiveHistoryLimit(view, group.workspaceId) < ids.length) {
        recentIds.set(group.workspaceId, ids)
      }
    }
    // Current then Next (deduped); every other expanded Folder keeps the
    // official group order.
    const priority: string[] = []
    for (const workspaceId of [view.currentWorkspaceId, view.nextCreateWorkspaceId]) {
      if (workspaceId !== undefined && expanded.has(workspaceId) && !priority.includes(workspaceId)) priority.push(workspaceId)
    }
    const others = view.groups
      .map(group => group.workspaceId)
      .filter(workspaceId => !priority.includes(workspaceId))
    // Frame-local scratch: the ONE watermark map is written only after the real
    // projection proved that the whole tree still fits this frame.
    const trial = new Map<string, number>()
    let free = listCapacity - base.length
    const step = (workspaceId: string): boolean => {
      const ids = recentIds.get(workspaceId)
      if (ids === undefined) return false
      const limit = trial.get(workspaceId) ?? this.effectiveHistoryLimit(view, workspaceId)
      if (limit >= ids.length) return false
      const forced = ids[limit] === this.options.currentSessionId || ids[limit] === selectedSessionId
      const removesMore = limit + 1 === ids.length
      const delta = (forced ? 0 : 1) - (removesMore ? 1 : 0)
      if (delta > free) return false
      trial.set(workspaceId, limit + 1)
      free -= delta
      return true
    }
    for (;;) {
      let grew = false
      for (const workspaceId of priority) if (step(workspaceId)) grew = true
      if (grew) continue
      for (const workspaceId of others) if (step(workspaceId)) grew = true
      if (!grew) break
    }
    if (trial.size === 0) return
    const limits = new Map(this.workspaceHistoryLimit)
    for (const [workspaceId, limit] of trial) limits.set(workspaceId, limit)
    const finalRows = projectPiTuiWorkspaceTree(
      visibleWorkspaceBrowserRows(view, { expanded: this.workspaceExpanded, historyLimit: limits }, selectedSessionId, this.options.currentSessionId),
      this.officialWorkspaceIds(),
      {
        mode: this.options.initialDirectoryChooser === true ? 'choose-directory' : 'browse',
        canAddDirectory: this.host.onAddDirectory !== undefined,
        canNewSession: this.host.onNewSession !== undefined,
        currentQuietBlankWorkspaceId: view.currentQuietBlankWorkspaceId,
      },
    )
    if (finalRows.length > listCapacity) return
    for (const [workspaceId, limit] of trial) {
      this.workspaceHistoryLimit.set(workspaceId, Math.max(this.workspaceHistoryLimit.get(workspaceId) ?? 0, limit))
    }
    // A growth can exhaust the very `Show more` row the cursor sits on. Re-anchor
    // in THIS frame through the existing fallback (its parent Folder, then the
    // nearest survivor) instead of leaving a selection no painted row can own.
    if (!finalRows.some(row => row.id === this.selectedBrowseRowId)) this.ensureSelection()
  }

  /** The wheel-only rows of ONE pane viewport. They are appended to the SAME
   *  hit map AFTER every click target, so the click priority of a painted row,
   *  result, bar or editor target is unchanged. */
  private wheelZoneRegions(kind: WheelZoneKind, from: number, to: number, width: number): HitRegion[] {
    const regions: HitRegion[] = []
    const xEnd = Math.max(0, width - 1)
    for (let line = from; line < to; line += 1) {
      regions.push({ kind, xStart: 0, xEnd, line })
    }
    return regions
  }

  private renderListPane(width: number, budget: number, chrome: boolean): PaneRender {
    const view = this.frameView()
    // The ONE automatic watermark growth happens HERE, on the ORDINARY Browse
    // list, before this frame's rows are decided: the Sessionless Choose
    // workspace chooser, Search, Reader and the Host editor never move it, and the
    // wide layout already charged its global status lines against the pane
    // budget (so only the single column pays `chrome`).
    if (!this.searchMode && !this.chooserMode() && this.focus === 'list' && !this.directoryEntryActive && !this.disposed
      && this.workspaces.proven && view.groupMode !== 'flat') {
      const listCapacity = Math.max(0, budget - (chrome ? this.renderStatusLines(width).length : 0))
      this.growWorkspaceHistory(view, listCapacity)
    }
    const rows = this.treeRows(view)
    const lines: string[] = []
    const regions: HitRegion[] = []
    // While the inline path editor is open it owns the frame's error/status
    // facts: the generic list statuses must not squeeze the Add row and the
    // input off a short frame.
    if (chrome && !this.directoryEntryActive) lines.push(...this.renderStatusLines(width))
    if (lines.length >= budget) return { lines: lines.slice(0, budget), regions }
    // The real list viewport starts after the painted status rows: only these
    // body rows (painted items and their trailing blank) accept the wheel.
    const listTop = lines.length
    const editorActive = this.directoryEntryActive
    const addIndex = rows.findIndex(row => row.kind === 'addDirectory')
    if (editorActive) {
      const remaining = budget - lines.length
      // A tiny frame prefers the ACTUAL editable path line over the decorative
      // root Add row: the user must never press Enter on an unseen path.
      if (remaining === 1) {
        this.paintDirectoryInputLine(width, lines, regions)
        this.lastPaintedListRows = 1
        return { lines: lines.slice(0, budget), regions }
      }
      // Without a root Add row (non-production composition) still paint the
      // editor directly instead of leaving it invisible but submit-capable.
      if (addIndex < 0 && remaining > 0) {
        this.paintDirectoryEditor(width, budget, lines, regions)
        this.lastPaintedListRows = 1
        return { lines: lines.slice(0, budget), regions }
      }
    }
    let offset: number
    if (editorActive && addIndex >= 0) {
      // The inline path editor stays directly under the root Add row.
      offset = addIndex
    } else {
      const capacity = Math.max(1, budget - lines.length)
      const anchorIndex = this.treeScrollAnchorId === undefined ? -1 : rows.findIndex(row => row.id === this.treeScrollAnchorId)
      const base = anchorIndex >= 0 ? anchorIndex : this.treeScrollOffset
      const selectedIndex = rows.findIndex(row => row.id === this.selectedBrowseRowId)
      offset = rebaseOffset(base, selectedIndex, rows.length, capacity)
    }
    offset = Math.min(Math.max(0, offset), Math.max(0, rows.length - 1))
    const visibleRows = rows.slice(offset, offset + Math.max(1, budget - lines.length))
    this.browseIdentityIds = this.collidingIdentityIds(visibleRows.flatMap((entry) => {
      if (entry.kind !== 'session') return []
      const row = this.snapshot.rows.find(candidate => candidate.id === entry.sessionId)
      const fact = view.rowsById.get(entry.sessionId)
      if (row === undefined || fact === undefined) return []
      const grouped = this.rowGroupedUnderOfficialWorkspace(entry.workspaceId)
      const prefix = this.browseRowLayout(row, fact, grouped, width, false, false, entry.depth).titlePrefix
      return [{ id: entry.sessionId, prefix, title: row.title === undefined ? '' : sanitizedPhysicalLine(row.title) }]
    }))
    let painted = 0
    for (const entry of visibleRows) {
      if (lines.length >= budget) break
      if (!this.paintTreeRow(entry, width, lines, regions)) continue
      painted += 1
      if (entry.kind === 'addDirectory' && editorActive) {
        this.paintDirectoryEditor(width, budget, lines, regions)
      }
    }
    this.treeScrollOffset = offset
    this.treeScrollAnchorId = visibleRows[0]?.id ?? this.treeScrollAnchorId
    this.lastPaintedListRows = Math.max(1, painted)
    // The inline Host-directory editor owns the body while it is open: its
    // rows are never a wheel sink. Otherwise the WHOLE painted list viewport
    // (painted item rows and its trailing blank) is the wheel target.
    if (!editorActive && rows.length > 0) {
      regions.push(...this.wheelZoneRegions('wheel-browse', listTop, budget, width))
    }
    return { lines: lines.slice(0, budget), regions }
  }

  /** Paint ONE visible tree row and its REAL cell regions. */
  private paintTreeRow(
    entry: PiTuiWorkspaceTreeRow,
    width: number,
    lines: string[],
    regions: HitRegion[],
  ): boolean {
    const line = lines.length
    const selected = this.selectedBrowseRowId === entry.id
    const marker = selected ? color.primary('> ') : '  '
    if (entry.kind === 'addDirectory') {
      lines.push(fit(`${marker}${selected ? color.textStrong('Add directory') : color.text('Add directory')}`, width))
      regions.push({ kind: 'tree-row', id: entry.id, xStart: 0, xEnd: Math.max(0, width - 1), line })
      this.lastPaintedTreeIds.push(entry.id)
      return true
    }
    if (entry.kind === 'folder') {
      const disclosure = entry.expanded ? color.textDim('▾ ') : color.textDim('▸ ')
      const treeIndent = '  '.repeat(Math.max(0, entry.depth))
      const indentCells = visibleWidth(treeIndent)
      const label = sanitizedPhysicalLine(`${entry.title} · ${entry.total}`)
      const suffix = entry.current ? ' · Current' : entry.next ? ' · Next' : ''
      // Trustworthy Needs/Working counts are an independent right-hand fact
      // group, so a long title can never hide a non-zero count. Zero counts are
      // not facts worth displacing the Folder identity: a healthy 0/0 Folder
      // omits the whole group, and a mixed positive/zero row drops the zero
      // segment before the otherwise-fitting label is truncated.
      const countParts: ReadonlyArray<{ readonly text: string; readonly paint: (text: string) => string; readonly nonzero: boolean }> = [
        { text: `${entry.needs} Needs`, paint: entry.needs > 0 ? color.warning : color.textMuted, nonzero: entry.needs > 0 },
        { text: `${entry.working} Working`, paint: entry.working > 0 ? color.primary : color.textMuted, nonzero: entry.working > 0 },
        { text: `${entry.unread} Unread`, paint: color.textMuted, nonzero: entry.unread > 0 },
      ]
      const paintCounts = (parts: readonly typeof countParts[number][]): string =>
        parts.map(part => part.paint(part.text)).join(color.textMuted(' · '))
      const bothCounts = paintCounts(countParts)
      const nonzeroCounts = paintCounts(countParts.filter(part => part.nonzero))
      const available = Math.max(1, width - 4 - indentCells)
      const identity = `${label}${suffix}`
      // Show the zero-bearing pair only when the complete identity still fits;
      // otherwise a non-zero-only group wins before the label loses its tail.
      const counts = nonzeroCounts === ''
        ? ''
        : visibleWidth(bothCounts) + 2 + visibleWidth(identity) <= available
          ? bothCounts
          : nonzeroCounts
      const identityBudget = Math.max(0, available - (counts === '' ? 0 : visibleWidth(counts) + 2))
      // Current/Next is a Folder identity fact: reserve it whole before the
      // mutable title/total tail yields on a narrow row.
      const suffixWidth = visibleWidth(suffix)
      const suffixText = suffixWidth <= identityBudget ? color.textMuted(suffix) : ''
      const labelBudget = Math.max(0, identityBudget - visibleWidth(suffixText))
      const paintedLabel = truncateToWidth(label, labelBudget, '…', false)
      const paintedIdentity = `${selected ? color.textStrong(paintedLabel) : color.text(paintedLabel)}${suffixText}`
      lines.push(fit(
        `${marker}${treeIndent}${disclosure}${padColumn(paintedIdentity, identityBudget)}${counts === '' ? '' : `  ${counts}`}`,
        width,
      ))
      // The disclosure owns its two cells; a click on the label only selects.
      const toggleStart = 2 + indentCells
      if (width > toggleStart) regions.push({ kind: 'folder-toggle', id: entry.workspaceId, xStart: toggleStart, xEnd: Math.min(width - 1, toggleStart + 1), line })
      regions.push({ kind: 'tree-row', id: entry.id, xStart: 0, xEnd: Math.max(0, width - 1), line })
      this.lastPaintedTreeIds.push(entry.id)
      return true
    }
    if (entry.kind === 'newSession') {
      // A proved hidden quiet current blank moves its marker onto this EXISTING
      // action: `+ New session [current]`. The chip is atomic and the action's
      // real identity/press route is unchanged.
      const prefix = `${marker}${'  '.repeat(Math.max(0, entry.depth))}${color.textMuted('+ ')}`
      const chip = entry.current ? color.textMuted(` ${CURRENT_CHIP_TEXT}`) : ''
      const labelCells = Math.max(0, width - visibleWidth(prefix) - visibleWidth(chip))
      const label = selected ? color.textStrong('New session') : color.text('New session')
      lines.push(fit(`${prefix}${truncateToWidth(label, labelCells, '…', false)}${chip}`, width))
      regions.push({ kind: 'tree-row', id: entry.id, xStart: 0, xEnd: Math.max(0, width - 1), line })
      this.lastPaintedTreeIds.push(entry.id)
      return true
    }
    if (entry.kind === 'showMore') {
      const label = `Show more sessions · ${entry.remaining} remaining`
      lines.push(fit(`${marker}${'  '.repeat(Math.max(0, entry.depth + 1))}${selected ? color.textStrong(label) : color.textMuted(label)}`, width))
      regions.push({ kind: 'tree-row', id: entry.id, xStart: 0, xEnd: Math.max(0, width - 1), line })
      this.lastPaintedTreeIds.push(entry.id)
      return true
    }
    const row = this.snapshot.rows.find(candidate => candidate.id === entry.sessionId)
    const fact = this.frameView().rowsById.get(entry.sessionId)
    if (row === undefined || fact === undefined) return false
    const grouped = this.rowGroupedUnderOfficialWorkspace(entry.workspaceId)
    lines.push(this.browseRowLine(row, fact, grouped, selected, width, entry.depth))
    regions.push({ kind: 'tree-row', id: entry.id, xStart: 0, xEnd: Math.max(0, width - 1), line })
    this.lastPaintedBrowseIds.push(entry.sessionId)
    this.lastPaintedTreeIds.push(entry.id)
    return true
  }

  /** Paint the editable Host path line exactly once for this frame. */
  private paintDirectoryInputLine(width: number, lines: string[], regions: HitRegion[]): void {
    const chooser = this.directoryChooser
    if (chooser === undefined) return
    chooser.input.focused = !this.directorySubmitting
    const row = lines.length
    const projected = projectInputLine(chooser.input.render(width)[0] ?? '', width, chooser.input.getValue())
    this.directoryInputDisplaySafe = projected.safe
    lines.push(projected.line)
    this.directoryEditorPainted = true
    this.lastDirectoryInputWidth = width
    regions.push({ kind: 'directory-input', xStart: 0, xEnd: Math.max(0, width - 1), line: row })
  }

  /**
   * The inline Host editor block: the real Input, the Host home/prefix
   * suggestion state, up to eight bounded candidate rows and the verbs this
   * frame can really execute. Every row is admission-checked against what was
   * physically painted; a dropped row is never a Tab/mouse target.
   */
  private paintDirectoryEditor(width: number, budget: number, lines: string[], regions: HitRegion[]): void {
    const chooser = this.directoryChooser
    if (chooser === undefined || lines.length >= budget) return
    this.paintDirectoryInputLine(width, lines, regions)
    if (lines.length >= budget) return
    if (this.directorySubmitting) {
      lines.push(color.textMuted(fit('Verifying directory…', width)))
      return
    }
    const snapshot = chooser.snapshot()
    const notices = this.directoryStatusExtras()
    let remaining = budget - lines.length
    if (remaining <= 0) return
    if (snapshot.status !== 'ready' || snapshot.hidden) {
      const message = snapshot.message
        ?? (snapshot.status === 'loading' ? 'Reading Host directories…' : undefined)
      if (message !== undefined) {
        const paint = snapshot.status === 'failed' || snapshot.status === 'unavailable' || snapshot.status === 'error'
          ? color.error
          : color.textMuted
        lines.push(paint(fit(sanitizedPhysicalLine(message), width)))
        remaining -= 1
      }
      this.paintDirectoryStatus(width, lines, notices, remaining)
      return
    }
    const truncatedLine = 'Directory listing truncated; type a more specific path'
    if (snapshot.totalMatches === 0) {
      const empty = snapshot.listingEntryCount === 0
        ? 'No child directories'
        : 'No matching child directories'
      lines.push(color.textMuted(fit(empty, width)))
      remaining -= 1
      if (snapshot.truncated && remaining > 0) {
        lines.push(color.warning(fit(truncatedLine, width)))
        remaining -= 1
      }
      this.paintDirectoryStatus(width, lines, notices, remaining)
      return
    }
    const hasExtras = notices.length > 0 || snapshot.truncated
    const reserveHint = remaining >= 3 && !hasExtras ? 1 : 0
    const candidateBudget = Math.max(1, remaining - reserveHint)
    const showHeader = candidateBudget >= (snapshot.truncated ? 3 : 2)
    const headerCost = showHeader ? 1 : 0
    const reserveTruncated = snapshot.truncated && candidateBudget - headerCost >= 2 ? 1 : 0
    const candidateRows = Math.max(1, Math.min(
      HOST_DIRECTORY_SUGGESTION_LIMIT,
      snapshot.totalMatches,
      candidateBudget - headerCost - reserveTruncated,
    ))
    if (showHeader) {
      lines.push(color.textMuted(fit('Suggestions (Host)', width)))
      remaining -= 1
    }
    const candidates = chooser.visibleSuggestions(candidateRows)
    const view = chooser.snapshot()
    for (let index = 0; index < candidates.length && lines.length < budget; index += 1) {
      const candidate = candidates[index]!
      const selected = index === view.selectedIndex
      const marker = selected ? color.primary('> ') : '  '
      const text = `${sanitizedPhysicalLine(candidate.name)}${view.separator!}`
      const painted = selected
        ? color.textStrong(text)
        : candidate.hidden ? color.textDim(text) : color.text(text)
      const row = lines.length
      lines.push(fit(`  ${marker}${painted}`, width))
      this.paintedDirectorySuggestionPaths.push(candidate.path)
      regions.push({ kind: 'directory-suggestion', id: candidate.path, xStart: 0, xEnd: Math.max(0, width - 1), line: row })
    }
    remaining = budget - lines.length
    if (snapshot.truncated && remaining > 0) {
      lines.push(color.warning(fit(truncatedLine, width)))
      remaining -= 1
    }
    this.paintDirectoryStatus(width, lines, notices, remaining)
  }

  /** The real status/notice rows beside the editor. The VERBS live on the ONE
   *  physical Action Bar, so this paints no second action row and registers no
   *  confirm/cancel region: a status line is never a clickable affordance. */
  private paintDirectoryStatus(
    width: number,
    lines: string[],
    extras: ReadonlyArray<{ readonly text: string; readonly error: boolean }>,
    remaining: number,
  ): void {
    for (const extra of extras) {
      if (remaining <= 0) return
      const paint = extra.error ? color.error : color.textMuted
      lines.push(paint(fit(sanitizedPhysicalLine(extra.text), width)))
      remaining -= 1
    }
  }

  /** The real status/notice lines this editor owns beside its verbs. A Host
   *  refusal of THIS verification and the app-owned failure that led here are
   *  both real facts; the notice is deduped only against the same text. */
  private directoryStatusExtras(): Array<{ readonly text: string; readonly error: boolean }> {
    const lines: Array<{ readonly text: string; readonly error: boolean }> = []
    if (this.statusMessage !== undefined) lines.push({ text: this.statusMessage, error: this.directoryStatusError })
    const notice = this.host.notice()
    if (notice !== undefined
      && (this.statusMessage === undefined || notice.text !== sanitizedPhysicalLine(this.statusMessage))) {
      lines.push({ text: notice.text, error: notice.kind === 'error' })
    }
    return lines
  }

  private renderSearchPane(width: number, budget: number, chrome: boolean): PaneRender {
    const lines: string[] = []
    const regions: HitRegion[] = []
    if (chrome) {
      this.searchInput.focused = this.focus === 'search'
      const inputLine = fit(this.searchInput.render(width)[0] ?? '', width)
      regions.push({ kind: 'search', xStart: 0, xEnd: Math.max(0, width - 1), line: 0 })
      lines.push(inputLine)
      lines.push(...this.renderStatusLines(width))
    }
    const rowBudget = budget - lines.length
    if (rowBudget <= 0) return { lines: lines.slice(0, budget), regions }
    this.lastPaintedListRows = Math.max(1, rowBudget)
    const rows = this.snapshot.searchResults
    if (rows.length === 0) {
      // ONE inert fact row, never a fake `result` target. It states exactly the
      // current stage: roster pending/unavailable/empty, typing not started,
      // content still pending, or the metadata-only/complete no-match result.
      const listState = this.snapshot.listState
      let emptyText: string
      if (listState === 'loading') {
        emptyText = 'Loading sessions…'
      } else if (listState === 'error' || listState === 'unavailable') {
        emptyText = 'Session list unavailable'
      } else if (listState === 'empty') {
        emptyText = 'No readable sessions'
      } else if (this.searchInput.getValue().trim() === '') {
        emptyText = 'Type to search sessions and messages'
      } else if (this.snapshot.searchState === 'loading') {
        emptyText = 'Searching message content…'
      } else if (this.snapshot.searchState === 'unavailable' || this.snapshot.searchState === 'error') {
        emptyText = 'No metadata matches'
      } else if (this.snapshot.searchState === 'ready'
        && this.snapshot.searchComplete === false
        && this.snapshot.searchProgressState === 'indexing') {
        emptyText = 'Indexing sessions… no matches yet'
      } else if (this.snapshot.searchState === 'ready'
        && this.snapshot.archiveFilter === 'only'
        && this.snapshot.workspace?.baselineProven !== true) {
        emptyText = SESSION_ARCHIVE_STATE_UNKNOWN_NOTICE
      } else if (this.snapshot.searchState === 'ready' && this.snapshot.searchComplete === false) {
        emptyText = 'No matches in indexed content yet'
      } else if (this.snapshot.searchState === 'ready') {
        emptyText = 'No matching sessions'
      } else {
        emptyText = 'Type to search sessions and messages'
      }
      lines.push(fit(truncateToWidth(color.textDim(sanitizedPhysicalLine(emptyText)), width, '…', false), width))
      return { lines: lines.slice(0, budget), regions }
    }
    // The wheel viewport is the real RESULT list: the Search Input and status
    // rows are above it and are never a wheel sink.
    const resultsTop = lines.length
    const showMoreTail = this.searchLoadMoreOffered() && this.snapshot.searchLoadingMore !== true
    const loadingMoreTail = this.snapshot.searchLoadingMore === true
    const hasFooter = showMoreTail || loadingMoreTail
    const totalItems = rows.length + (hasFooter ? 1 : 0)
    const selectedIndex = this.searchMoreSelected && showMoreTail
      ? rows.length
      : Math.max(0, rows.findIndex(result => result.row.id === this.selectedSearchSessionId))
    this.resultScroll = rebaseOffset(this.resultScroll, selectedIndex, totalItems, rowBudget)
    const visible = rows.slice(this.resultScroll, Math.min(rows.length, this.resultScroll + rowBudget))
    this.searchIdentityIds = this.collidingIdentityIds(visible.map((result) => ({
      id: result.row.id,
      prefix: this.searchRowLayout(result, false, width, false).titlePrefix,
      title: result.row.title === undefined ? '' : sanitizedPhysicalLine(result.row.title),
    })))
    for (const result of visible) {
      if (lines.length >= budget) break
      regions.push({ kind: 'result', id: result.row.id, xStart: 0, xEnd: Math.max(0, width - 1), line: lines.length })
      this.lastPaintedResultIds.push(result.row.id)
      lines.push(this.searchRowLine(result, result.row.id === this.selectedSearchSessionId, width))
    }
    if (hasFooter
      && rows.length >= this.resultScroll
      && rows.length < this.resultScroll + rowBudget
      && lines.length < budget) {
      if (loadingMoreTail) {
        lines.push(fit(color.textDim('  Loading more matches…'), width))
      } else {
        const lineIndex = lines.length
        lines.push(this.pageRowLine('Load more matches', this.searchMoreSelected, width))
        regions.push({
          kind: 'search-more',
          id: '__load_more__',
          xStart: 0,
          xEnd: Math.max(0, width - 1),
          line: lineIndex,
        })
        this.lastPaintedSearchMore = true
      }
    }
    regions.push(...this.wheelZoneRegions('wheel-results', resultsTop, budget, width))
    return { lines: lines.slice(0, budget), regions }
  }

  /** The wide layout's right-hand read-only Inspector of the TYPED Session. */
  private renderPreviewPane(width: number, budget: number, terminalWidth: number): PaneRender {
    const lines: string[] = []
    if (this.searchMode) {
      if (this.searchMoreSelected) {
        lines.push(color.textStrong(truncateToWidth('Load more matches', width, '…', false)))
        lines.push(color.textDim(truncateToWidth('Fetch the next bounded page of Host content matches', width, '…', false)))
        lines.push(color.textMuted(truncateToWidth('Enter Load more', width, '…', false)))
        return { lines: lines.slice(0, budget), regions: [] }
      }
      const result = this.selectedSearchSessionId === undefined
        ? undefined
        : this.snapshot.searchResults.find(candidate => candidate.row.id === this.selectedSearchSessionId)
      if (result === undefined) {
        lines.push(color.textMuted('No result selected'))
        return { lines: lines.slice(0, budget), regions: [] }
      }
      // The accepted Host source + excerpt are part of the compact Overview
      // itself (one provenance, no duplicated preview block).
      return this.renderInspectorPaneLines(result.row.id, 'search', width, budget, terminalWidth)
    }
    const row = this.selectedBrowseRow()
    if (row === undefined) {
      lines.push(color.textMuted('No row selected'))
      return { lines: lines.slice(0, budget), regions: [] }
    }
    switch (row.kind) {
      case 'folder': {
        const official = this.workspaces.byId.has(row.workspaceId)
        lines.push(color.textStrong(truncateToWidth(sanitizedPhysicalLine(row.title), width, '…', false)))
        if (row.path !== '' && official) {
          lines.push(color.textDim(truncateToWidth(`Path: ${sanitizedPhysicalLine(row.path)}`, width, '…', false)))
        }
        lines.push(color.textDim(truncateToWidth(`Sessions: ${row.total}`, width, '…', false)))
        lines.push(color.textDim(truncateToWidth(`Needs attention: ${row.needs}`, width, '…', false)))
        lines.push(color.textDim(truncateToWidth(`Working: ${row.working}`, width, '…', false)))
        if (row.current) lines.push(color.textMuted(truncateToWidth('Current Workspace', width, '…', false)))
        if (row.next) lines.push(color.textMuted(truncateToWidth('Next session destination', width, '…', false)))
        if (!official) {
          lines.push(color.textMuted(truncateToWidth('Synthetic group · not an official Workspace', width, '…', false)))
          lines.push(color.textMuted(truncateToWidth('New session is unavailable here', width, '…', false)))
        } else if (this.chooserMode() && this.options.currentSessionId === undefined) {
          lines.push(color.textMuted(truncateToWidth('Enter Choose workspace · Right expands', width, '…', false)))
        } else {
          lines.push(color.textMuted(truncateToWidth(`Enter ${row.expanded ? 'Collapse' : 'Expand'} · Right expands`, width, '…', false)))
        }
        return { lines: lines.slice(0, budget), regions: [] }
      }
      case 'newSession': {
        const workspace = this.workspaces.byId.get(row.workspaceId)
        lines.push(color.textStrong(truncateToWidth(sanitizedPhysicalLine(workspace?.title ?? 'Workspace'), width, '…', false)))
        if (workspace !== undefined) {
          lines.push(color.textDim(truncateToWidth(`Path: ${sanitizedPhysicalLine(workspace.path)}`, width, '…', false)))
        }
        lines.push(color.textMuted(truncateToWidth('Create a fresh session in this Workspace', width, '…', false)))
        lines.push(color.textMuted(truncateToWidth(
          this.newSessionPending === undefined ? 'Enter New session' : 'Starting session…',
          width, '…', false,
        )))
        return { lines: lines.slice(0, budget), regions: [] }
      }
      case 'addDirectory': {
        lines.push(color.textStrong('Add directory'))
        const chooser = this.directoryChooser
        if (chooser !== undefined) {
          const snapshot = chooser.snapshot()
          lines.push(color.textMuted(truncateToWidth('Host directories · read only', width, '…', false)))
          if (snapshot.hostHome !== undefined) {
            lines.push(color.textDim(truncateToWidth(`Host home: ${sanitizedPhysicalLine(snapshot.hostHome)}`, width, '…', false)))
          }
          if (this.directorySubmitting) {
            lines.push(color.textMuted(truncateToWidth('Verifying directory…', width, '…', false)))
          } else if (this.directoryEditorPainted) {
            // The Preview promises the SAME Esc step the body and the Action
            // Bar already paint: candidates first fold, then the editor closes.
            const escape = this.paintedDirectorySuggestionPaths.length > 0
              ? 'Esc Hide suggestions'
              : 'Esc Cancel'
            lines.push(color.textMuted(truncateToWidth(`Enter Verify directory · ${escape}`, width, '…', false)))
          }
        } else {
          lines.push(color.textMuted(truncateToWidth('Register an existing directory on the Host', width, '…', false)))
          lines.push(color.textMuted(truncateToWidth('No directory has been verified yet', width, '…', false)))
          lines.push(color.textMuted(truncateToWidth('Enter Add directory', width, '…', false)))
        }
        return { lines: lines.slice(0, budget), regions: [] }
      }
      case 'showMore': {
        lines.push(color.textStrong('Show more sessions'))
        lines.push(color.textDim(truncateToWidth(`${row.remaining} more history rows`, width, '…', false)))
        lines.push(color.textMuted(truncateToWidth('Enter reveals the next batch', width, '…', false)))
        return { lines: lines.slice(0, budget), regions: [] }
      }
      case 'session': {
        return this.renderInspectorPaneLines(row.sessionId, 'browse', width, budget, terminalWidth)
      }
    }
  }

  /** The shared display view of ONE admitted Inspector target. The row comes
   *  from the SAME accepted Browse roster/Search results the selection uses, and
   *  a cut for another id is never presented as this target's data. */
  private inspectorViewFor(sessionId: string, origin: 'browse' | 'search'): SessionInspectorView | undefined {
    const result = origin === 'search'
      ? this.snapshot.searchResults.find(candidate => candidate.row.id === sessionId)
      : undefined
    const row = result?.row
      ?? (origin === 'browse' ? this.snapshot.rows.find(candidate => candidate.id === sessionId) : undefined)
    if (row === undefined) return undefined
    if (origin === 'browse' && !this.frameView().listIds.includes(sessionId)) return undefined
    return buildSessionInspectorView({
      row,
      fact: this.frameView().rowsById.get(sessionId),
      inspector: this.snapshot.inspector?.sessionId === sessionId ? this.snapshot.inspector : undefined,
      workspaces: this.workspaceFacts(),
      workspaceBaselineProven: this.workspaces.proven,
      currentSessionId: this.options.currentSessionId,
      ...(result === undefined
        ? {}
        : { excerpt: { source: result.source, ...(result.snippet === undefined ? {} : { snippet: result.snippet }) } }),
    })
  }

  /** The ONE fixed status sentence of a loading/refreshing/failed Inspector. */
  private inspectorNotice(view: SessionInspectorView, width: number): string {
    const text = truncateToWidth(view.notice, width, '…', false)
    return view.state === 'error' ? color.error(text) : color.textMuted(text)
  }

  /** Paint one fact block: its muted label then the complete wrapped value.
   *  Every physical line keeps the semantic fact token and its own offset. */
  private inspectorFactBlock(fact: SessionInspectorFact, token: string, width: number): InspectorReadingLine[] {
    const label = truncateToWidth(fact.label, Math.max(1, width - 2), '…', false)
    const labelCells = visibleWidth(label)
    const valueWidth = Math.max(1, width - labelCells - 1)
    const wrapped = wrapTextWithAnsi(fact.value, valueWidth)
    if (wrapped.length === 0) {
      return [{ text: fit(color.textMuted(label), width), token, offset: 0 }]
    }
    return wrapped.map((line, index) => ({
      text: index === 0
        ? fit(`${color.textMuted(label)} ${color.text(line)}`, width)
        : fit(`${' '.repeat(labelCells + 1)}${color.text(line)}`, width),
      token,
      offset: index,
    }))
  }

  /** Paint a group's facts one per row, or two COMPLETE facts side by side when
   *  both fit their half untouched; a fact that must wrap takes the full width. */
  private inspectorFactLines(
    facts: readonly SessionInspectorFact[],
    groupId: string,
    width: number,
    twoPerRow: boolean,
  ): InspectorReadingLine[] {
    const block = (fact: SessionInspectorFact): InspectorReadingLine[] =>
      this.inspectorFactBlock(fact, `${groupId}/${fact.label}`, width)
    if (!twoPerRow) return facts.flatMap(block)
    const lines: InspectorReadingLine[] = []
    const half = Math.max(1, Math.floor((width - 3) / 2))
    for (let index = 0; index < facts.length; index += 2) {
      const first = facts[index]!
      const second = facts[index + 1]
      if (second === undefined) {
        lines.push(...block(first))
        continue
      }
      const left = this.inspectorFactBlock(first, `${groupId}/${first.label}`, half)
      const right = this.inspectorFactBlock(second, `${groupId}/${second.label}`, half)
      if (left.length === 1 && right.length === 1) {
        lines.push({
          text: `${padColumn(left[0]!.text, half)}   ${right[0]!.text}`,
          token: left[0]!.token,
          offset: 0,
        })
        continue
      }
      lines.push(...block(first))
      lines.push(...block(second))
    }
    return lines
  }

  /** The complete reading lines of the shared Inspector groups. */
  private inspectorGroupLines(
    groups: readonly SessionInspectorGroup[],
    width: number,
    twoPerRow: boolean,
    includeExcerpt: boolean,
  ): InspectorReadingLine[] {
    const lines: InspectorReadingLine[] = []
    for (const group of groups) {
      if (group.id === 'excerpt' && !includeExcerpt) continue
      lines.push({
        text: color.textMuted(truncateToWidth(group.head, width, '…', false)),
        token: `${group.id}/@head`,
        offset: 0,
      })
      if (group.prose === true) {
        for (const fact of group.facts) {
          const token = `${group.id}/${fact.label}`
          lines.push({ text: color.textDim(truncateToWidth(fact.label, width, '…', false)), token, offset: 0 })
          const wrapped = wrapTextWithAnsi(fact.value, Math.max(1, width))
          wrapped.forEach((line, index) => {
            lines.push({
              text: color.text(truncateToWidth(line, width, '…', false)),
              token,
              offset: index + 1,
            })
          })
        }
        continue
      }
      lines.push(...this.inspectorFactLines(group.facts, group.id, width, twoPerRow))
    }
    return lines
  }

  /** Resolve a semantic anchor against the newly projected lines. An exact fact
   *  wins; a removed fact falls back to the same group, then to the same
   *  ordinal reading position. The result is always clamped to the real body. */
  private inspectorReadingStart(
    anchor: InspectorReadingAnchor | undefined,
    lines: readonly InspectorReadingLine[],
    bodyRows: number,
  ): number {
    if (lines.length === 0 || bodyRows <= 0) return 0
    const max = Math.max(0, lines.length - bodyRows)
    if (anchor === undefined) return 0
    if (anchor.ordinal === Number.MAX_SAFE_INTEGER) return max
    const exact = lines.findIndex(line => line.token === anchor.token)
    if (exact >= 0) {
      const tokenLines = lines.filter(line => line.token === anchor.token).length
      const offset = Math.min(Math.max(0, anchor.offset), Math.max(0, tokenLines - 1))
      return Math.min(exact + offset, max)
    }
    const group = anchor.token.split('/')[0]
    const sibling = group === undefined || group === ''
      ? -1
      : lines.findIndex(line => line.token.startsWith(`${group}/`))
    if (sibling >= 0) return Math.min(sibling, max)
    return Math.min(Math.max(0, anchor.ordinal), max)
  }

  private inspectorAnchorAt(
    lines: readonly InspectorReadingLine[],
    index: number,
  ): InspectorReadingAnchor | undefined {
    const line = lines[Math.max(0, Math.min(index, lines.length - 1))]
    return line === undefined ? undefined : { token: line.token, offset: line.offset, ordinal: Math.max(0, index) }
  }

  /** The inline right-pane OVERVIEW: a FIXED identity/status region plus the
   *  SAME compact summary groups both renderers consume. It is passive: the list
   *  keeps keyboard focus and the right pane owns no scrollport/anchor. */
  private renderInspectorPaneLines(
    sessionId: string,
    origin: 'browse' | 'search',
    width: number,
    budget: number,
    terminalWidth: number,
  ): PaneRender {
    const view = this.inspectorViewFor(sessionId, origin)
    if (view === undefined) {
      return { lines: [color.textMuted(fit('Session unavailable', width))].slice(0, budget), regions: [] }
    }
    // The identity/status/freshness/notice budget is FIXED by geometry, not by
    // data state: a loading update never steals the fact rows or changes the
    // list/right split.
    const fixed = [
      fit(color.textMuted('Overview'), width),
      fit(color.textStrong(truncateToWidth(view.title, width, '…', false)), width),
      fit(color.textDim(truncateToWidth(`${view.shortId} · ${view.stateLabel}`, width, '…', false)), width),
      fit(color.textDim(truncateToWidth(view.freshness, width, '…', false)), width),
      fit(view.notice === ''
        ? color.textMuted(truncateToWidth('Read-only statistics', width, '…', false))
        : this.inspectorNotice(view, width), width),
    ]
    const bodyBudget = Math.max(0, budget - fixed.length)
    const body = bodyBudget <= 0
      ? []
      : this.compactSummaryLines(view.summaryGroups, width, terminalWidth >= WIDE_TWO_FACT_MIN_COLUMNS, bodyBudget)
    this.lastPaintedInlineInspectorSessionId = sessionId
    return {
      lines: [...fixed, ...body.map(line => line.text)].slice(0, budget),
      regions: [],
    }
  }

  /** The bounded compact Overview lines: group heads plus their real facts, in
   *  P0->P3 order. The accepted Search excerpt is capped at three content lines;
   *  everything else is the shared summary projection. */
  private compactSummaryLines(
    groups: readonly SessionInspectorGroup[],
    width: number,
    twoPerRow: boolean,
    bodyBudget: number,
  ): InspectorReadingLine[] {
    const lines: InspectorReadingLine[] = []
    for (const group of groups) {
      if (lines.length >= bodyBudget) break
      // A non-prose group head without one real value is an orphan; withhold
      // the heading rather than paint a misleading section label. When only a
      // single row remains, paint its first real fact without the heading; the
      // prose Match head is itself the accepted source fact and may stand alone.
      if (group.prose !== true && bodyBudget - lines.length < 2) {
        const first = this.inspectorFactLines(group.facts, group.id, width, twoPerRow)[0]
        if (first !== undefined && lines.length < bodyBudget) lines.push(first)
        break
      }
      lines.push({
        text: color.textMuted(truncateToWidth(group.head, width, '…', false)),
        token: `${group.id}/@head`,
        offset: 0,
      })
      if (group.prose === true) {
        for (const fact of group.facts) {
          if (bodyBudget - lines.length < 2) break
          const wrapped = wrapTextWithAnsi(fact.value, Math.max(1, width))
          const shown = wrapped.slice(0, 3)
          lines.push({ text: color.textDim(truncateToWidth(fact.label, width, '…', false)), token: `${group.id}/${fact.label}`, offset: 0 })
          shown.forEach((line, index) => {
            if (lines.length >= bodyBudget) return
            const text = index === shown.length - 1 && wrapped.length > shown.length
              ? `${truncateToWidth(line, Math.max(0, width - 1), '', false)}…`
              : truncateToWidth(line, width, '…', false)
            lines.push({ text: color.text(text), token: `${group.id}/${fact.label}`, offset: index + 1 })
          })
        }
        continue
      }
      for (const line of this.inspectorFactLines(group.facts, group.id, width, twoPerRow)) {
        if (lines.length >= bodyBudget) break
        lines.push(line)
      }
    }
    return lines
  }

  /** The full-width Inspector page: fixed identity/status lines and the ONE
   *  scrollable reading body. The header/action bar stay the shared surface. */
  private renderInspectorPage(width: number, budget: number): PaneRender {
    const page = this.inspectorPage
    if (page === undefined || budget <= 0) return { lines: [], regions: [] }
    const view = this.inspectorViewFor(page.sessionId, page.origin)
    if (view === undefined) {
      return { lines: [color.textMuted(fit('Session unavailable', width))].slice(0, budget), regions: [] }
    }
    const suffix = ` · ${view.stateLabel}`
    const titleBudget = Math.max(1, width - visibleWidth(suffix))
    const identity = `${color.textStrong(truncateToWidth(view.title, titleBudget, '…', false))}${color.textMuted(truncateToWidth(suffix, width, '…', false))}`
    // The full-width page is the complete identity reading: the complete
    // official Host id wraps onto real rows instead of being silently cut. The
    // inline pane keeps the short id.
    const idPrefix = 'ID '
    const idIndent = ' '.repeat(visibleWidth(idPrefix))
    const idLines = wrapTextWithAnsi(view.fullId, Math.max(1, width - visibleWidth(idPrefix)))
    const fixed: string[] = [
      fit(identity, width),
      ...idLines.map((line, index) => fit(
        `${index === 0 ? color.textDim(idPrefix) : idIndent}${color.text(line)}`,
        width,
      )),
    ]
    // Decoration yields to the reading. Keep at least one fact row whenever the
    // remaining geometry can hold it; a short page still paints identity+Back.
    const remaining = budget - fixed.length
    if (remaining >= 3) {
      fixed.push(fit(color.textDim(truncateToWidth(view.freshness, width, '…', false)), width))
      fixed.push(fit(view.notice === ''
        ? color.textMuted(truncateToWidth('Read-only Inspector', width, '…', false))
        : this.inspectorNotice(view, width), width))
    } else if (remaining >= 2 && view.notice !== '') {
      fixed.push(fit(this.inspectorNotice(view, width), width))
    }
    const fixedShown = fixed.slice(0, budget)
    // The page's real object identity is painted: from here its body target is
    // reportable. A 0/1-row frame never reaches this method.
    this.inspectorPagePainted = true
    const bodyBudget = Math.max(0, budget - fixedShown.length)
    // A one-line notice is fully present in the fixed row above; only a notice
    // that had to be summarized (or cut) is ALSO painted in full inside the
    // scrollable body, so the safe reason is never lost.
    const noticeLines = view.notice === ''
      ? []
      : wrapTextWithAnsi(sanitizedPhysicalLine(view.notice), Math.max(1, width))
    const all: InspectorReadingLine[] = bodyBudget <= 0
      ? []
      : [
          ...(noticeLines.length <= 1
            ? []
            : noticeLines.map((line, index) => ({
                text: color.text(truncateToWidth(line, width, '…', false)),
                token: 'notice/@message',
                offset: index,
              }))),
          ...this.inspectorGroupLines(view.groups, width, width >= WIDE_TWO_FACT_MIN_COLUMNS, true),
        ]
    const start = this.inspectorReadingStart(page.anchor, all, bodyBudget)
    const body = all.slice(start, start + bodyBudget)
    if (body.length > 0) page.anchor = this.inspectorAnchorAt(all, start)
    this.lastInspectorPageLines = all
    this.lastInspectorPageBodyRows = Math.min(bodyBudget, all.length)
    this.lastPaintedListRows = Math.max(1, body.length)
    this.inspectorScrollPainted = body.length > 0
    const regions: HitRegion[] = body.length === 0
      ? []
      : this.wheelZoneRegions('wheel-inspector', fixedShown.length, fixedShown.length + body.length, width)
    return {
      lines: [...fixedShown, ...body.map(line => line.text)].slice(0, budget),
      regions,
    }
  }

  /** The Reader's ONE scrollable body. The global Action Bar is the only exit
   *  affordance; the body owns no local action row. Only a `ready` document
   *  registers a wheel target, and only for the physical rows it really paints. */
  /** One same-lease page row: the shared `> ` + bold `textStrong` selection
   *  device for the highlighted item and ordinary role-3 text otherwise. */
  private pageRowLine(label: string, selected: boolean, width: number): string {
    const prefix = selected ? `${color.primary('> ')}` : '  '
    return fit(`${prefix}${selected ? color.textStrong(label) : color.text(label)}`, width)
  }

  private renderActionsPage(width: number, budget: number): PaneRender {
    const folder = this.folderActionsPage
    if (folder !== undefined) return this.renderFolderActionsPage(folder, width, budget)
    const page = this.actionsPage
    if (page === undefined || budget <= 0) return { lines: [], regions: [] }
    const lines: string[] = []
    const regions: HitRegion[] = []
    const items = this.actionItems(page)
    const title = this.sessionTitleOf(page.sessionId)
    const identity = title === undefined
      ? shortSessionId(page.sessionId)
      : `${title} · ${shortSessionId(page.sessionId)}`
    if (budget >= 3) lines.push(fit(color.textDim(sanitizedPhysicalLine(identity)), width))
    if (page.busy) {
      lines.push(fit(color.textDim(this.actionPendingLabel(page)), width))
      return { lines: lines.slice(0, budget), regions }
    }
    const painted: SessionActionItem[] = []
    for (const [index, item] of items.entries()) {
      if (lines.length >= budget) break
      lines.push(this.pageRowLine(this.actionItemLabel(item), index === page.index, width))
      regions.push({ kind: 'page-row', id: item, xStart: 0, xEnd: Math.max(0, width - 1), line: lines.length - 1 })
      painted.push(item)
    }
    this.lastPaintedActionItems = painted
    // The copy/refusal result of THIS page is the same ONE status fact the
    // list paints; it never replaces an action row.
    if (this.statusMessage !== undefined && lines.length < budget) {
      lines.push(fit(color.textMuted(sanitizedPhysicalLine(this.statusMessage)), width))
    }
    // The one-line explanation is optional chrome: it never pushes an action
    // out of the frame (the action rows were granted first).
    if (items.includes('archive') && lines.length < budget) {
      lines.push(fit(color.textMuted('Session history is kept; the Session leaves ordinary Browse.'), width))
    } else if (items.includes('unarchive') && lines.length < budget) {
      lines.push(fit(color.textMuted('Unarchive makes the Session available to Open again.'), width))
    } else if (items.includes('pin') && lines.length < budget) {
      lines.push(fit(color.textMuted('A pinned Session leads its Workspace; its history and activity are unchanged.'), width))
    } else if (items.includes('unpin') && lines.length < budget) {
      lines.push(fit(color.textMuted('Unpin returns the Session to its ordinary Workspace order.'), width))
    } else if (items.includes('fork') && lines.length < budget) {
      lines.push(fit(color.textMuted('A new Session is created from the latest completed turn; this view stays open.'), width))
    } else if (items.length > 0 && lines.length < budget) {
      lines.push(fit(color.textMuted('Archive state is unknown — no archive or pin action is available.'), width))
    }
    return { lines: lines.slice(0, budget), regions }
  }

  private paintRenameInput(width: number, lines: string[], regions: HitRegion[]): void {
    const row = lines.length
    this.renameInput.focused = !this.renameSubmitting
    const projected = projectInputLine(this.renameInput.render(width)[0] ?? '', width, this.renameInput.getValue())
    this.renameInputDisplaySafe = projected.safe
    this.renameInputPainted = true
    this.lastRenameInputWidth = width
    lines.push(projected.line)
    regions.push({ kind: 'rename-input', xStart: 0, xEnd: Math.max(0, width - 1), line: row })
  }

  private renderRenamePage(width: number, budget: number): PaneRender {
    const page = this.renamePage
    if (page === undefined || budget <= 0) {
      this.renameInputPainted = false
      return { lines: [], regions: [] }
    }
    const lines: string[] = []
    const regions: HitRegion[] = []
    this.paintRenameInput(width, lines, regions)
    const busyText = page.kind === 'folder' ? 'Renaming workspace…' : 'Saving title…'
    const hint = page.kind === 'folder'
      ? 'Only the title changes; the path, Sessions and current Session stay.'
      : 'The Host normalizes the accepted title.'
    if (this.renameSubmitting && lines.length < budget) lines.push(fit(color.textDim(busyText), width))
    if (!this.renameSubmitting && this.statusMessage !== undefined && lines.length < budget) {
      lines.push(fit(color.textMuted(sanitizedPhysicalLine(this.statusMessage)), width))
    }
    if (!this.renameSubmitting && lines.length < budget) lines.push(fit(color.textMuted(hint), width))
    return { lines: lines.slice(0, budget), regions }
  }

  /** ONE same-lease View Options page: three non-selectable section headings
   *  over their eight option rows. The cursor only visits option rows; each
   *  group's current value owns the atomic `[current]` chip. A short grant
   *  windows the SAME grouped page and only the rows this frame really painted
   *  are click/wheel/Enter targets. */
  private renderViewPage(width: number, budget: number): PaneRender {
    const page = this.viewPage
    if (page === undefined || budget <= 0) return { lines: [], regions: [] }
    const lines: string[] = []
    const regions: HitRegion[] = []
    const currentIds = currentSessionBrowserViewOptionIds(
      this.effectiveGroupMode(),
      this.effectiveSortMode(),
      this.snapshot.archiveFilter ?? 'hide',
    )
    type ViewEntry =
      | { readonly kind: 'heading'; readonly label: string }
      | { readonly kind: 'option'; readonly index: number; readonly option: (typeof SESSION_BROWSER_VIEW_OPTIONS)[number]; readonly current: boolean }
    const entries: ViewEntry[] = []
    let section: string | undefined
    for (const [index, option] of SESSION_BROWSER_VIEW_OPTIONS.entries()) {
      if (option.section !== section) {
        section = option.section
        entries.push({ kind: 'heading', label: option.section })
      }
      entries.push({ kind: 'option', index, option, current: currentIds.includes(option.id) })
    }
    const capacity = Math.max(1, budget)
    const selectedLine = entries.findIndex(entry => entry.kind === 'option' && entry.index === page.index)
    const maxOffset = Math.max(0, entries.length - capacity)
    let offset = Math.min(Math.max(0, page.offset), maxOffset)
    offset = rebaseOffset(offset, Math.max(0, selectedLine), entries.length, capacity)
    // Keep the current group's heading visible when the grant can carry it with
    // the selected row; a one-row grant necessarily shows the option alone.
    if (capacity >= 2 && selectedLine >= 0) {
      let headingLine = selectedLine
      while (headingLine >= 0 && entries[headingLine]?.kind !== 'heading') headingLine -= 1
      if (headingLine >= 0 && selectedLine - headingLine + 1 <= capacity && offset > headingLine) offset = headingLine
    }
    page.offset = offset
    const painted: SessionBrowserViewOptionId[] = []
    const end = Math.min(entries.length, offset + capacity)
    for (let line = offset; line < end; line += 1) {
      const entry = entries[line]!
      if (entry.kind === 'heading') {
        lines.push(fit(color.textMuted(entry.label), width))
        continue
      }
      lines.push(this.viewOptionRowLine(entry.option.label, entry.index === page.index, entry.current, width))
      regions.push({ kind: 'page-row', id: entry.option.id, xStart: 0, xEnd: Math.max(0, width - 1), line: lines.length - 1 })
      painted.push(entry.option.id)
    }
    this.lastPaintedViewOptions = painted
    // The grouped page body is the page's ONE wheel viewport; the action bar
    // stays the physical last row and Back remains reachable on every height.
    if (painted.length > 0) regions.push(...this.wheelZoneRegions('wheel-view', 0, lines.length, width))
    return { lines: lines.slice(0, budget), regions }
  }

  /** One candidate row: the shared `> ` + bold selection device and the atomic
   *  `[current]` state chip. The chip yields whole before the readable label
   *  would be squeezed below one cell; it is never sliced. */
  private viewOptionRowLine(label: string, selected: boolean, current: boolean, width: number): string {
    const prefix = selected ? color.primary('> ') : '  '
    const chip = current && width - 2 >= 2 + CURRENT_CHIP_CELLS + 1 ? color.textMuted(`  ${CURRENT_CHIP_TEXT}`) : ''
    const labelCells = Math.max(1, width - 2 - visibleWidth(chip))
    const painted = truncateToWidth(label, labelCells, '…', false)
    return fit(`${prefix}${selected ? color.textStrong(painted) : color.text(painted)}${chip}`, width)
  }

  private renderConfirmPage(width: number, budget: number): PaneRender {
    const folder = this.folderConfirmPage
    if (folder !== undefined) return this.renderFolderConfirmPage(folder, width, budget)
    const page = this.confirmPage
    if (page === undefined || budget <= 0) return { lines: [], regions: [] }
    const lines: string[] = []
    const regions: HitRegion[] = []
    const title = this.sessionTitleOf(page.sessionId)
    const identity = title === undefined
      ? shortSessionId(page.sessionId)
      : `${title} · ${shortSessionId(page.sessionId)}`
    const riskOne = 'Work will be requested to stop. Queued input may be discarded.'
    const riskTwo = 'Session history will be retained.'
    const activity = this.archiveActivitySummary(page.activity)
    if (page.busy) {
      if (budget >= 2) lines.push(fit(color.textDim(sanitizedPhysicalLine(identity)), width))
      lines.push(fit(color.textDim('Requesting stop and archive…'), width))
      return { lines: lines.slice(0, budget), regions }
    }
    // The exact target and BOTH risks are the mandatory readable body. Wrap
    // with the SAME renderer width: a long queued-input risk must never be
    // truncated while an activatable Stop is still painted. The whole decision
    // (identity + activity + both risks + Cancel + Stop) must fit before the
    // Stop action/hit/keyboard admission exists.
    const body: Array<{ readonly text: string; readonly strong: boolean }> = [
      ...wrapTextWithAnsi(sanitizedPhysicalLine(identity), width).map(text => ({ text, strong: true })),
      ...wrapTextWithAnsi(sanitizedPhysicalLine(activity), width).map(text => ({ text, strong: false })),
      ...wrapTextWithAnsi(riskOne, width).map(text => ({ text, strong: false })),
      ...wrapTextWithAnsi(riskTwo, width).map(text => ({ text, strong: false })),
    ]
    const decisionReadable = body.length + 2 <= budget
    const bodyCount = Math.min(body.length, Math.max(0, budget - 1))
    for (const line of body.slice(0, bodyCount)) {
      lines.push(fit(line.strong ? color.text(line.text) : color.textDim(line.text), width))
    }
    const cancelIndex = lines.length
    if (cancelIndex < budget) {
      lines.push(this.pageRowLine('Cancel', page.index === 0, width))
      regions.push({ kind: 'page-row', id: 'cancel', xStart: 0, xEnd: Math.max(0, width - 1), line: cancelIndex })
      this.lastPaintedConfirmCancel = true
    }
    const stopIndex = lines.length
    if (decisionReadable && stopIndex < budget) {
      lines.push(this.pageRowLine('Stop & Archive', page.index === 1, width))
      regions.push({ kind: 'page-row', id: 'stop', xStart: 0, xEnd: Math.max(0, width - 1), line: stopIndex })
      this.lastPaintedConfirmStop = true
    }
    return { lines: lines.slice(0, budget), regions }
  }

  /** SB-5: the Folder Actions menu in the same lease body. The raw Host order
   *  line is optional chrome; the action rows are granted first. */
  private renderFolderActionsPage(page: FolderActionsPage, width: number, budget: number): PaneRender {
    if (budget <= 0) return { lines: [], regions: [] }
    const lines: string[] = []
    const regions: HitRegion[] = []
    const fact = this.workspaces.byId.get(page.workspaceId)
    const environment = fact?.defaultEnvironmentId === undefined
      ? undefined
      : this.workspaces.environmentsById.get(fact.defaultEnvironmentId)
    const extraFolders = environment !== undefined && environment.resources.length > 1
      ? ` (+${environment.resources.length - 1})`
      : ''
    const identity = `${page.title} · ${page.path}${extraFolders}`
    if (budget >= 3) lines.push(fit(color.textDim(sanitizedPhysicalLine(identity)), width))
    if (page.busy) {
      lines.push(fit(color.textDim(page.pending === 'move-up' ? 'Moving up…'
        : page.pending === 'move-down' ? 'Moving down…' : 'Working…'), width))
      return { lines: lines.slice(0, budget), regions }
    }
    const order = this.folderOrderLine(page)
    if (order !== undefined && lines.length < budget) lines.push(fit(color.textMuted(order), width))
    const items = this.folderActionItems(page)
    const painted: FolderActionItem[] = []
    const paintedMoves: typeof this.paintedFolderMoves = {}
    for (const [index, item] of items.entries()) {
      if (lines.length >= budget) break
      lines.push(this.pageRowLine(this.folderActionItemLabel(page, item), item === page.selected, width))
      regions.push({ kind: 'page-row', id: `folder:${item}`, xStart: 0, xEnd: Math.max(0, width - 1), line: lines.length - 1 })
      painted.push(item)
      if (item === 'move-up' || item === 'move-down') {
        const anchor = this.host.workspaceMoveAnchor?.(this.folderTargetOf(page), item === 'move-up' ? 'up' : 'down')
        if (anchor !== undefined) paintedMoves[item] = { beforeWorkspaceId: anchor.beforeWorkspaceId, crossesWorkspaceId: anchor.crossesWorkspaceId }
      }
    }
    this.lastPaintedFolderActionItems = painted
    this.paintedFolderMoves = paintedMoves
    if (this.statusMessage !== undefined && lines.length < budget) {
      lines.push(fit(color.textMuted(sanitizedPhysicalLine(this.statusMessage)), width))
    }
    return { lines: lines.slice(0, budget), regions }
  }

  /** One directory row of the folders editor: the shared `> ` + bold
   *  selection device plus atomic state chips with their own ink. */
  private folderEnvironmentRowLine(
    path: string,
    selected: boolean,
    index: number,
    unavailable: boolean,
    width: number,
  ): string {
    const prefix = selected ? color.primary('> ') : '  '
    const chipTexts: string[] = []
    if (index === 0) chipTexts.push('[main]')
    if (unavailable) chipTexts.push('[unavailable]')
    const chips: string[] = []
    let chipCells = 0
    for (const chip of chipTexts) {
      const addCells = (chips.length === 0 ? 2 : 1) + visibleWidth(chip)
      if (width - 2 >= chipCells + addCells + 1) {
        chips.push(chip)
        chipCells += addCells
      }
    }
    const labelCells = Math.max(1, width - 2 - chipCells)
    const label = truncateToWidth(sanitizedPhysicalLine(path), labelCells, '…', false)
    const paintedLabel = selected ? color.textStrong(label) : color.text(label)
    const paintedChips = chips.length === 0
      ? ''
      : `  ${chips.map(chip => chip === '[main]' ? color.textMuted(chip) : color.warning(chip)).join(' ')}`
    return fit(`${prefix}${paintedLabel}${paintedChips}`, width)
  }

  /** The Workspace folders page body: every directory row plus the Add row,
   *  windowed to the real body budget while keeping selection visible. */
  private renderFolderEnvironmentPage(page: FolderEnvironmentPage, width: number, budget: number): PaneRender {
    if (budget <= 0) return { lines: [], regions: [] }
    const lines: string[] = []
    const regions: HitRegion[] = []
    const entryCount = page.draftResources.length + 1
    const message = page.errorMessage ?? this.statusMessage
    const errorReserve = message === undefined ? 0 : 1
    const capacity = Math.max(1, budget - errorReserve)
    const selected = Math.min(Math.max(0, page.selectedIndex), entryCount - 1)
    const maxStart = Math.max(0, entryCount - capacity)
    const start = Math.min(maxStart, Math.max(0, selected - capacity + 1))
    const end = Math.min(entryCount, start + capacity)
    for (let index = start; index < end && lines.length < budget; index += 1) {
      const rowLine = lines.length
      const isSelected = index === selected
      if (index < page.draftResources.length) {
        const resource = page.draftResources[index]!
        lines.push(this.folderEnvironmentRowLine(
          resource.path,
          isSelected,
          index,
          page.unavailablePaths.has(resource.path),
          width,
        ))
        regions.push({ kind: 'folder-env-row', id: resource.path, xStart: 0, xEnd: Math.max(0, width - 1), line: rowLine })
        this.lastPaintedFolderEnvRows.push(resource.path)
      } else {
        const prefix = isSelected ? color.primary('> ') : '  '
        lines.push(fit(`${prefix}${isSelected ? color.textStrong('Add folder…') : color.text('Add folder…')}`, width))
        regions.push({ kind: 'folder-env-row', id: '__add__', xStart: 0, xEnd: Math.max(0, width - 1), line: rowLine })
        this.lastPaintedFolderEnvRows.push('__add__')
      }
    }
    if (message !== undefined && lines.length < budget) {
      const paint = page.errorMessage === undefined ? color.textMuted : color.error
      lines.push(paint(fit(sanitizedPhysicalLine(message), width)))
    }
    return { lines: lines.slice(0, budget), regions }
  }

  private renderFolderEnvironmentChooser(width: number, budget: number): PaneRender {
    const lines: string[] = []
    const regions: HitRegion[] = []
    this.paintDirectoryEditor(width, budget, lines, regions)
    return { lines: lines.slice(0, budget), regions }
  }

  /** SB-5: the Folder danger confirmation. The exact target and BOTH risk
   *  lines are the mandatory readable body; the confirm row exists only when
   *  the whole decision fits, so a short frame never paints a dangerous commit
   *  it could not explain. */
  private renderFolderConfirmPage(page: FolderConfirmPage, width: number, budget: number): PaneRender {
    if (budget <= 0) return { lines: [], regions: [] }
    const lines: string[] = []
    const regions: HitRegion[] = []
    const archiveAll = page.kind === 'archive-all'
    if (page.busy) {
      if (budget >= 2) lines.push(fit(color.textDim(sanitizedPhysicalLine(page.title)), width))
      lines.push(fit(color.textDim(archiveAll ? 'Archiving all sessions…' : 'Removing registration…'), width))
      return { lines: lines.slice(0, budget), regions }
    }
    const identity = `${page.title} · ${page.path}`
    const riskOne = archiveAll
      ? 'Archives all unarchived sessions in this workspace and removes their pins.'
      : 'Removes the registration, not files or sessions.'
    const riskTwo = archiveAll
      ? 'Active sessions block this action; files on disk are never modified.'
      : 'Does not stop running tasks.'
    const body: Array<{ readonly text: string; readonly strong: boolean }> = [
      ...wrapTextWithAnsi(sanitizedPhysicalLine(identity), width).map(text => ({ text, strong: true })),
      ...wrapTextWithAnsi(riskOne, width).map(text => ({ text, strong: false })),
      ...wrapTextWithAnsi(riskTwo, width).map(text => ({ text, strong: false })),
    ]
    const decisionReadable = body.length + 2 <= budget
    const bodyCount = Math.min(body.length, Math.max(0, budget - 1))
    for (const line of body.slice(0, bodyCount)) {
      lines.push(fit(line.strong ? color.text(line.text) : color.textDim(line.text), width))
    }
    const cancelIndex = lines.length
    if (cancelIndex < budget) {
      lines.push(this.pageRowLine('Cancel', page.index === 0, width))
      regions.push({ kind: 'page-row', id: 'folder-cancel', xStart: 0, xEnd: Math.max(0, width - 1), line: cancelIndex })
    }
    const removeIndex = lines.length
    if (decisionReadable && removeIndex < budget) {
      lines.push(this.pageRowLine(archiveAll ? 'Archive all sessions' : 'Remove', page.index === 1, width))
      regions.push({ kind: 'page-row', id: 'folder-confirm', xStart: 0, xEnd: Math.max(0, width - 1), line: removeIndex })
      this.lastPaintedFolderConfirm = true
    }
    return { lines: lines.slice(0, budget), regions }
  }

  private archiveActivitySummary(activity: readonly SessionArchiveActivity[]): string {
    if (activity.length === 0) return 'Host reports active work.'
    const families = activity.map((entry) => {
      const count = entry.items?.length ?? 0
      switch (entry.kind) {
        case 'turn':
          return 'Running turn'
        case 'subagent':
        case 'subagents':
          return count <= 1 ? 'Active subagent' : `${count} active subagents`
        case 'job':
        case 'jobs':
          return count <= 1 ? 'Running job' : `${count} running jobs`
        default: {
          const label = entry.kind.replaceAll('_', ' ')
          return count === 0 ? `Active ${label}` : `${count} ${label}`
        }
      }
    })
    return `Host reports: ${families.join(' · ')}`
  }

  private renderReaderPane(width: number, budget: number): PaneRender {
    if (budget <= 0) return { lines: [], regions: [] }
    const reader = this.reader
    if (reader === undefined) {
      return { lines: [color.textMuted(fit('Transcript closed', width))].slice(0, budget), regions: [] }
    }
    if (reader.state.kind !== 'ready') {
      this.lastPaintedListRows = 1
      return { lines: this.readerStatusLines(reader.state, width, budget), regions: [] }
    }
    let all: string[]
    try {
      all = reader.state.document.render(width)
    } catch (error) {
      reader.state = { kind: 'error', message: sanitizedPhysicalLine(safeErrorMessage(error)) }
      return this.renderReaderPane(width, budget)
    }
    if (all.length > SESSION_READER_MAX_RENDERED_ROWS) {
      reader.state = { kind: 'too-large' }
      return this.renderReaderPane(width, budget)
    }
    const viewport = Math.max(1, Math.min(budget, Math.max(1, all.length)))
    const maxScroll = Math.max(0, all.length - viewport)
    reader.scrollRow = Math.min(Math.max(0, reader.scrollRow), maxScroll)
    const lines = all.slice(reader.scrollRow, reader.scrollRow + viewport)
    // Page keys and the wheel use the REAL painted body height: a short document
    // never pages past its own last row and a full one never skips a row.
    this.lastPaintedListRows = Math.max(1, lines.length)
    return {
      lines: lines.slice(0, budget),
      regions: this.wheelZoneRegions('wheel-reader', 0, lines.length, width),
    }
  }

  private readerStatusLines(
    state: Exclude<SessionTranscriptReader['state'], { readonly kind: 'ready' }>,
    width: number,
    budget: number,
  ): string[] {
    const wrap = (text: string, paint: (line: string) => string): string[] =>
      wrapTextWithAnsi(sanitizedPhysicalLine(text), Math.max(1, width)).map(paint)
    switch (state.kind) {
      case 'loading':
        return wrap('Reading committed transcript…', color.textDim).slice(0, budget)
      case 'none':
        return wrap('No committed transcript found for this Session.', color.textDim).slice(0, budget)
      case 'unavailable':
        return wrap('Committed transcript unavailable.', color.textDim).slice(0, budget)
      case 'too-large':
        return [
          ...wrap('Transcript too large to display here. No content was truncated.', color.error),
          ...(budget >= 2
            ? wrap('Open the Session explicitly before using /transcript to save it.', color.textMuted)
            : []),
        ].slice(0, budget)
      case 'error': {
        // Bound the projected summary BEFORE wrapping. A non-official HTTP 500
        // can carry a very long body; wrapping it in full would mint thousands
        // of invisible styled rows only to slice them away.
        const summary = truncateToWidth(
          `Transcript read failed: ${state.message}`,
          Math.max(1, width * SESSION_READER_ERROR_SUMMARY_LINES),
          '…',
          false,
        )
        return wrapTextWithAnsi(summary, Math.max(1, width)).map(color.error).slice(0, budget)
      }
    }
  }

  /** The compact row's fixed status group. `workspaceRowStatusLabel` stays the
   *  ONE wording authority; only the verbose `Pending · not actionable here`
   *  phrase is shortened here. */
  private browseStatusParts(fact: SessionWorkspaceRowFact): {
    readonly primary: string
    readonly secondary?: string
    readonly compact?: string
  } | undefined {
    if (fact.priority === 'needs') {
      const type = fact.pending === 'question' ? 'Question'
        : fact.pending === 'approval' ? 'Approval'
          : fact.pending === 'plan-review' ? 'Plan review'
            : fact.pending === 'late-answer' ? 'Late answer'
              : 'Unknown'
      const working = fact.running === true || (fact.childRunning ?? 0) > 0
      const secondary = working ? this.workingStatusText(fact.childRunning) : undefined
      return {
        primary: color.warning(`‣ Needs attention · ${type}`),
        ...(secondary === undefined ? {} : { secondary: color.primary(secondary) }),
        compact: color.warning(`‣ Needs: ${type}`),
      }
    }
    if (fact.priority === 'working') {
      const count = fact.childRunning ?? 0
      return {
        primary: color.primary('‣ Working'),
        ...(count > 0 ? { secondary: color.primary(`${count} running ${count === 1 ? 'child' : 'children'}`) } : {}),
        compact: color.primary(count > 0 ? `‣ Working · ${count} ${count === 1 ? 'child' : 'children'}` : '‣ Working'),
      }
    }
    if (fact.priority === 'unread') {
      return {
        primary: color.textMuted('‣ Completed · unread'),
        compact: color.textMuted('‣ Unread'),
      }
    }
    if (fact.pending === 'unverified') {
      return {
        primary: color.textDim('‣ Pending unverified'),
        compact: color.textDim('‣ Pending unverified'),
      }
    }
    return undefined
  }

  private workingStatusText(childRunning: number | undefined): string {
    const count = childRunning ?? 0
    return count > 0 ? `Working · ${count} running ${count === 1 ? 'child' : 'children'}` : 'Working'
  }

  /** Whether the row is painted as a CHILD of a real official Workspace. Only
   *  then is its cwd redundant; flat fallback, synthetic groups and Search keep
   *  their real path hint. */
  private rowGroupedUnderOfficialWorkspace(workspaceId: string): boolean {
    return this.workspaces.proven && this.workspaces.byId.has(workspaceId)
  }

  /** The visible-title collisions of the REAL painted set. A row whose visible
   *  title prefix equals another painted row keeps its short id; every other
   *  row is title-first. One pass, no persistent map and no render IO. */
  private collidingIdentityIds(entries: readonly { readonly id: string; readonly prefix: string; readonly title?: string }[]): ReadonlySet<string> {
    const groups = new Map<string, string[]>()
    const add = (key: string, id: string): void => {
      if (key === '') return
      const group = groups.get(key) ?? []
      group.push(id)
      groups.set(key, group)
    }
    for (const entry of entries) {
      add(`prefix:${entry.prefix}`, entry.id)
      // Two exact same titles collide even when a variable source/status width
      // makes their painted prefix lengths differ. This is the identity fact,
      // not a second layout solver.
      if (entry.title !== undefined && entry.title.trim() !== '') add(`title:${entry.title}`, entry.id)
    }
    const collisions = new Set<string>()
    for (const ids of groups.values()) {
      if (ids.length < 2) continue
      for (const id of ids) collisions.add(id)
    }
    return collisions
  }

  /** Compose ONE browse Session row. The title owns the identity slot first;
   *  the current chip and the necessary short id stay whole. A grouped official
   *  child never repeats its Workspace path; age/cwd and the status group yield
   *  before the title is cut to a useless prefix. */
  private browseRowLayout(
    row: SessionBrowserRow,
    fact: SessionWorkspaceRowFact,
    grouped: boolean,
    width: number,
    showId: boolean,
    selected: boolean,
    depth: number = 1,
  ): { readonly line: string; readonly titlePrefix: string } {
    const current = row.id === this.options.currentSessionId
    const pinned = fact.pin === 'pinned'
    const scheduled = fact.scheduled
    const marker = selected ? color.primary('> ') : '  '
    // SB-3: an archived row carries the explicit shared marker; it consumes
    // the row's own cells, never the status/current identity reservation.
    const archiveMark = row.archive === 'archived' ? color.textDim('Archived · ') : ''
    const treeIndent = '  '.repeat(Math.max(0, depth))
    const shortId = sanitizedPhysicalLine(shortSessionId(row.id))
    const title = row.title === undefined ? undefined : sanitizedPhysicalLine(row.title)
    const titled = title !== undefined && title.trim() !== ''
    const contentWidth = Math.max(1, width - 2 - visibleWidth(treeIndent) - visibleWidth(archiveMark))
    const age = color.textMuted(formatSessionAge(row.updatedAt))
    const cwd = grouped ? undefined : color.textDim(workspaceKey(row.cwd))
    const baseIdentity = (titled ? visibleWidth(title) : visibleWidth(shortId))
      + (showId && titled ? 2 + visibleWidth(shortId) : 0)
      + (current ? CURRENT_CHIP_CELLS : 0)
      + (pinned ? PINNED_CHIP_CELLS : 0)
    const status = this.browseStatusParts(fact)
    if (status === undefined) {
      const meta = [age, ...(cwd === undefined ? [] : [cwd])].join(color.textMuted(' · '))
      const metaCells = visibleWidth(meta)
      if (metaCells > 0 && baseIdentity + 2 + metaCells <= contentWidth) {
        const identityBudget = contentWidth - 2 - metaCells
        const identity = composeIdentity(title, shortId, identityBudget, { selected, showId, current, pinned, scheduled })
        return {
          line: fit(`${marker}${treeIndent}${archiveMark}${padColumn(identity, identityBudget)}  ${meta}`, width),
          titlePrefix: identityTitlePrefix(title, shortId, identityBudget, current, pinned, scheduled),
        }
      }
      return {
        line: fit(`${marker}${treeIndent}${archiveMark}${composeIdentity(title, shortId, contentWidth, { selected, showId, current, pinned, scheduled })}`, width),
        titlePrefix: identityTitlePrefix(title, shortId, contentWidth, current, pinned, scheduled),
      }
    }
    // The status group is reserved WHOLE at the right edge before the identity
    // is laid out: key status and the state chips outrank the title tail. The
    // title gets the remaining cells (a long title yields), and age/cwd only
    // use cells left after the real identity. A collision id is part of that
    // identity reservation, never an optional afterthought.
    const full = status.secondary === undefined
      ? status.primary
      : `${status.primary}${color.textMuted(' · ')}${status.secondary}`
    const idCells = showId && titled ? 2 + visibleWidth(shortId) : 0
    // Only the current chip is a hard identity reservation. The pinned chip is
    // optional decoration inside the identity and yields before key status.
    const chipCells = current ? CURRENT_CHIP_CELLS : 0
    const minimumTitle = titled ? Math.min(visibleWidth(title), MIN_TITLE_CELLS) : Math.min(visibleWidth(shortId), 1)
    const candidates = [
      full,
      ...(status.compact === undefined || status.compact === full ? [] : [status.compact]),
      ...(status.primary === full ? [] : [status.primary]),
    ]
    const fitsWith = (identityCells: number): string | undefined =>
      candidates.find((text) => visibleWidth(text) + 2 + identityCells <= contentWidth)
    // Prefer a recognisable title, but a key status never disappears merely to
    // keep more title cells: retry with the smallest truthful identity.
    const statusText = fitsWith(idCells + chipCells + minimumTitle)
      ?? fitsWith(idCells + chipCells + 1)
      // Extreme combined current+collision+status grant: preserve the key
      // status/current chip and a readable title; the complete ID remains in
      // the existing F2/Details reading. Disambiguation yields before status.
      ?? fitsWith(chipCells + 1)
    const identityBudget = statusText === undefined
      ? contentWidth
      : Math.max(0, contentWidth - visibleWidth(statusText) - 2)
    let identityCellsBudget = identityBudget
    let tail = ''
    const identityFull = composeIdentity(title, shortId, identityBudget, { selected, showId, current, pinned, scheduled })
    let room = identityBudget - visibleWidth(identityFull)
    for (const factText of [age, ...(cwd === undefined ? [] : [cwd])]) {
      const cost = 3 + visibleWidth(factText)
      if (cost > room) continue
      tail = `${tail}${color.textMuted(' · ')}${factText}`
      room -= cost
    }
    identityCellsBudget = Math.max(0, identityBudget - visibleWidth(tail))
    const identity = composeIdentity(title, shortId, identityCellsBudget, { selected, showId, current, pinned, scheduled })
    const left = `${identity}${tail}`
    return {
      line: fit(`${marker}${treeIndent}${archiveMark}${padColumn(left, identityBudget)}${statusText === undefined ? '' : `  ${statusText}`}`, width),
      titlePrefix: identityTitlePrefix(title, shortId, identityCellsBudget, current, pinned, scheduled),
    }
  }

  private browseRowLine(row: SessionBrowserRow, fact: SessionWorkspaceRowFact, grouped: boolean, selected: boolean, width: number, depth = 1): string {
    return this.browseRowLayout(row, fact, grouped, width, this.browseIdentityIds.has(row.id), selected, depth).line
  }

  /** Compose ONE Search result row with the SAME title-first identity. The
   *  accepted Host source word and a bounded excerpt stay real facts; the
   *  excerpt yields whole before identity/source. */
  private searchRowLayout(
    result: SessionBrowserSearchResult,
    selected: boolean,
    width: number,
    showId: boolean,
  ): { readonly line: string; readonly titlePrefix: string } {
    const row = result.row
    const current = row.id === this.options.currentSessionId
    const pinned = this.frameView().rowsById.get(row.id)?.pin === 'pinned'
    const scheduled = this.frameView().rowsById.get(row.id)?.scheduled === true
    const marker = selected ? color.primary('> ') : '  '
    const archiveMark = row.archive === 'archived' ? color.textDim('Archived · ') : ''
    const shortId = sanitizedPhysicalLine(shortSessionId(row.id))
    const title = row.title === undefined ? undefined : sanitizedPhysicalLine(row.title)
    const titled = title !== undefined && title.trim() !== ''
    const contentWidth = Math.max(1, width - 2 - visibleWidth(archiveMark))
    const source = result.source
    const idCells = showId && titled ? 2 + visibleWidth(shortId) : 0
    // The pinned chip is optional; source/title/ID outrank it.
    const chipCells = current ? CURRENT_CHIP_CELLS : 0
    const minimumTitle = titled ? 1 : Math.min(visibleWidth(shortId), 1)
    const fixedIdentity = idCells + chipCells + minimumTitle
    const sourcePrefix = `  ${color.textDim(source)}`
    const sourceCells = visibleWidth(sourcePrefix)
    // The source word is a required accepted fact; a long title/excerpt yields
    // before it. Only an actual extreme-width impossibility drops the source.
    if (sourceCells + fixedIdentity > contentWidth) {
      return {
        line: fit(`${marker}${archiveMark}${composeIdentity(title, shortId, contentWidth, { selected, showId, current, pinned, scheduled })}`, width),
        titlePrefix: identityTitlePrefix(title, shortId, contentWidth, current, pinned, scheduled),
      }
    }
    if (result.snippet === undefined) {
      // Metadata-only Search never reserves a nonexistent excerpt. The source
      // word is whole; age/cwd use only cells left after the real identity.
      const identityBudget = contentWidth - sourceCells
      const identity = composeIdentity(title, shortId, identityBudget, { selected, showId, current, pinned, scheduled })
      const titlePrefix = identityTitlePrefix(title, shortId, identityBudget, current, pinned, scheduled)
      const meta = [color.textMuted(formatSessionAge(row.updatedAt))]
      if (row.cwd !== undefined) meta.push(color.textDim(workspaceKey(row.cwd)))
      let extra = ''
      let room = identityBudget - visibleWidth(identity)
      for (const factText of meta) {
        const cost = 3 + visibleWidth(factText)
        if (cost > room) continue
        extra += `${color.textMuted(' · ')}${factText}`
        room -= cost
      }
      return {
        line: fit(`${marker}${archiveMark}${identity}${sourcePrefix}${extra}`, width),
        titlePrefix,
      }
    }
    // Content Search reserves a readable excerpt when the row has room, but
    // never at the cost of the source or the necessary collision id.
    const rawSnippet = result.snippet
    const excerptReserve = 8
    const canReserveExcerpt = contentWidth >= sourceCells + fixedIdentity + 1 + 3 + excerptReserve
    const identityBudget = contentWidth - sourceCells - (canReserveExcerpt ? 3 + excerptReserve : 0)
    const identity = composeIdentity(title, shortId, identityBudget, { selected, showId, current, pinned, scheduled })
    const titlePrefix = identityTitlePrefix(title, shortId, identityBudget, current, pinned, scheduled)
    const excerptBudget = Math.max(0, contentWidth - sourceCells - visibleWidth(identity) - 3)
    const excerpt = excerptBudget >= 3
      ? formatHighlightedSearchExcerpt(
          rawSnippet,
          result.highlights,
          excerptBudget,
          color.textMuted,
          color.searchMatch,
        )
      : ''
    let line = `${marker}${archiveMark}${identity}${sourcePrefix}`
    if (excerpt !== '') line += `${color.textMuted(' · ')}${excerpt}`
    return { line: fit(line, width), titlePrefix }
  }

  private searchRowLine(result: SessionBrowserSearchResult, selected: boolean, width: number): string {
    return this.searchRowLayout(result, selected, width, this.searchIdentityIds.has(result.row.id)).line
  }

  /** The ONE status projection shared by every mode. Never a fabricated
   *  Session, never a false "no persisted sessions" claim and never a stale
   *  freshness claim. */
  private renderStatusLines(width: number): string[] {
    const lines: string[] = []
    const snapshot = this.snapshot
    /** Raw projected status texts painted by THIS frame (dedupe key). */
    const paintedStatuses = new Set<string>()
    const push = (text: string, kind: 'muted' | 'error' = 'muted'): void => {
      // A Host/extension notice is arbitrary bytes: it must cross the SAME
      // one-physical-row projection the title/cwd/snippet do before it paints.
      const line = sanitizedPhysicalLine(text)
      paintedStatuses.add(line)
      lines.push(kind === 'error'
        ? color.error(truncateToWidth(line, width, '…', false))
        : color.textMuted(truncateToWidth(line, width, '…', false)))
    }
    if (snapshot.resumePending) push('Opening session…')
    if (this.newSessionPending !== undefined) push('Starting session…')
    if (this.statusMessage !== undefined) push(this.statusMessage)
    if (snapshot.listState === 'error') {
      // A real roster failure keeps its diagnostic reason even in Search; the
      // search pane states the one non-interactive "session list unavailable"
      // fact. Routine loading/unavailable/empty are owned by the Search empty
      // state below, so they are never duplicated as a second status row.
      push(`session listing failed: ${sanitizedPhysicalLine(snapshot.listError ?? 'unknown error')}`, 'error')
    } else if (!this.searchMode && snapshot.listState === 'unavailable') {
      push('session persistence unavailable')
    } else if (!this.searchMode && snapshot.listState === 'empty') {
      // An empty roster is a KNOWN empty browse corpus. Under Only it may
      // claim `No archived sessions` only when the Workspace baseline proves
      // the archive set; an unknown/unproven view never claims empty.
      if (snapshot.archiveFilter === 'only') {
        push(snapshot.workspace !== undefined && this.workspaces.proven
          ? 'No archived sessions'
          : SESSION_ARCHIVE_STATE_UNKNOWN_NOTICE)
      } else {
        push('No readable sessions')
      }
    } else if (!this.searchMode && snapshot.listState === 'ready' && this.visibleSessionCount() === 0) {
      // ONLY a proven archive view may claim there are no archived Sessions.
      // Under Only an unknown/invalidated view also has zero visible rows (it
      // cannot prove any row archived), so it states the unprovable fact.
      if (snapshot.archiveFilter === 'only'
        && (snapshot.workspace === undefined || !this.workspaces.proven)) {
        push(SESSION_ARCHIVE_STATE_UNKNOWN_NOTICE)
      } else {
        push(snapshot.archiveFilter === 'only' ? 'No archived sessions' : 'No visible sessions')
      }
    } else if (!this.searchMode && snapshot.listState === 'loading') {
      push('Loading sessions…')
    }
    if (snapshot.refreshError !== undefined) {
      push(`session list refresh failed: ${sanitizedPhysicalLine(snapshot.refreshError)}`)
    }
    if (this.activityError !== undefined) {
      push(`Activity unavailable: ${sanitizedPhysicalLine(this.activityError)}`)
    }
    if (this.workspaceError !== undefined) push(this.workspaceError)
    if (this.searchMode && (snapshot.searchState === 'error' || snapshot.searchError !== undefined)) {
      // Routine loading/unavailable/hasMore health belongs to the fixed Search
      // context row above the body; only a real failure keeps a diagnostic row.
      push(sessionBrowserErrorNotice('search', snapshot.searchError ?? 'unknown error'), 'error')
    }
    if (snapshot.projectionError !== undefined) {
      push(sessionBrowserErrorNotice('projection', snapshot.projectionError))
    }
    // The app's ONE transient notice (a failed/indeterminate interactive switch,
    // a clipboard or settings notice). It is painted LAST and only when the
    // same fact is not already an above status line: one visible exit per fact
    // in this frame, never a global notice plus a panel duplicate.
    const notice = this.host.notice()
    if (notice !== undefined && !paintedStatuses.has(sanitizedPhysicalLine(notice.text))) {
      push(notice.text, notice.kind === 'error' ? 'error' : 'muted')
    }
    return lines
  }

  /** Paint the ONE physical Action Bar from the shared layout. Hit geometry is
   *  the UNPAINTED `layoutActionBarRow` span (half-open), converted to this
   *  panel's inclusive `xEnd`; separators, padding and a truncated row are
   *  always inert. Returned regions carry the synthetic row 0; each `render()`
   *  branch remaps them to the row really painted. */
  private renderActionBar(width: number): { readonly line: string; readonly regions: readonly HitRegion[] } {
    const segments = this.actionBarSegments()
    const layout = segments.length === 0 ? undefined : layoutActionBarRow(segments, width)
    if (this.focus === 'rename') {
      this.renameSavePainted = layout !== undefined && !layout.truncated
        && layout.spans.some(span => segments[span.inputIndex]?.action === 'rename-save')
    } else {
      this.renameSavePainted = false
    }
    if (layout === undefined) {
      return { line: color.textMuted(renderActionBarRow(segments, width)), regions: [] }
    }
    // One surviving segment that still cannot fit is truncated with the
    // ellipsis and yields NO span: it is a fact, never a target.
    if (layout.truncated) return { line: color.textMuted(layout.text), regions: [] }
    const parts: string[] = []
    const regions: HitRegion[] = []
    layout.spans.forEach((span, index) => {
      if (index > 0) parts.push(color.textMuted(ACTION_BAR_SEPARATOR))
      const segment = segments[span.inputIndex]!
      if (segment.action === undefined) {
        parts.push(color.textMuted(span.text))
        return
      }
      parts.push(paintActionSpan(span.text, segment.ink))
      regions.push({
        kind: 'bar-action',
        action: segment.action,
        ...(segment.targetId === undefined ? {} : { id: segment.targetId }),
        xStart: span.startCol,
        xEnd: span.endCol - 1,
        line: 0,
      })
    })
    const line = parts.join('')
    // Colours never change the visible width; pad to the historical row width
    // so `visibleWidth(line)` is the UNPAINTED layout width (≤ width).
    const padding = visibleWidth(layout.text) - visibleWidth(line)
    return { line: padding > 0 ? `${line}${' '.repeat(padding)}` : line, regions }
  }

  /** The ONE current Enter verb of the selected typed row. A row whose body
   *  click already runs the action keeps its historical keyboard-only hint
   *  (`Enter New session`) in the bar instead of a second button-style
   *  affordance; folder/session rows are the ones the bar may execute. */
  private enterAction(row: PiTuiWorkspaceTreeRow): {
    readonly text: string
    readonly short: string
    readonly hint: string
  } {
    switch (row.kind) {
      case 'folder':
        if (this.chooserMode() && this.options.currentSessionId === undefined && this.workspaces.byId.has(row.workspaceId)) {
          return { text: 'Choose [Enter]', short: 'Choose', hint: 'Enter Choose workspace' }
        }
        return row.expanded
          ? { text: 'Collapse [Enter]', short: 'Collapse', hint: 'Enter Collapse' }
          : { text: 'Expand [Enter]', short: 'Expand', hint: 'Enter Expand' }
      case 'newSession':
        return { text: 'Enter New session', short: 'New', hint: 'Enter New session' }
      case 'addDirectory':
        return { text: 'Enter Add directory', short: 'Add', hint: 'Enter Add directory' }
      case 'showMore':
        return { text: 'Enter More sessions', short: 'More', hint: 'Enter More sessions' }
      case 'session':
        return row.sessionId === this.options.currentSessionId
          ? { text: 'Return [Enter]', short: 'Return', hint: 'Enter Return' }
          : { text: 'Open [Enter]', short: 'Open', hint: 'Enter Open' }
    }
  }

  private actionBarSegments(): SessionBarSegment[] {
    if (this.focus === 'folder-env') {
      const page = this.folderEnvPage
      if (page === undefined) return []
      if (page.busy) return [{ text: 'Saving folders…', priority: 9, short: 'Saving' }]
      const segments: SessionBarSegment[] = []
      const selectedResource = page.selectedIndex < page.draftResources.length
        ? page.draftResources[page.selectedIndex]
        : undefined
      if (selectedResource !== undefined && page.selectedIndex > 0
        && !page.unavailablePaths.has(selectedResource.path)) {
        segments.push({
          text: 'Make main [M]',
          priority: 6,
          short: 'Main',
          action: 'folder-env-make-main',
          ink: 'secondary',
        })
      }
      if (selectedResource !== undefined && page.draftResources.length > 1) {
        segments.push({
          text: 'Remove [X]',
          priority: 6,
          short: 'Remove',
          action: 'folder-env-remove',
          ink: 'secondary',
        })
      }
      segments.push({ text: 'Add [A]', priority: 7, short: 'Add', action: 'folder-env-add', ink: 'secondary' })
      if (!sameResources(page.draftResources, page.baselineResources)) {
        segments.push({ text: 'Save [S]', priority: 8, short: 'Save', action: 'folder-env-save', ink: 'primary' })
      }
      segments.push({ text: 'Back [Esc]', priority: 9, short: 'Back', action: 'folder-env-back', ink: 'secondary' })
      return segments
    }
    if (this.focus === 'actions' || this.focus === 'view') {
      const folderPage = this.focus === 'actions' ? this.folderActionsPage : undefined
      if (folderPage !== undefined) {
        if (folderPage.busy) {
          return [{ text: folderPage.pending === 'move-up' ? 'Moving up…'
            : folderPage.pending === 'move-down' ? 'Moving down…' : 'Working…', priority: 9, short: 'Working' }]
        }
        const segments: SessionBarSegment[] = []
        if (this.lastPaintedFolderActionItems.length > 0) {
          segments.push({ text: 'Select [Enter]', priority: 7, short: 'Select', action: 'page-select', ink: 'primary' })
        }
        segments.push({ text: 'Back [Esc]', priority: 9, short: 'Back', action: 'page-back', ink: 'secondary' })
        return segments
      }
      const page = this.focus === 'actions' ? this.actionsPage : this.viewPage
      if (page === undefined) return []
      const busy = this.focus === 'actions' && this.actionsPage?.busy === true
      if (busy && this.actionsPage !== undefined) {
        return [{ text: this.actionPendingLabel(this.actionsPage), priority: 9, short: 'Working' }]
      }
      const rowsPainted = this.focus === 'actions'
        ? this.lastPaintedActionItems.length > 0
        : this.lastPaintedViewOptions.length > 0
      const segments: SessionBarSegment[] = []
      if (rowsPainted) {
        segments.push({ text: 'Select [Enter]', priority: 7, short: 'Select', action: 'page-select', ink: 'primary' })
      }
      segments.push({ text: 'Back [Esc]', priority: 9, short: 'Back', action: 'page-back', ink: 'secondary' })
      return segments
    }
    if (this.focus === 'rename') {
      const page = this.renamePage
      if (page === undefined) return []
      // ONE editor bar for both tags: Save exists only when the input really
      // painted; only the busy label names the verb.
      if (this.renameSubmitting) {
        return [{ text: page.kind === 'folder' ? 'Renaming workspace…' : 'Saving title…', priority: 9, short: 'Saving' }]
      }
      const segments: SessionBarSegment[] = []
      if (this.renameInputPainted) {
        segments.push({ text: 'Save [Enter]', priority: 7, short: 'Save', action: 'rename-save', ink: 'primary' })
      }
      segments.push({ text: 'Cancel [Esc]', priority: 9, short: 'Cancel', action: 'rename-cancel', ink: 'secondary' })
      return segments
    }
    if (this.focus === 'confirm') {
      const folderConfirm = this.folderConfirmPage
      if (folderConfirm !== undefined) {
        if (folderConfirm.busy) {
          return [{ text: folderConfirm.kind === 'archive-all' ? 'Archiving all sessions…' : 'Removing registration…', priority: 9, short: 'Working' }]
        }
        const segments: SessionBarSegment[] = []
        if (this.lastPaintedFolderConfirm) {
          segments.push({ text: 'Select [Enter]', priority: 7, short: 'Select', action: 'confirm-select', ink: 'primary' })
        }
        segments.push({ text: 'Cancel [Esc]', priority: 9, short: 'Cancel', action: 'confirm-cancel', ink: 'secondary' })
        return segments
      }
      const page = this.confirmPage
      if (page === undefined) return []
      if (page.busy) return [{ text: 'Requesting stop and archive…', priority: 9, short: 'Working' }]
      const segments: SessionBarSegment[] = []
      if (this.lastPaintedConfirmStop) {
        segments.push({ text: 'Select [Enter]', priority: 7, short: 'Select', action: 'confirm-select', ink: 'primary' })
      }
      if (this.lastPaintedConfirmCancel) {
        segments.push({ text: 'Cancel [Esc]', priority: 9, short: 'Cancel', action: 'confirm-cancel', ink: 'secondary' })
      }
      return segments
    }
    if (this.directoryEntryActive) {
      if (this.directorySubmitting) return [{ text: 'Verifying directory…', priority: 9, short: 'Verifying' }]
      const candidatesPainted = this.paintedDirectorySuggestionPaths.length
      const segments: SessionBarSegment[] = []
      const verifyText = this.directoryChooserTarget === 'folder-env' ? 'Add [Enter]' : 'Verify [Enter]'
      const verifyShort = this.directoryChooserTarget === 'folder-env' ? 'Add' : 'Verify'
      if (candidatesPainted > 0) {
        // Keyboard-only hints: the candidate rows already own the click and
        // Tab/arrows are not pointer actions.
        segments.push({ text: 'Tab Complete', priority: 6, short: 'Tab' })
        if (candidatesPainted > 1) segments.push({ text: '↑↓ Choose', priority: 5, short: '↑↓' })
        if (this.directoryEditorPainted) {
          segments.push({ text: verifyText, priority: 7, short: verifyShort, action: 'verify', ink: 'primary' })
        }
        // The first Esc step this frame really promises: fold the suggestions
        // (the same ladder the key follows).
        segments.push({ text: 'Hide suggestions [Esc]', priority: 9, short: 'Hide', action: 'cancel', ink: 'secondary' })
        return segments
      }
      if (this.directoryEditorPainted) {
        segments.push({ text: verifyText, priority: 7, short: verifyShort, action: 'verify', ink: 'primary' })
      }
      segments.push({ text: 'Cancel [Esc]', priority: 9, short: 'Cancel', action: 'cancel', ink: 'secondary' })
      return segments
    }
    if (this.focus === 'inspector') {
      // The full-width Inspector keeps the ONE real Back verb and advertises
      // scroll keys only when it really painted its reading body.
      const segments: SessionBarSegment[] = []
      if (this.inspectorScrollPainted) {
        segments.push({ text: 'Up/Down scroll', priority: 6, short: 'Scroll' })
        segments.push({ text: 'PgUp/PgDn page', priority: 5, short: 'Page' })
      }
      segments.push({ text: 'Back [Esc]', priority: 9, short: 'Back', action: 'close', ink: 'secondary' })
      return segments
    }
    if (this.focus === 'reader') {
      // Reader Enter is not an action. Only ready content advertises its
      // scroll keys; every Reader state keeps the ONE real Back verb.
      const segments: SessionBarSegment[] = []
      if (this.reader?.state.kind === 'ready') {
        segments.push({ text: 'Up/Down scroll', priority: 6, short: 'Scroll' })
        segments.push({ text: 'PgUp/PgDn page', priority: 5, short: 'Page' })
      }
      segments.push({ text: 'Back [Esc]', priority: 9, short: 'Back', action: 'close', ink: 'secondary' })
      return segments
    }
    if (this.focus === 'search-results') {
      if (this.searchMoreSelected) {
        const segments: SessionBarSegment[] = []
        if (this.lastPaintedSearchMore) {
          segments.push({ text: 'Load more [Enter]', priority: 8, short: 'Load more', action: 'search-load-more', ink: 'primary' })
        }
        segments.push({ text: 'Back [Esc]', priority: 9, short: 'Back', action: 'close', ink: 'secondary' })
        return segments
      }
      const painted = new Set(this.lastPaintedResultIds)
      const selectedPainted = this.selectedSearchSessionId !== undefined && painted.has(this.selectedSearchSessionId)
      const segments: SessionBarSegment[] = []
      const sessionManagement = selectedPainted && this.canManageSessions()
      if (painted.size >= 2 && !sessionManagement) segments.push({ text: 'Up/Down move', priority: 6, short: 'Move' })
      if (selectedPainted && !this.snapshot.resumePending) {
        // The second Enter on a result is the one explicit resume; on the
        // Session this Browser was opened from it returns instead.
        const resultArchive = this.snapshot.searchResults.find(result => result.row.id === this.selectedSearchSessionId)?.row.archive ?? 'current'
        if (resultArchive === 'archived') {
          if (this.host.onUnarchiveSession !== undefined && this.unarchivePending === undefined) {
            segments.push({ text: 'Unarchive [Enter]', priority: 8, short: 'Unarchive', action: 'unarchive', ink: 'primary', targetId: this.selectedSearchSessionId })
          }
        } else if (resultArchive === 'current' && this.selectedSearchSessionId === this.options.currentSessionId) {
          segments.push({ text: 'Return [Enter]', priority: 8, short: 'Return', action: 'open', ink: 'secondary', targetId: this.selectedSearchSessionId })
        } else if (resultArchive === 'current') {
          segments.push({ text: 'Open [Enter]', priority: 8, short: 'Open', action: 'open', ink: 'primary', targetId: this.selectedSearchSessionId })
        }
        segments.push({ text: 'Read [Space]', priority: 8, short: 'Read', action: 'peek', ink: 'secondary', targetId: this.selectedSearchSessionId })
        if (!this.chooserMode()) {
          segments.push({ text: `Inspect [${SESSION_WORKSPACE_CHORDS.inspect.label}]`, priority: 8, short: `Inspect [${SESSION_WORKSPACE_CHORDS.inspect.label}]`, action: 'inspect', ink: 'secondary', targetId: this.selectedSearchSessionId })
        }
        if (this.canManageSessions()) {
          segments.push({ text: `Actions [${SESSION_WORKSPACE_CHORDS.actions.label}]`, priority: 8, short: 'Actions', action: 'actions', ink: 'secondary', targetId: this.selectedSearchSessionId })
        }
      }
      segments.push({ text: 'Back [Esc]', priority: 9, short: 'Back', action: 'close', ink: 'secondary' })
      return segments
    }
    if (this.focus === 'search') {
      const segments: SessionBarSegment[] = []
      if (this.snapshot.searchResults.length > 0) {
        segments.push({ text: 'Results [Enter]', priority: 5, short: 'Results', action: 'results', ink: 'primary' })
      }
      segments.push({ text: 'Back [Esc]', priority: 9, short: 'Back', action: 'close', ink: 'secondary' })
      return segments
    }
    if (this.newSessionPending !== undefined) {
      return [
        { text: 'Starting session…', priority: 9, short: 'Starting' },
        { text: '/ search', priority: 5, short: '/' },
        { text: 'Close [Esc]', priority: 9, short: 'Esc', action: 'close', ink: 'secondary' },
      ]
    }
    // Browse: advertise ONLY what the painted frame can really execute.
    const painted = new Set(this.lastPaintedTreeIds)
    const paintedRows = this.treeRowsCache.filter(row => painted.has(row.id))
    const selected = this.selectedBrowseRow()
    const selectedPainted = selected !== undefined && painted.has(selected.id)
    const paintedFolders = paintedRows.filter(row => row.kind === 'folder').length
    const folderCount = this.treeRowsCache.filter(row => row.kind === 'folder').length
    const sessionManagement = selected?.kind === 'session' && selectedPainted && this.canManageSessions()
    const segments: SessionBarSegment[] = []
    if (paintedFolders > 0 && folderCount >= 2) {
      segments.push({ text: `${SESSION_WORKSPACE_CHORDS.folderCycle.label} Workspace`, priority: 3, short: 'Tab' })
    }
    if (paintedRows.length >= 2 && !sessionManagement) segments.push({ text: 'Up/Down move', priority: 6, short: 'Move' })
    if (selected !== undefined && selectedPainted
      && !(selected.kind === 'session' && this.snapshot.resumePending)) {
      const selectedArchive = selected.kind === 'session'
        ? this.frameView().rowsById.get(selected.sessionId)?.archive ?? 'current'
        : undefined
      if (selected.kind === 'session') {
        const targetId = selected.sessionId
        if (selectedArchive === 'archived') {
          // The archived row's Enter verb is the explicit Unarchive, never a
          // painted Open/Return that the admission would always refuse — even
          // when the row is the actual current Session.
          if (this.host.onUnarchiveSession !== undefined && this.unarchivePending === undefined) {
            segments.push({ text: 'Unarchive [Enter]', priority: 8, short: 'Unarchive', action: 'unarchive', ink: 'primary', targetId })
          }
        } else if (selectedArchive === 'current' && targetId === this.options.currentSessionId) {
          // Enter on the opened Session returns to it. The bar advertises that
          // real action (secondary navigation ink) and keeps the read-only
          // Reader plus the SAME read-only Inspector page.
          const enter = this.enterAction(selected)
          segments.push({ text: enter.text, priority: 8, short: enter.short, action: 'activate-row', ink: 'secondary', targetId })
        } else if (selectedArchive === 'current') {
          const enter = this.enterAction(selected)
          segments.push({ text: enter.text, priority: 8, short: enter.short, action: 'activate-row', ink: 'primary', targetId })
        }
        // Every admitted Session row keeps the read-only secondary entries,
        // independent of which primary (if any) its archive fact permits.
        segments.push({ text: 'Read [Space]', priority: 8, short: 'Read', action: 'peek', ink: 'secondary', targetId })
        if (!this.chooserMode()) {
          segments.push({ text: `Inspect [${SESSION_WORKSPACE_CHORDS.inspect.label}]`, priority: 8, short: `Inspect [${SESSION_WORKSPACE_CHORDS.inspect.label}]`, action: 'inspect', ink: 'secondary', targetId })
        }
        if (this.canManageSessions()) {
          segments.push({ text: `Actions [${SESSION_WORKSPACE_CHORDS.actions.label}]`, priority: 8, short: 'Actions', action: 'actions', ink: 'secondary', targetId })
        }
      } else if (selected.kind === 'folder') {
        const enter = this.enterAction(selected)
        segments.push({ text: enter.text, priority: 7, short: enter.short, action: 'activate-row', ink: 'primary', targetId: selected.id })
        // SB-5: a painted official Folder offers its Actions entry only while
        // this composition really installed a registration verb.
        if (this.workspaces.proven && this.workspaces.byId.has(selected.workspaceId)
          && (this.host.onRenameWorkspace !== undefined || this.host.onMoveWorkspace !== undefined
            || this.host.onArchiveAllWorkspaceSessions !== undefined || this.host.onRemoveWorkspace !== undefined
            || this.host.onUpdateWorkspaceEnvironment !== undefined)) {
          segments.push({ text: `Actions [${SESSION_WORKSPACE_CHORDS.actions.label}]`, priority: 8, short: 'Actions', action: 'actions', ink: 'secondary', targetId: selected.id })
        }
      } else {
        // New / Add / More: the painted ROOT ROW already runs that explicit
        // action, so the bar keeps only its historical keyboard hint (key-first
        // syntax, never a button-style affordance) and registers no second
        // intent for the same action (§8.2).
        const enter = this.enterAction(selected)
        segments.push({ text: enter.hint, priority: 7, short: enter.short })
      }
    }
    if (!sessionManagement) segments.push({ text: '/ search', priority: 5, short: '/' })
    segments.push({ text: 'Close [Esc]', priority: 9, short: 'Close', action: 'close', ink: 'secondary' })
    return segments
  }
}
