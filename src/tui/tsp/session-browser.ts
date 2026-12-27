/** The internal native TSP Session Browser: read-only panel state and admission. */
import { View, span, ui, type Key, type Node, type ScrollTo, type TspEvent } from '@stencil-hq/tern'
import type { InputProps, PickerAction, PickerGroup, PickerItem, PickerProps } from '@stencil-hq/tern'
import {
  SESSION_BROWSER_VIEW_OPTIONS,
  classifySessionBrowserRow,
  currentSessionBrowserViewOptionIds,
  sessionBrowserViewOptionLabel,
  type SessionBrowserAnswerEligibility,
  type SessionBrowserArchiveFact,
  type SessionBrowserArchiveFilter,
  type SessionBrowserGroupMode,
  type SessionBrowserPanelHandle,
  type SessionBrowserPanelRequest,
  type SessionBrowserPresentation,
  type SessionBrowserReadSnapshot,
  type SessionBrowserRow,
  type SessionBrowserSearchResult,
  type SessionBrowserSortMode,
  type SessionBrowserViewOption,
  type SessionBrowserViewOptionId,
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
import type { SessionArchiveActivity } from '../../runtime/session-archive-mutation-port.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { sanitizeSessionSearchInput } from '../../domain/session/browser.ts'
import {
  buildSessionWorkspaceView,
  visibleWorkspaceBrowserRows,
  workspaceDefaultExpanded,
  workspaceRowStatusLabel,
  type SessionWorkspacePin,
  type SessionWorkspaceRowFact,
  type WorkspaceBrowserRow,
} from '../presentation/session-workspace-view.ts'
import {
  buildSessionInspectorView,
  type SessionInspectorGroup,
  type SessionInspectorView,
} from '../presentation/session-inspector-view.ts'
import { formatSessionAge, sanitizeTerminalText, shortSessionId, workspaceKey } from '../pickers/sessions.ts'
import { SESSION_WORKSPACE_CHORDS, matchesKeyId } from '../keybindings/hints.ts'

const DETAILS_BODY_KEY_PREFIX = 'session-browser-details-body-'

type BrowserPage = 'browse' | 'details' | 'actions' | 'view' | 'confirm' | 'rename'
type BrowserZone = 'list' | 'footer'

/** The shared eight-candidate View Options table, grouped into three native
 *  headers; the SAME table the PiTUI page consumes. */
const VIEW_OPTION_COUNT = SESSION_BROWSER_VIEW_OPTIONS.length
const VIEW_OPTION_INDEX = new Map(SESSION_BROWSER_VIEW_OPTIONS.map((option, index) => [option.id, index] as const))

/** The exact non-default view name the Browse identity carries. */
function archiveFilterLabel(filter: SessionBrowserArchiveFilter | undefined): string | undefined {
  return filter === 'only' ? 'Archived only' : filter === 'show' ? 'Archived shown' : undefined
}

/** One footer slot. `close` stays un-tokened like the PiTUI panel; every
 *  page/primary slot carries the frame revision that painted it. */
type FooterBase =
  | 'close'
  | 'actions'
  | 'resume'
  | 'unarchive'
  | 'new-session'
  | 'use-directory'
  | 'confirm-directory'
  | 'back'
  | 'select'

/** The same-layer Actions menu items. Only navigation/read-only items may be
 *  opened by a row activation; every operation needs the explicit `Select`. */
type ActionMenuItem = 'details' | 'copy' | 'archive' | 'unarchive' | 'pin' | 'unpin' | 'rename' | 'fork' | 'use-directory' | 'new-session' | 'view' | 'add-directory' | 'rename-workspace' | 'move-up' | 'move-down' | 'archive-all-workspace' | 'remove-workspace'
const NAVIGATION_MENU_ITEMS: ReadonlySet<ActionMenuItem> = new Set<ActionMenuItem>(['details', 'view', 'add-directory'])

/** The exact painted row an Actions page was opened for. `viewRevision` is the
 *  SAME `snapshot.workspace.revision` the PiTUI panel captures: a newer accepted
 *  view makes the gesture stale before any dispatch. `pin` is the SAME proven
 *  pin fact the row painted; an unknown fact offers no pin verb. */
interface SessionMenuTarget {
  readonly sessionId?: string
  readonly title?: string
  readonly archive: SessionBrowserArchiveFact
  readonly pin: SessionWorkspacePin
  readonly formatStatus?: 'current' | 'migration-required'
  readonly origin?: 'list' | 'search-results'
  /** SB-5: the official registered Folder of a Workspace gesture. It is a
   *  Host Workspace id and never shares a page with a Session target. */
  readonly folderWorkspaceId?: string
  readonly folderPath?: string
  readonly folderPromoted?: boolean
  readonly viewRevision: number
}

interface ActionsPage {
  target: SessionMenuTarget
  /** The verb list this page was last projected with (commit admission and
   *  index bookkeeping); the VIEW always re-derives from the current facts. */
  items: readonly ActionMenuItem[]
  /** The verb the user selected — its IDENTITY. The SDK highlight index is
   *  derived from it on every frame, and a commit re-proves that this very verb
   *  is still offered by the current projection: an external accepted order can
   *  never remap the selection onto the verb that took its row. */
  selected: ActionMenuItem | undefined
  busy: boolean
  /** The ONE verb whose real request is in flight (busy presentation only). */
  pending: ActionMenuItem | undefined
  /** The Move decision each painted row carried when THIS page was derived
   *  (the crossed Folder + the official anchor). A gesture commits the painted
   *  decision; the shared dispatch cut re-proves it. */
  moveDecisions: Partial<Record<WorkspaceMoveDirection, { readonly beforeWorkspaceId: string | undefined; readonly crossesWorkspaceId: string }>>
  /** The follow-only wait of the ONE Move this page owns (its official write
   *  is ACKed, its accepted order has not landed). It lives and dies with THIS
   *  page: retiring the page ends the wait, so a new page never inherits it and
   *  an old follow never touches a new page. */
  follow: { readonly abandon: () => void } | undefined
}

interface ViewPage {
  index: number
}

interface ConfirmPage {
  readonly sessionId: string
  readonly title: string | undefined
  readonly viewRevision: number
  readonly activity: readonly SessionArchiveActivity[]
  index: 0 | 1
  busy: boolean
}

/** SB-5: the same-layer danger confirmation of ONE official Folder (Remove
 *  registration or Archive all sessions). Cancel is the initial choice. */
interface FolderConfirmPage {
  readonly kind: 'remove' | 'archive-all'
  readonly workspaceId: string
  readonly title: string
  readonly path: string
  readonly viewRevision: number
  index: 0 | 1
  busy: boolean
}

type BrowserIntent =
  | { readonly kind: 'directory-edit'; readonly text: string; readonly cursor: number }
  | { readonly kind: 'directory-submit' }
  | { readonly kind: 'directory-cancel' }
  | { readonly kind: 'close' }
  | { readonly kind: 'browse-workspace'; readonly workspaceId: string; readonly toggle: boolean }
  | { readonly kind: 'browse-more'; readonly workspaceId: string; readonly reveal: boolean }
  | { readonly kind: 'workspace-toggle'; readonly workspaceId: string }
  | { readonly kind: 'browse-row'; readonly sessionId: string }
  | { readonly kind: 'resume'; readonly sessionId: string; readonly source: 'enter' | 'activate' | 'footer' }
  | { readonly kind: 'use-directory'; readonly workspaceId: string }
  | { readonly kind: 'new-session' }
  | { readonly kind: 'add-directory' }
  | { readonly kind: 'details' }
  | { readonly kind: 'back' }
  | { readonly kind: 'reader-scroll'; readonly step: ScrollTo }
  | { readonly kind: 'query'; readonly query: string; readonly cursor: number }
  | { readonly kind: 'zone'; readonly zone: BrowserZone }
  | { readonly kind: 'footer-focus'; readonly delta: -1 | 1 }
  | { readonly kind: 'footer-activate' }
  | { readonly kind: 'open-actions' }
  | { readonly kind: 'open-view' }
  | { readonly kind: 'menu-highlight'; readonly index: number }
  | { readonly kind: 'menu-activate'; readonly index: number }
  | { readonly kind: 'menu-commit'; readonly index: number }
  | { readonly kind: 'menu-back' }
  | { readonly kind: 'rename-edit'; readonly title: string; readonly cursor: number }
  | { readonly kind: 'rename-save' }
  | { readonly kind: 'rename-cancel' }
  | { readonly kind: 'confirm-focus'; readonly index: 0 | 1 }
  | { readonly kind: 'confirm-cancel' }
  | { readonly kind: 'confirm-stop' }

interface SessionBrowserPanel {
  readonly serial: number
  readonly request: SessionBrowserPanelRequest
  nextCreateWorkspaceId: string | undefined
  revision: number
  disposed: boolean
  page: BrowserPage
  zone: BrowserZone
  footerFocus: FooterBase
  /** The page-visit identity of the Actions/View/Confirm page: a node/action id
   *  minted for an earlier visit can never address a later one. */
  pageVisit: number
  selected: string | undefined
  selectedItem: string | undefined
  query: string
  cursor: number
  queryEdited: boolean
  initialQueryApplied: boolean
  readerEpoch: number
  snapshot: SessionBrowserReadSnapshot
  previousBrowse: { readonly selected: string | undefined; readonly selectedItem: string | undefined } | undefined
  directoryEntry: boolean
  directoryPath: string
  directoryCursor: number
  directorySubmitting: boolean
  /** The footer Unarchive dispatch latch: the exact Session whose mutation is
   *  in flight. A second gesture for that Session is a second mutation. */
  unarchivePending: string | undefined
  /** SB-4B: the raw selected title buffer of the same-layer editor. */
  renameTitle: string
  renameCursor: number
  renameSubmitting: boolean
  renameIntent: SessionRenameIntent | undefined
  actionsPage: ActionsPage | undefined
  viewPage: ViewPage | undefined
  confirmPage: ConfirmPage | undefined
  /** SB-5: the official Move write is ACKed but its follow has not landed. The
   *  menu is not busy (Back/Close is legal); a second Move waits until the real
  /** SB-5: the Remove-registration confirmation; never concurrent with the
   *  Session stop-and-archive page. */
  folderConfirmPage: FolderConfirmPage | undefined
  readonly expandedWorkspaces: Map<string, boolean>
  readonly historyLimits: Map<string, number>}

type TargetKind = 'picker' | 'menu' | 'back' | 'confirm-cancel' | 'confirm-stop' | 'confirm-remove' | 'other'
interface EventTarget {
  readonly panel: SessionBrowserPanel
  readonly revision: number
  readonly page: BrowserPage
  readonly readerEpoch: number
  readonly kind: TargetKind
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

const graphemeSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' })
function graphemeBounds(text: string): number[] {
  return [...graphemeSegmenter.segment(text)].map((segment) => segment.index).concat(text.length)
}

function editBuffer(text: string, cursor: number, key: Key): { readonly text: string; readonly cursor: number } | undefined {
  if (key.ctrl === true || key.alt === true || key.meta === true) return undefined
  const bounds = graphemeBounds(text)
  if (key.name === 'backspace') {
    const start = bounds.filter((index) => index < cursor).at(-1) ?? 0
    return { text: text.slice(0, start) + text.slice(cursor), cursor: start }
  }
  if (key.name === 'delete') {
    const end = bounds.find((index) => index > cursor) ?? text.length
    return { text: text.slice(0, cursor) + text.slice(end), cursor }
  }
  if (key.name === 'left') {
    return { text, cursor: bounds.filter((index) => index < cursor).at(-1) ?? 0 }
  }
  if (key.name === 'right') {
    return { text, cursor: bounds.find((index) => index > cursor) ?? text.length }
  }
  if (key.name === 'home') return { text, cursor: 0 }
  if (key.name === 'end') return { text, cursor: text.length }
  if (key.text === undefined) return undefined
  const prefix = text.slice(0, cursor) + key.text
  const rawCursor = cursor + key.text.length
  return {
    text: prefix + text.slice(cursor),
    cursor: graphemeBounds(prefix).find((index) => index >= rawCursor) ?? prefix.length,
  }
}

function editQuery(panel: SessionBrowserPanel, key: Key): { readonly query: string; readonly cursor: number } | undefined {
  const edited = editBuffer(panel.query, panel.cursor, key)
  return edited === undefined ? undefined : { query: edited.text, cursor: edited.cursor }
}

function editRename(panel: SessionBrowserPanel, key: Key): BrowserIntent | undefined {
  const edited = editBuffer(panel.renameTitle, panel.renameCursor, key)
  return edited === undefined ? undefined : { kind: 'rename-edit', title: edited.text, cursor: edited.cursor }
}

function queryMode(panel: SessionBrowserPanel): boolean {
  return panel.snapshot.query !== ''
}

/** The Sessionless chooser always presents Workspace grouping; it never
 *  overwrites the user's saved grouping. */
function effectiveGroupMode(panel: SessionBrowserPanel): SessionBrowserGroupMode {
  return panel.request.initialDirectoryChooser === true ? 'workspace' : panel.snapshot.groupMode ?? 'workspace'
}

function effectiveSortMode(panel: SessionBrowserPanel): SessionBrowserSortMode {
  return panel.snapshot.sortMode ?? 'activity'
}

function workspaceModel(panel: SessionBrowserPanel) {
  const snapshot = panel.snapshot.workspace
  const scheduledSessionIds = panel.snapshot.scheduledSessionIds
  // A missing/unproven official baseline still has ONE shared ordering and
  // eligibility derivation; only its membership/pin facts are absent.
  return buildSessionWorkspaceView({
    rows: panel.snapshot.rows,
    archiveFilter: panel.snapshot.archiveFilter,
    groupMode: effectiveGroupMode(panel),
    sortMode: effectiveSortMode(panel),
    activity: snapshot?.activity,
    answerEligibility: snapshot?.answerEligibility,
    status: panel.snapshot.status?.rows,
    workspaces: snapshot?.facts ?? [],
    pinnedSessionIds: snapshot?.pinnedSessionIds ?? [],
    ...(scheduledSessionIds === undefined ? {} : { scheduledSessionIds }),
    workspaceBaselineProven: snapshot?.baselineProven === true,
    currentSessionId: panel.request.subject.currentSessionId,
    ...(panel.request.subject.currentSessionId === undefined && panel.nextCreateWorkspaceId !== undefined
      ? { nextCreateWorkspaceId: panel.nextCreateWorkspaceId }
      : {}),
  })
}

function eligibleBrowseRows(panel: SessionBrowserPanel): readonly SessionBrowserRow[] {
  const snapshot = panel.snapshot
  const activity = snapshot.workspace?.activityRosterRevision === snapshot.listRevision
    ? snapshot.workspace.activity
    : undefined
  const activityById = new Map((activity ?? []).map(fact => [fact.sessionId, fact]))
  return snapshot.rows.filter(row =>
    classifySessionBrowserRow(
      row, activityById.get(row.id), snapshot.workspace?.answerEligibility,
      snapshot.status?.rows.get(row.id), snapshot.archiveFilter,
    ).browseEligible)
}

function priorityWorkspaceId(panel: SessionBrowserPanel): string | undefined {
  const model = workspaceModel(panel)
  return model?.nextCreateWorkspaceId ?? model?.currentWorkspaceId
}

function defaultWorkspaceExpanded(panel: SessionBrowserPanel, workspaceId: string): boolean {
  const model = workspaceModel(panel)
  return model === undefined ? false : workspaceDefaultExpanded(model, workspaceId)
}

function browseRows(panel: SessionBrowserPanel): readonly { readonly row: SessionBrowserRow; readonly depth: number }[] {
  const model = workspaceModel(panel)
  if (!model.workspaceBaselineProven) {
    // TSP's historical fallback shape is a root-level flat list; its ORDER is
    // still the ONE shared listIds derivation (Updated included).
    return model.listIds.flatMap((id) => {
      const row = panel.snapshot.rows.find(candidate => candidate.id === id)
      return row === undefined ? [] : [{ row, depth: 0 }]
    })
  }
  const visible = visibleWorkspaceBrowserRows(model, {
    expanded: panel.expandedWorkspaces,
    historyLimit: panel.historyLimits,
  }, panel.selected, panel.request.subject.currentSessionId)
  return visible.flatMap(item => item.kind !== 'session' ? [] : (() => {
    const row = panel.snapshot.rows.find(candidate => candidate.id === item.sessionId)
    return row === undefined ? [] : [{ row, depth: item.depth }]
  })())
}

function visibleSearchResults(panel: SessionBrowserPanel): readonly SessionBrowserSearchResult[] {
  return queryMode(panel) ? panel.snapshot.searchResults : []
}

function visibleRows(panel: SessionBrowserPanel): readonly SessionBrowserRow[] {
  return queryMode(panel)
    ? visibleSearchResults(panel).map((result) => result.row)
    : browseRows(panel).map((entry) => entry.row)
}

function rowFor(panel: SessionBrowserPanel, id: string | undefined): SessionBrowserRow | undefined {
  return id === undefined ? undefined : visibleRows(panel).find((row) => row.id === id)
}

/** The selected Folder is an OFFICIAL Host Workspace, not the synthetic
 *  Unassigned/Membership-ambiguous projection group. */
function officialWorkspaceSelected(panel: SessionBrowserPanel): boolean {
  if (knownOnlyEmpty(panel)) return false
  if (queryMode(panel)) return false
  const item = panel.selectedItem
  if (item === undefined || !item.startsWith('workspace:')) return false
  // The registry may still contain the Folder; it is an actionable target only
  // while the CURRENT projection really paints that item (Flat has none).
  if (!visiblePickerIds(panel).has(item)) return false
  const workspaceId = item.slice('workspace:'.length)
  return panel.snapshot.workspace?.facts.some(fact => fact.workspaceId === workspaceId) === true
}

/** The typed selection is EXACTLY one Session row: a Folder/Show-more item may
 *  keep a browse cursor anchor, but it never owns a Session action. */
function selectedSessionRow(panel: SessionBrowserPanel): SessionBrowserRow | undefined {
  if (panel.selected === undefined) return undefined
  // Flat fallback has no typed item identity; the selected row itself is the
  // target. A Folder/Show-more item is never a Session action target.
  if (panel.selectedItem !== undefined && panel.selectedItem !== `session:${panel.selected}`) return undefined
  return rowFor(panel, panel.selected)
}

/** The SAME shared Inspector display projection the PiTUI presenter consumes.
 *  It is built from the already-admitted typed selection, the matching cut and
 *  the accepted Search excerpt only; it never reads, retains or writes. */
function inspectorView(panel: SessionBrowserPanel): SessionInspectorView | undefined {
  const row = selectedSessionRow(panel)
  if (row === undefined) return undefined
  const result = queryMode(panel)
    ? panel.snapshot.searchResults.find(candidate => candidate.row.id === row.id)
    : undefined
  return buildSessionInspectorView({
    row,
    fact: panel.snapshot.workspace === undefined ? undefined : workspaceModel(panel).rowsById.get(row.id),
    inspector: panel.snapshot.inspector?.sessionId === row.id ? panel.snapshot.inspector : undefined,
    workspaces: panel.snapshot.workspace?.facts ?? [],
    workspaceBaselineProven: panel.snapshot.workspace?.baselineProven === true,
    currentSessionId: panel.request.subject.currentSessionId,
    ...(result === undefined
      ? {}
      : { excerpt: { source: result.source, ...(result.snippet === undefined ? {} : { snippet: result.snippet }) } }),
  })
}

/** The selected preview's compact GROUPS (identity/status stay text lines).
 *  Every group key is panel+group scoped so two groups never collide. */
function previewGroupNodes(panel: SessionBrowserPanel, groups: readonly SessionInspectorGroup[], nativeKv: boolean): Node[] {
  const nodes: Node[] = []
  for (const group of groups) {
    nodes.push(ui.text(span(sanitizeTerminalText(group.head), 'muted')))
    if (group.facts.length === 0) continue
    if (nativeKv && group.prose !== true) {
      nodes.push(ui.kv({
        key: `session-browser-preview-kv-${panel.serial}-${group.id}`,
        layout: 'grid',
        items: group.facts.map(fact => ({ k: sanitizeTerminalText(fact.label), v: sanitizeTerminalText(fact.value) })),
      }))
      continue
    }
    for (const fact of group.facts) {
      nodes.push(ui.text(span(sanitizeTerminalText(fact.label), 'muted')))
      nodes.push(ui.text(
        group.prose === true ? { wrap: 'word', lines: 3 } : { wrap: 'word' },
        sanitizeTerminalText(fact.value),
      ))
    }
  }
  return nodes
}

/** The selected Session's quiet native side preview: a short read summary, not
 *  a second reading page. It is a picker CHILD subtree (never an item payload)
 *  and exists only while one admitted typed Session row is selected. */
function previewLayer(panel: SessionBrowserPanel, nativeKv: boolean): Node {
  const view = inspectorView(panel)
  if (view === undefined) {
    return ui.col(
      { key: `session-browser-preview-empty-${panel.serial}` },
      ui.text(span('No session selected', 'muted')),
    )
  }
  return ui.col(
    { key: `session-browser-preview-${panel.serial}`, gap: 'xs' },
    ui.text(sanitizeTerminalText(view.title)),
    ui.text(span(sanitizeTerminalText(`${view.shortId} · ${view.stateLabel}`), 'muted')),
    ui.text(span(sanitizeTerminalText(view.freshness), 'muted')),
    ...(view.notice === '' ? [] : [ui.text(span(sanitizeTerminalText(view.notice), view.state === 'error' ? 'error' : 'muted'))]),
    ...previewGroupNodes(panel, view.summaryGroups, nativeKv),
  )
}

// ── SB-3: compact footer, same-layer Actions / View / danger pages ──────────

function actionId(panel: SessionBrowserPanel, base: FooterBase): string {
  return `${base}#${panel.revision}`
}

/** Whether the Folder has a legal New-session primary; the sessionless Welcome
 *  chooser keeps its original `Use directory` primary instead. */
function folderPrimary(panel: SessionBrowserPanel): 'use-directory' | 'new-session' | undefined {
  if (!officialWorkspaceSelected(panel)) return undefined
  const sessionless = panel.request.subject.currentSessionId === undefined
  if (sessionless && panel.request.initialDirectoryChooser === true && panel.request.onUseDirectory !== undefined) {
    return 'use-directory'
  }
  if (panel.request.onNewSession !== undefined) return 'new-session'
  if (sessionless && panel.request.onUseDirectory !== undefined) return 'use-directory'
  return undefined
}

/** The ONE known-empty Only predicate shared by the picker selection, footer
 *  primary and dispatch: a ready, proven archived-only corpus with no eligible
 *  row. A collapsed non-empty Folder never satisfies it; unknown never does. */
function knownOnlyEmpty(panel: SessionBrowserPanel): boolean {
  return !panel.directoryEntry
    && !queryMode(panel)
    && panel.snapshot.archiveFilter === 'only'
    && (panel.snapshot.listState === 'ready' || panel.snapshot.listState === 'empty')
    && panel.snapshot.workspace?.state === 'ready'
    && panel.snapshot.workspace.baselineProven
    && eligibleBrowseRows(panel).length === 0
}

/** The ONE applicable Browse primary. A current Session, a Show-more row or no
 *  target has NO primary; a disabled Resume placeholder is never painted. */
function browsePrimary(panel: SessionBrowserPanel): FooterBase | undefined {
  if (knownOnlyEmpty(panel)) return undefined
  if (panel.page !== 'browse' || panel.directoryEntry) return undefined
  if (panel.snapshot.resumePending || panel.unarchivePending !== undefined) return undefined
  const row = selectedSessionRow(panel)
  if (row !== undefined) {
    const archive = row.archive ?? 'current'
    if (archive === 'archived') return panel.request.onUnarchiveSession === undefined ? undefined : 'unarchive'
    // An unprovable archive fact is never permission to Open: no primary is
    // painted, and the Enter/activate admission refuses with a truthful notice.
    if (archive !== 'current') return undefined
    if (row.id === panel.request.subject.currentSessionId) return undefined
    return 'resume'
  }
  return folderPrimary(panel)
}

function currentQuietBlankWorkspaceId(panel: SessionBrowserPanel): string | undefined {
  return officialWorkspaceSelected(panel) ? workspaceModel(panel)?.currentQuietBlankWorkspaceId : undefined
}

function footerLabel(panel: SessionBrowserPanel, base: FooterBase): string {
  switch (base) {
    case 'close': return panel.directoryEntry ? 'Cancel' : 'Close'
    case 'actions': return `Actions [${SESSION_WORKSPACE_CHORDS.actions.label}]`
    case 'resume': return 'Resume'
    case 'unarchive': return 'Unarchive'
    case 'use-directory': return 'Use directory'
    case 'confirm-directory': return 'Use directory'
    case 'new-session': {
      const blank = currentQuietBlankWorkspaceId(panel)
      return blank !== undefined && panel.selectedItem === `workspace:${blank}` ? 'New session · Current' : 'New session'
    }
    case 'back': return 'Back'
    case 'select': return 'Select'
  }
}

interface FooterAction {
  readonly base: FooterBase
  readonly id: string
  readonly label: string
  readonly primary?: true
}

function footerActions(panel: SessionBrowserPanel): FooterAction[] {
  // The Rename editor paints no footer: its Save/Cancel are the field's own
  // attached buttons (see `renameLayer`).
  if (panel.page === 'actions' || panel.page === 'view') {
    // A Folder write in flight owns the page until its official settlement:
    // Back is withheld (it could not work) and only the working label paints.
    // A follow-only wait (the Move ACK already landed) is NOT busy: Back stays.
    const folderPage = panel.page === 'actions' ? panel.actionsPage : undefined
    if (folderPage !== undefined && folderPage.target.folderWorkspaceId !== undefined && folderPage.busy) {
      return [{ base: 'back', id: actionId(panel, 'back'), label: actionPendingLabel(folderPage) }]
    }
    return [
      { base: 'back', id: actionId(panel, 'back'), label: footerLabel(panel, 'back') },
      { base: 'select', id: actionId(panel, 'select'), label: footerLabel(panel, 'select'), primary: true },
    ]
  }
  if (panel.page !== 'browse') return []
  if (panel.directoryEntry) {
    // The inline Host path editor keeps its original Use directory/Cancel pair.
    // `Use directory` stays the first focus ring entry so Tab+Enter still
    // submits; the client still packs the `primary` action on the right.
    const out: FooterAction[] = []
    if (!panel.directorySubmitting && panel.request.onAddDirectory !== undefined) {
      out.push({ base: 'confirm-directory', id: actionId(panel, 'confirm-directory'), label: footerLabel(panel, 'confirm-directory'), primary: true })
    }
    out.push({ base: 'close', id: 'close', label: footerLabel(panel, 'close') })
    return out
  }
  const out: FooterAction[] = [{ base: 'close', id: 'close', label: footerLabel(panel, 'close') }]
  if (actionMenuItems(panel, captureMenuTarget(panel)).length > 0) {
    out.push({ base: 'actions', id: actionId(panel, 'actions'), label: footerLabel(panel, 'actions') })
  }
  const primary = browsePrimary(panel)
  if (primary !== undefined) {
    out.push({ base: primary, id: actionId(panel, primary), label: footerLabel(panel, primary), primary: true })
  }
  return out
}

function focusedFooter(panel: SessionBrowserPanel): FooterBase | undefined {
  const actions = footerActions(panel)
  return actions.some(action => action.base === panel.footerFocus) ? panel.footerFocus : actions[0]?.base
}

function stepFooterFocus(panel: SessionBrowserPanel, delta: -1 | 1): void {
  const actions = footerActions(panel)
  if (actions.length === 0) return
  const current = focusedFooter(panel)
  const at = Math.max(0, actions.findIndex(action => action.base === current))
  panel.footerFocus = actions[(at + delta + actions.length) % actions.length]!.base
}

/** Whether this row's accepted snapshot proves pinned/unpinned. Archive wins
 *  over a stale pin frame: a known archived row proves neither. */
function pinFactOf(panel: SessionBrowserPanel, row: SessionBrowserRow): SessionWorkspacePin {
  const workspace = panel.snapshot.workspace
  if (workspace === undefined || !workspace.baselineProven || (row.archive ?? 'current') !== 'current') return 'unknown'
  return workspace.pinnedSessionIds.includes(row.id) ? 'pinned' : 'unpinned'
}

/** The exact painted target of one Actions page. It uses the SAME typed
 *  selection the resume/details admission uses and the SAME view revision the
 *  PiTUI panel captures, never a live re-read. */
function captureMenuTarget(panel: SessionBrowserPanel): SessionMenuTarget {
  const row = selectedSessionRow(panel)
  const folderSelected = officialWorkspaceSelected(panel)
  const folderId = folderSelected && panel.selectedItem?.startsWith('workspace:')
    ? panel.selectedItem.slice('workspace:'.length)
    : undefined
  const folderFact = folderId === undefined
    ? undefined
    : panel.snapshot.workspace?.facts.find(fact => fact.workspaceId === folderId)
  return {
    archive: row?.archive ?? 'current',
    pin: row === undefined ? 'unknown' : pinFactOf(panel, row),
    ...(row?.formatStatus === undefined ? {} : { formatStatus: row.formatStatus }),
    ...(row === undefined ? {} : { sessionId: row.id, title: titleIdentity(row), origin: queryMode(panel) ? 'search-results' : 'list' }),
    ...(folderId === undefined ? {} : { folderWorkspaceId: folderId }),
    ...(folderFact === undefined ? {} : { folderPath: folderFact.path }),
    ...(folderId === undefined ? {} : { folderPromoted: priorityWorkspaceId(panel) === folderId }),
    viewRevision: panel.snapshot.workspace?.revision ?? 0,
  }
}

/** The typed Folder target of one Workspace gesture. */
function folderTargetOf(target: SessionMenuTarget): WorkspaceFolderTarget {
  return { workspaceId: target.folderWorkspaceId as string, viewRevision: target.viewRevision }
}

/** Whether the shared owner offers a legal raw-order anchor for the direction.
 *  An edge paints no executable Move. */
function folderMoveOffered(panel: SessionBrowserPanel, target: SessionMenuTarget, direction: WorkspaceMoveDirection): boolean {
  return target.folderWorkspaceId !== undefined && panel.request.onMoveWorkspace !== undefined
    && panel.request.workspaceMoveAnchor?.({ workspaceId: target.folderWorkspaceId, viewRevision: target.viewRevision }, direction) !== undefined
}

/** The painted Move decisions of one Folder page: read from the SAME accepted
 *  order the items were derived from, at the moment the page is derived. */
function captureMoveDecisions(
  panel: SessionBrowserPanel,
  target: SessionMenuTarget,
  offered?: readonly ActionMenuItem[],
): ActionsPage['moveDecisions'] {
  const decisions: ActionsPage['moveDecisions'] = {}
  if (target.folderWorkspaceId === undefined || panel.request.onMoveWorkspace === undefined) return decisions
  for (const direction of ['up', 'down'] as const) {
    // A decision exists only for a Move row the projection REALLY offers.
    if (offered !== undefined && !offered.includes(direction === 'up' ? 'move-up' : 'move-down')) continue
    if (!folderMoveOffered(panel, target, direction)) continue
    const anchor = panel.request.workspaceMoveAnchor?.({ workspaceId: target.folderWorkspaceId, viewRevision: target.viewRevision }, direction)
    if (anchor !== undefined) decisions[direction] = { beforeWorkspaceId: anchor.beforeWorkspaceId, crossesWorkspaceId: anchor.crossesWorkspaceId }
  }
  return decisions
}

function actionMenuItems(panel: SessionBrowserPanel, target: SessionMenuTarget): readonly ActionMenuItem[] {
  const items: ActionMenuItem[] = []
  if (target.sessionId !== undefined) {
    // Read-only reading stays available for every Session row, archived or not.
    items.push('details')
    if (panel.request.onCopySessionId !== undefined) items.push('copy')
    if (target.archive === 'archived') {
      if (panel.request.onUnarchiveSession !== undefined) items.push('unarchive')
    } else if (target.archive === 'current') {
      if (panel.request.onArchiveSession !== undefined
        && (panel.request.archiveCurrentSupported !== false
          || target.sessionId !== panel.request.subject.currentSessionId)) {
        items.push('archive')
      }
      // SB-4A: exactly ONE verb, chosen by the SAME proven pin fact the row
      // painted. An unknown fact offers neither.
      if (target.pin === 'unpinned' && panel.request.onPinSession !== undefined) items.push('pin')
      else if (target.pin === 'pinned' && panel.request.onUnpinSession !== undefined) items.push('unpin')
      if (panel.request.onRenameSession !== undefined
        && panel.request.onRenameAdmission !== undefined
        && (target.formatStatus === 'current'
          || (target.formatStatus === undefined && target.sessionId === panel.request.subject.currentSessionId))) {
        items.push('rename')
      }
      // SB-4C: publication-only Fork. Root archive is already current in this
      // branch; an unreported format is not a refusal (the lifecycle owns the
      // authoritative known-migration preflight).
      if (panel.request.onForkSession !== undefined && target.formatStatus !== 'migration-required') {
        items.push('fork')
      }
    }
  } else if (target.folderWorkspaceId !== undefined) {
    // The applicable Folder secondary: the legal action that is NOT the ONE
    // primary already painted by the compact footer.
    const primary = folderPrimary(panel)
    if (primary === 'use-directory') {
      if (panel.request.onNewSession !== undefined) items.push('new-session')
    } else if (primary === 'new-session') {
      if (panel.request.subject.currentSessionId === undefined && panel.request.onUseDirectory !== undefined) {
        items.push('use-directory')
      }
    }
    // SB-5: the registered-Folder verbs of this official Workspace.
    if (panel.request.onRenameWorkspace !== undefined) items.push('rename-workspace')
    // While the OPEN page still waits for its own Move's follow, the real order
    // has not landed: no next Move is offered until it does.
    const awaitingOwnFollow = panel.page === 'actions' && panel.actionsPage?.follow !== undefined
      && panel.actionsPage.target.folderWorkspaceId === target.folderWorkspaceId
    if (!awaitingOwnFollow) {
      if (folderMoveOffered(panel, target, 'up')) items.push('move-up')
      if (folderMoveOffered(panel, target, 'down')) items.push('move-down')
    }
    if (panel.request.onArchiveAllWorkspaceSessions !== undefined) items.push('archive-all-workspace')
    if (panel.request.onRemoveWorkspace !== undefined) items.push('remove-workspace')
  }
  // The Sessionless chooser is a picker over registered Workspaces: it forces
  // the Workspace projection and may never rewrite the saved Browse Group.
  if (panel.request.onSetViewOption !== undefined && panel.request.initialDirectoryChooser !== true) items.push('view')
  if (panel.request.onAddDirectory !== undefined) items.push('add-directory')
  return items
}

function actionMenuItemLabel(item: ActionMenuItem): string {
  switch (item) {
    case 'details': return `Read-only Details [${SESSION_WORKSPACE_CHORDS.inspect.label}]`
    case 'copy': return 'Copy Session ID'
    case 'archive': return 'Archive session'
    case 'unarchive': return 'Unarchive'
    case 'pin': return 'Pin session [P]'
    case 'unpin': return 'Unpin session [P]'
    case 'rename': return 'Rename session [R]'
    case 'fork': return 'Fork session [F]'
    case 'use-directory': return 'Use directory'
    case 'new-session': return 'New session'
    case 'view': return `View Options [${SESSION_WORKSPACE_CHORDS.view.label}]`
    case 'add-directory': return 'Add directory'
    case 'rename-workspace': return 'Rename workspace [R]'
    case 'move-up': return 'Move up [U]'
    case 'move-down': return 'Move down [D]'
    case 'archive-all-workspace': return 'Archive all sessions [A]'
    case 'remove-workspace': return 'Remove workspace [X]'
  }
}

function actionMenuItemId(item: ActionMenuItem): string {
  return `action:${item}`
}

function renameOutcomeNotice(outcome: SessionRenameActionOutcome): string {
  if (outcome.kind === 'stale') return 'Rename unavailable — view changed'
  return outcome.notice
}

function renameOutcomeIsError(outcome: SessionRenameActionOutcome): boolean {
  return outcome.kind !== 'renamed' && outcome.kind !== 'committed-with-cleanup-issue'
}

function forkOutcomeNotice(outcome: SessionForkActionOutcome): string {
  return outcome.kind === 'stale' ? 'Fork unavailable — view changed' : outcome.notice
}

function archiveActivitySummary(activity: readonly SessionArchiveActivity[]): string {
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

/** Whether the danger page can still paint its exact target. When the target
 *  left the accepted Browse/Search corpus nothing may be committed for it; the
 *  commit control is withheld instead of a blind write. */
function confirmTargetPainted(panel: SessionBrowserPanel, confirm: ConfirmPage): boolean {
  const parent = panel.actionsPage
  return parent !== undefined
    && parent.target.sessionId === confirm.sessionId
    && parent.target.viewRevision === confirm.viewRevision
    && visibleRows(panel).some(row => row.id === confirm.sessionId)
}

/** Re-anchor the ONE typed selection after an accepted state change. The
 *  session id and its picker item identity are committed TOGETHER: a stale
 *  `session:<old>` item beside a new `selected` id would make Enter/Footer act
 *  on a row the frame never selected. */
function selectFirstVisibleSession(panel: SessionBrowserPanel): void {
  if (knownOnlyEmpty(panel)) {
    panel.selected = undefined
    panel.selectedItem = undefined
    return
  }
  const current = panel.request.subject.currentSessionId
  const rows = visibleRows(panel)
  if (rows.some((row) => row.id === current)) {
    panel.selected = current
    panel.selectedItem = `session:${current}`
    return
  }
  // A PROVEN hidden quiet current blank has no Session row. The existing
  // Browser re-anchors on that row's ONE proved current Folder (never on an
  // arbitrary first Session) so the Folder's real New/Current state stays
  // reachable. A merely not-yet-listed current row keeps the normal loading
  // fallback; without blank proof no Folder is fabricated.
  if (!queryMode(panel)) {
    const model = workspaceModel(panel)
    const hiddenCurrentFolder = model.workspaceBaselineProven
      ? model.currentQuietBlankWorkspaceId
      : undefined
    if (hiddenCurrentFolder !== undefined && visiblePickerIds(panel).has(`workspace:${hiddenCurrentFolder}`)) {
      panel.selected = undefined
      panel.selectedItem = `workspace:${hiddenCurrentFolder}`
      return
    }
  }
  const next = rows[0]?.id
  panel.selected = next
  panel.selectedItem = next === undefined ? undefined : `session:${next}`
}

/** The ONE current visible-Folder decision shared by the Actions-page
 *  reconciliation and the New/Use dispatch. A captured Folder target is valid
 *  only while the current accepted Browse corpus still exposes that official
 *  Workspace and the view is not a known Only-empty. */
function folderTargetVisible(panel: SessionBrowserPanel, workspaceId: string | undefined): boolean {
  if (workspaceId === undefined || knownOnlyEmpty(panel) || queryMode(panel) || panel.directoryEntry) return false
  return panel.snapshot.workspace?.state === 'ready'
    && visiblePickerIds(panel).has(`workspace:${workspaceId}`)
}

function archiveOutcomeNotice(outcome: SessionArchiveActionOutcome): string {
  if (outcome.kind === 'stale') return 'Archive unavailable — view changed'
  if (outcome.kind === 'needs-confirmation') return 'Not archived · Session is still active'
  return outcome.notice
}

/** The ONE truthful status of a settled Actions verb. A stale view is never
 *  reported with another verb's wording. */
function menuOutcomeNotice(outcome: SessionArchiveActionOutcome, item: ActionMenuItem): string {
  if (outcome.kind === 'stale') {
    return item === 'pin' ? 'Pin unavailable — view changed'
      : item === 'unpin' ? 'Unpin unavailable — view changed'
        : 'Archive unavailable — view changed'
  }
  if (outcome.kind === 'needs-confirmation') return 'Not archived · Session is still active'
  return outcome.notice
}

function archiveOutcomeIsError(outcome: SessionArchiveActionOutcome): boolean {
  return outcome.kind === 'stale' || outcome.kind === 'needs-confirmation' || outcome.kind === 'refused'
    || outcome.kind === 'indeterminate' || outcome.kind === 'unavailable' || outcome.kind === 'busy'
}

/** The busy row of the in-flight Actions verb, so a pin never claims it is
 *  archiving. */
function actionPendingLabel(page: ActionsPage): string {
  switch (page.pending) {
    case 'copy': return 'Copying…'
    case 'archive': return 'Archiving…'
    case 'unarchive': return 'Unarchiving…'
    case 'pin': return 'Pinning…'
    case 'unpin': return 'Unpinning…'
    case 'fork': return 'Forking…'
    case 'rename-workspace': return 'Renaming workspace…'
    case 'move-up': return 'Moving up…'
    case 'move-down': return 'Moving down…'
    case 'archive-all-workspace': return 'Archiving all sessions…'
    case 'remove-workspace': return 'Removing registration…'
    default: return page.target.archive === 'archived' ? 'Unarchiving…' : 'Archiving…'
  }
}

function capturedMenuTargetGone(panel: SessionBrowserPanel): boolean {
  const target = panel.actionsPage?.target
  if (target === undefined) return false
  if (target.sessionId !== undefined) {
    return !visibleRows(panel).some(row => row.id === target.sessionId)
  }
  if (target.folderWorkspaceId !== undefined) {
    return !folderTargetVisible(panel, target.folderWorkspaceId)
  }
  return false
}

/** Whether a Folder menu still addresses a registered Folder of the CURRENT
 *  accepted ready view. The root revision is deliberately NOT compared: an
 *  unrelated Session archive/pin or another Folder's upsert bumps it without
 *  invalidating this target. A late event from a retired page visit is refused
 *  by the presenter's page/revision action token instead. */
function folderMenuViewCurrent(panel: SessionBrowserPanel, page: ActionsPage): boolean {
  const workspace = panel.snapshot.workspace
  if (workspace === undefined || !workspace.baselineProven) return false
  return page.target.folderWorkspaceId !== undefined && folderTargetVisible(panel, page.target.folderWorkspaceId)
}

function folderConfirmPageBusy(panel: SessionBrowserPanel): boolean {
  return panel.folderConfirmPage?.busy === true
}

/** The ONE truthful status of a settled Folder verb. */
function folderOutcomeNotice(outcome: WorkspaceActionOutcome, verb: 'Rename' | 'Move' | 'Archive' | 'Remove'): string {
  if (outcome.kind === 'stale') return `${verb} unavailable — view changed`
  return outcome.notice
}

function folderOutcomeIsError(outcome: WorkspaceActionOutcome): boolean {
  return outcome.kind !== 'renamed' && outcome.kind !== 'removed' && outcome.kind !== 'moved'
    && outcome.kind !== 'archived-all' && outcome.kind !== 'environment-updated'
}

/** Whether the captured page actually paints a pin/unpin verb. A page whose
 *  pin fact was unknown keeps the existing archive-only behavior. */
function pinPageOffered(page: ActionsPage): boolean {
  return page.items.includes('pin') || page.items.includes('unpin')
}

/** A non-busy pin page is a snapshot of the accepted root revision and pin
 *  fact it captured. A newer revision, lost proof, or changed archive/pin fact
 *  makes the painted verb stale; the page is retired to its legal context
 *  without remapping its index or reversing the verb. */
function stalePinPage(panel: SessionBrowserPanel, page: ActionsPage): boolean {
  if (page.busy || !pinPageOffered(page)) return false
  const workspace = panel.snapshot.workspace
  if (workspace === undefined || !workspace.baselineProven) return true
  if (workspace.revision !== page.target.viewRevision) return true
  if (page.target.sessionId === undefined) return false
  const row = visibleRows(panel).find(candidate => candidate.id === page.target.sessionId)
  if (row === undefined) return false
  return pinFactOf(panel, row) !== page.target.pin || (row.archive ?? 'current') !== page.target.archive
}

/** Retire the open Actions page. The follow-only wait it may own ends with it
 *  (the dispatched official write keeps its result). EVERY path that clears an
 *  Actions page goes through here, including the automatic retirement in
 *  `normalize`: a retired page can never leave its wait behind for a new page. */
function retireActionsPage(panel: SessionBrowserPanel): void {
  panel.actionsPage?.follow?.abandon()
  panel.actionsPage = undefined
}

function normalize(panel: SessionBrowserPanel): void {
  // SB-5: a Folder page is a snapshot of the accepted root revision; a newer
  // accepted view (or a lost proof) retires it to Browse. A pending request
  // keeps its own page until settlement.
  const folderPage = panel.actionsPage
  if (panel.page === 'actions' && folderPage !== undefined && folderPage.target.folderWorkspaceId !== undefined
    && !folderPage.busy && !folderMenuViewCurrent(panel, folderPage)) {
    retireActionsPage(panel)
    panel.viewPage = undefined
    panel.folderConfirmPage = undefined
    panel.page = 'browse'
    panel.zone = 'list'
    panel.footerFocus = 'close'
    panel.pageVisit += 1
  }
  if (panel.page === 'confirm' && panel.folderConfirmPage !== undefined) {
    // An already-dispatched removal keeps its own settlement; the page itself
    // is retired only when its Folder really left the accepted corpus.
    if (!folderConfirmPageBusy(panel) && !folderTargetVisible(panel, panel.folderConfirmPage.workspaceId)) {
      panel.folderConfirmPage = undefined
      retireActionsPage(panel)
      panel.page = 'browse'
      panel.zone = 'list'
      panel.footerFocus = 'close'
      panel.pageVisit += 1
    }
  }
  // SB-4A: withdraw a stale pin/unpin offer as soon as the accepted root view
  // no longer matches the captured revision/fact. The surviving selection is
  // kept; only the page returns to Browse. A pending request keeps its own
  // page until settlement.
  const actions = panel.actionsPage
  if (panel.page === 'actions' && actions !== undefined && stalePinPage(panel, actions)) {
    retireActionsPage(panel)
    panel.viewPage = undefined
    panel.confirmPage = undefined
    panel.page = 'browse'
    panel.zone = 'list'
    panel.footerFocus = 'close'
    panel.pageVisit += 1
    // Keep the surviving typed row selected after the page retires. The
    // captured target was the browse row the page was opened from; the picker
    // item must name that Session, not the retired action index.
    if (actions.target.sessionId !== undefined) {
      panel.selected = actions.target.sessionId
      panel.selectedItem = `session:${actions.target.sessionId}`
    }
  }
  if ((panel.page === 'actions' || panel.page === 'confirm') && capturedMenuTargetGone(panel)) {
    // The captured parent page is a snapshot of an earlier Browse corpus. If
    // its exact Session/Folder target left the current visible corpus, retire
    // the parent reference even while a confirmation owns the page. During a
    // confirmation this leaves the already-accepted Cancel-only danger state
    // (no Stop can be repainted/committed without its exact parent); it never
    // auto-retargets another row whose Details/actions were not captured. An
    // already-dispatched operation keeps its own settlement.
    retireActionsPage(panel)
    panel.viewPage = undefined
    if (panel.page === 'actions') {
      panel.page = 'browse'
      panel.confirmPage = undefined
      panel.zone = 'list'
      panel.footerFocus = 'close'
      panel.pageVisit += 1
      panel.selected = undefined
      panel.selectedItem = undefined
    }
  }
  if (panel.page === 'rename' && !panel.renameSubmitting) {
    const target = panel.actionsPage?.target
    const revision = panel.snapshot.workspace?.revision ?? 0
    // A Folder editor survives on its Folder target (the root revision is not
    // its business authority: an unrelated archive/pin must not drop the edit);
    // a Session editor needs its accepted row and the same revision it opened
    // under.
    const survives = target?.folderWorkspaceId !== undefined
      ? folderTargetVisible(panel, target.folderWorkspaceId)
      : target?.sessionId !== undefined
        && visibleRows(panel).some(row => row.id === target.sessionId)
        && (panel.snapshot.workspace === undefined || !panel.snapshot.workspace.baselineProven
          || revision === target.viewRevision)
    if (!survives) {
      panel.page = 'browse'
      retireActionsPage(panel)
      panel.viewPage = undefined
      panel.confirmPage = undefined
      panel.folderConfirmPage = undefined
      panel.renameIntent = undefined
      panel.zone = 'list'
      panel.footerFocus = 'close'
      panel.pageVisit += 1
    }
  }
  if (panel.page === 'details') {
    if (rowFor(panel, panel.selected) === undefined) {
      // A Details target that left the accepted roster/search state exits its
      // reading and re-anchors BOTH halves of the typed selection. Nothing
      // hidden may remain activatable through Enter or the Footer.
      panel.page = 'browse'
      panel.readerEpoch++
      panel.zone = 'list'
      selectFirstVisibleSession(panel)
    } else {
      return
    }
  }
  // The typed selection names a CURRENT painted item, not merely a legal
  // prefix. A hidden/withdrawn Folder, Show-more or Session is reconciled
  // together before any action admission reads it.
  const paintedIds = visiblePickerIds(panel)
  if (panel.selectedItem !== undefined && !paintedIds.has(panel.selectedItem)) {
    panel.selectedItem = undefined
    if (panel.selected !== undefined && !paintedIds.has(`session:${panel.selected}`)) panel.selected = undefined
  }
  const folderOrMore = !knownOnlyEmpty(panel)
    && (panel.selectedItem?.startsWith('workspace:') === true || panel.selectedItem?.startsWith('more:') === true)
  if (knownOnlyEmpty(panel)) {
    panel.selected = undefined
    panel.selectedItem = undefined
  } else if (folderOrMore) {
    panel.selected = undefined
  } else if (panel.selected === undefined || rowFor(panel, panel.selected) === undefined) {
    selectFirstVisibleSession(panel)
  }
  if (panel.zone === 'footer') {
    const actions = footerActions(panel)
    if (!actions.some(action => action.base === panel.footerFocus)) {
      panel.footerFocus = actions[0]?.base ?? 'close'
    }
  }
}

function titleIdentity(row: SessionBrowserRow): string {
  const sanitized = row.title === undefined ? undefined : sanitizeTerminalText(row.title)
  return sanitized === undefined || sanitized.trim() === '' ? shortSessionId(row.id) : sanitized
}

/** Exact same-title collisions in the actual listed corpus. Native clipping is
 *  client-owned, so only a KNOWN same-title conflict forces the short id into
 *  the label; every other row stays title-first and its full ID remains in the
 *  row detail / Details reader. */
function duplicateTitleIds(rows: readonly SessionBrowserRow[]): ReadonlySet<string> {
  const groups = new Map<string, string[]>()
  for (const row of rows) {
    const title = titleIdentity(row)
    const group = groups.get(title) ?? []
    group.push(row.id)
    groups.set(title, group)
  }
  const duplicates = new Set<string>()
  for (const ids of groups.values()) {
    if (ids.length < 2) continue
    for (const id of ids) duplicates.add(id)
  }
  return duplicates
}

function rowItem(
  row: SessionBrowserRow,
  depth: number | undefined,
  result: SessionBrowserSearchResult | undefined,
  fact: SessionWorkspaceRowFact | undefined,
  grouped: boolean,
  showId: boolean,
): PickerItem {
  const title = titleIdentity(row)
  const shortId = sanitizeTerminalText(shortSessionId(row.id))
  // SB-3: the explicit shared marker; an archived row is read-only.
  const archivePrefix = row.archive === 'archived' ? 'Archived · ' : ''
  const label = `${archivePrefix}${showId ? `${title} · ${shortId}` : title}`
  // Host-authoritative on-disk format state: a read-only label with no new
  // control. `current` and absent add nothing.
  const migration = row.formatStatus === 'migration-required' ? 'Migration required' : undefined
  // A real grouped official child never repeats its Workspace path; flat
  // fallback, synthetic groups and Search keep the real source hint.
  const workspaceText = grouped
    ? undefined
    : row.workspace === undefined
      ? workspaceKey(row.cwd)
      : `${sanitizeTerminalText(row.workspace.title)} · ${sanitizeTerminalText(row.workspace.path)}`
  const status = fact === undefined ? undefined : workspaceRowStatusLabel(fact)
  const detail = [
    workspaceText,
    status,
    `Updated ${formatSessionAge(row.updatedAt)}`,
    migration,
    row.preset === undefined ? undefined : `Preset ${sanitizeTerminalText(row.preset)}`,
    row.live ? 'Live' : 'Persisted',
    shortId,
  ].filter((part): part is string => part !== undefined).map(sanitizeTerminalText).join(' · ')
  const badges: NonNullable<PickerItem['badges']>[number][] = []
  if (row.parentSession !== undefined) badges.push({ text: 'Fork', tone: 'muted' })
  // SB-4A: the explicit native pinned fact. The row label stays title-first and
  // the complete real Activity/status fact stays in its own detail slot.
  if (fact?.pin === 'pinned') badges.push({ text: 'Pinned', tone: 'muted' })
  if (fact?.scheduled === true) badges.push({ text: 'Scheduled', tone: 'muted' })
  if (result !== undefined) badges.push({
    text: sanitizeTerminalText(result.source),
    tone: result.source === 'Content' ? 'info' : 'muted',
  })
  return {
    id: `session:${row.id}`,
    label: sanitizeTerminalText(label),
    // The search-excerpt branch keeps the SAME status and state labels: a Host
    // content match must never hide why a row is active or that it needs migration.
    detail: result?.snippet === undefined
      ? detail
      : [
          grouped
            ? undefined
            : `${row.workspace?.title ?? workspaceKey(row.cwd)} · ${row.workspace?.path ?? ''}`,
          status,
          `Updated ${formatSessionAge(row.updatedAt)}`,
          migration,
          sanitizeTerminalText(result.snippet),
        ].filter((part): part is string => part !== undefined).join(' · '),
    title: sanitizeTerminalText(row.id),
    ...(depth === undefined ? {} : { depth }),
    ...(badges.length === 0 ? {} : { badges }),
  }
}

function statusText(panel: SessionBrowserPanel): string | undefined {
  const snapshot = panel.snapshot
  const workspaceMessage = snapshot.workspace?.state === 'unavailable'
    ? `Workspace information unavailable${snapshot.workspace.error === undefined ? '' : `: ${sanitizeTerminalText(snapshot.workspace.error)}`}`
    : undefined
  // A failed Activity sample is ONE low-noise fact; the empty/Unknown facts in
  // Details stay truthful rather than being read as idle.
  const activityMessage = snapshot.workspace?.activityError === undefined
    ? undefined
    : `Activity unavailable: ${sanitizeTerminalText(snapshot.workspace.activityError)}`
  if (snapshot.listState === 'loading') return 'Loading persisted sessions…'
  if (snapshot.listState === 'unavailable') return 'Session listing is unavailable.'
  if (snapshot.listState === 'error') return `Session listing failed: ${sanitizeTerminalText(snapshot.listError ?? 'unknown error')}`
  const projectionMessage = snapshot.projectionError === undefined
    ? undefined
    : `Some session details are unavailable: ${sanitizeTerminalText(snapshot.projectionError)}`
  if (!queryMode(panel)) {
    return [workspaceMessage, activityMessage, projectionMessage]
      .filter((part): part is string => part !== undefined).join(' ') || undefined
  }
  const searchMessage = snapshot.searchLoadingMore === true ? 'Loading more matches…'
    : snapshot.searchState === 'loading' ? 'Searching session content…'
    : snapshot.searchState === 'unavailable' ? 'Content search is unavailable; metadata matches remain visible.'
      : snapshot.searchState === 'error'
        ? `Content search failed: ${sanitizeTerminalText(snapshot.searchError ?? 'unknown error')}; metadata matches remain visible.`
        : snapshot.searchState === 'ready' && snapshot.searchError !== undefined
          ? `Failed to load more matches: ${sanitizeTerminalText(snapshot.searchError)}`
        : snapshot.searchState === 'ready' && snapshot.searchComplete === false
          ? snapshot.searchProgressState === 'indexing'
            ? snapshot.hasMore ? 'Index building… More matches are available; refine the query.' : 'Index building…'
            : snapshot.hasMore ? 'Index incomplete. More matches are available; refine the query.' : 'Index incomplete.'
        : snapshot.hasMore ? 'More matches are available; refine the query.' : undefined
  const browseMessage = [workspaceMessage, activityMessage, projectionMessage]
    .filter((part): part is string => part !== undefined).join(' ')
  if (searchMessage === undefined) return browseMessage === '' ? undefined : browseMessage
  return browseMessage === '' ? searchMessage : `${searchMessage} ${browseMessage}`
}

function emptyText(panel: SessionBrowserPanel): string {
  const snapshot = panel.snapshot
  if (snapshot.listState === 'loading') return 'Loading persisted sessions…'
  if (snapshot.listState === 'unavailable') return 'No session listing capability is available.'
  if (snapshot.listState === 'error') return 'The session list could not be loaded.'
  // SB-3: ONLY a proven-ready filtered view may claim there are no archived
  // Sessions. An unknown/loading/failed archive view never fakes an empty one.
  if (snapshot.archiveFilter === 'only'
    && (snapshot.listState === 'ready' || snapshot.listState === 'empty')
    && snapshot.workspace?.state === 'ready'
    && snapshot.workspace.baselineProven
    && (!queryMode(panel) || (snapshot.searchState === 'ready' && snapshot.searchComplete === true))) {
    return 'No archived sessions'
  }
  if (!queryMode(panel)) return snapshot.listState === 'empty'
    ? 'No persisted sessions are available.'
    : eligibleBrowseRows(panel).length === 0 ? 'No visible sessions' : 'No sessions are available.'
  if (snapshot.searchState === 'loading') return 'Searching…'
  if (snapshot.searchState === 'unavailable') return 'No metadata matches; content search is unavailable.'
  if (snapshot.searchState === 'error') return 'No metadata matches; content search failed.'
  if (snapshot.searchState === 'ready'
    && snapshot.archiveFilter === 'only'
    && snapshot.workspace?.baselineProven !== true
    && snapshot.searchResults.length === 0) return SESSION_ARCHIVE_STATE_UNKNOWN_NOTICE
  if (snapshot.searchState === 'ready' && snapshot.searchComplete === false) return 'No matches in indexed content yet'
  return 'No sessions match this search.'
}

function pickerSubtitle(panel: SessionBrowserPanel): string {
  const currentId = panel.request.subject.currentSessionId
  const current = currentId === undefined ? 'No current session' : `Current ${sanitizeTerminalText(shortSessionId(currentId))}`
  const filter = archiveFilterLabel(panel.snapshot.archiveFilter)
  const filterPart = filter === undefined ? '' : ` · ${filter}`
  if (queryMode(panel)) return `${panel.snapshot.searchResults.length} global matches${filterPart} · ${current}`
  // Search does not imply a Browse grouping/order, so only Browse names them.
  const groupMode = effectiveGroupMode(panel)
  const sortMode = effectiveSortMode(panel)
  const proven = panel.snapshot.workspace?.baselineProven === true
  // An explicit Flat is a real user choice at every proof state; a Tree claim
  // needs the official membership the tree nests.
  const groupPart = groupMode === 'flat' ? ' · Flat' : groupMode === 'tree' && proven ? ' · Tree' : ''
  const sortPart = sortMode === 'activity' ? '' : ' · Updated'
  return `All workspaces${groupPart}${sortPart}${filterPart} · ${current}`
}

function workspaceItem(group: {
  readonly id: string
  readonly workspaceId: string
  readonly title: string
  readonly path: string
  readonly rows: readonly SessionBrowserRow[]
  readonly total?: number
  readonly needs?: number
  readonly working?: number
  readonly unread?: number
  readonly expanded: boolean
  readonly current?: boolean
  readonly next?: boolean
  readonly depth: number
}): PickerItem {
  const activity = (group.needs ?? 0) + (group.working ?? 0) + (group.unread ?? 0) > 0
    ? ` · ${group.needs ?? 0} Needs · ${group.working ?? 0} Working · ${group.unread ?? 0} Unread`
    : ''
  return {
    id: group.id,
    label: `${group.current ? 'Current · ' : group.next ? 'Next · ' : ''}${sanitizeTerminalText(group.title)}`,
    detail: `${group.total ?? group.rows.length} sessions${activity} · ${sanitizeTerminalText(group.path)}`,
    title: sanitizeTerminalText(group.workspaceId),
    depth: group.depth,
    open: group.expanded,
  }
}
function showMoreItem(group: { readonly workspaceId: string; readonly remaining: number; readonly depth: number }): PickerItem {
  return {
    id: `more:${group.workspaceId}`,
    label: 'Show more sessions',
    detail: `${group.remaining} remaining`,
    title: `more:${group.workspaceId}`,
    depth: group.depth,
  }
}

function visibleBrowseItems(panel: SessionBrowserPanel): PickerItem[] {
  const model = workspaceModel(panel)
  // No Workspace snapshot means no accepted Activity/Inspector fact source for
  // the row status, even though the shared ordering is still well-defined.
  const factFor = (id: string) => panel.snapshot.workspace === undefined
    ? (panel.snapshot.scheduledSessionIds?.has(id) === true ? model.rowsById.get(id) : undefined)
    : model.rowsById.get(id)
  if (!model.workspaceBaselineProven) {
    // The unproven fallback keeps the historical flat item shape, but its
    // order is the SAME shared listIds derivation as every other view (so the
    // Updated sort is never silently replaced by Activity priority groups).
    const rows = model.listIds.flatMap((id) => {
      const row = panel.snapshot.rows.find(candidate => candidate.id === id)
      return row === undefined ? [] : [row]
    })
    const duplicates = duplicateTitleIds(rows)
    return rows.map(row => rowItem(row, 0, undefined, factFor(row.id), false, duplicates.has(row.id)))
  }
  const display = {
    expanded: new Map([...panel.expandedWorkspaces].map(([id, value]) => [id, value] as const)),
    historyLimit: panel.historyLimits,
  }
  const projected = visibleWorkspaceBrowserRows(model, display, panel.selected, panel.request.subject.currentSessionId)
  const projectedRows = projected.flatMap((row) => {
    if (row.kind !== 'session') return []
    const session = panel.snapshot.rows.find(candidate => candidate.id === row.sessionId)
    return session === undefined ? [] : [session]
  })
  const duplicates = duplicateTitleIds(projectedRows)
  return projected.flatMap((row): PickerItem[] => {
    if (row.kind === 'folder') return [workspaceItem({ id: row.id, workspaceId: row.workspaceId, title: row.title, path: row.path, rows: [], total: row.total, needs: row.needs, working: row.working, unread: row.unread, expanded: row.expanded, current: row.current, next: row.next, depth: row.depth })]
    if (row.kind === 'showMore') return [showMoreItem({ workspaceId: row.workspaceId, remaining: row.remaining, depth: row.depth })]
    if (row.kind === 'session') {
      const session = panel.snapshot.rows.find(candidate => candidate.id === row.sessionId)
      // Synthetic unassigned/ambiguous groups and Flat rows are not official
      // Workspace children: keep their real cwd source hint, exactly like flat
      // fallback and Search.
      const grouped = model.groups.some(group => group.official && group.workspaceId === row.workspaceId)
      return session === undefined ? [] : [rowItem(session, row.depth, undefined, factFor(row.sessionId), grouped, duplicates.has(row.sessionId))]
    }
    return []
  })
}
function pickerLayerItems(panel: SessionBrowserPanel): readonly PickerItem[] {
  // ONE visible projection: a proven Only-empty view has no picker item, so
  // keyboard/native navigation can never reach a hidden Folder/row.
  if (knownOnlyEmpty(panel)) return []
  return visibleBrowseItems(panel)
}

/** The Search cards in the exact order the picker paints them. Keyboard
 *  navigation consumes THIS list, never the Browse projection. */
function searchPickerItems(panel: SessionBrowserPanel): readonly PickerItem[] {
  if (!queryMode(panel)) return []
  const results = visibleSearchResults(panel)
  const model = workspaceModel(panel)
  const factFor = (id: string) => panel.snapshot.workspace === undefined
    ? (panel.snapshot.scheduledSessionIds?.has(id) === true ? model.rowsById.get(id) : undefined)
    : model.rowsById.get(id)
  const duplicates = duplicateTitleIds(results.map((result) => result.row))
  return results.map(result => rowItem(result.row, undefined, result, factFor(result.row.id), false, duplicates.has(result.row.id)))
}

/** The currently painted picker rows (Browse or Search). Selection, action
 *  admission and keyboard navigation all reconcile against this ONE set. */
function currentPickerItems(panel: SessionBrowserPanel): readonly PickerItem[] {
  return queryMode(panel) ? searchPickerItems(panel) : pickerLayerItems(panel)
}

function visiblePickerIds(panel: SessionBrowserPanel): ReadonlySet<string> {
  return new Set(currentPickerItems(panel).map(item => item.id))
}

function pickerLayer(panel: SessionBrowserPanel, nativeKv: boolean): Node {
  const pathEntry = panel.directoryEntry
  const searching = !pathEntry && queryMode(panel)
  const rows: readonly PickerItem[] = pathEntry ? [] : currentPickerItems(panel)
  // ONLY a proven-ready archived view with no archived Session is the exact
  // empty result. The tree layout otherwise keeps its Folder ITEMS (which are
  // not archived Sessions), so the client would paint `0 sessions` Folders and
  // never the required `No archived sessions` empty state. The empty corpus is
  // the ONE truthful presentation of that view; an unknown/failed archive view
  // never takes this branch.
  // The Picker's `empty` text is NOT a zero-row proof, and the VISIBLE tree is
  // not the archive corpus either: an archived Session may sit in a collapsed
  // Folder (a non-current Workspace without needs/working/unread). Only the
  // complete filtered corpus decides the archived-only empty state; otherwise
  // the real Folder/selection/expansion stays intact and expandable.
  const onlyEmpty = knownOnlyEmpty(panel)
  const visibleItems: readonly PickerItem[] = onlyEmpty ? [] : rows
  const selected = pathEntry || onlyEmpty
    ? undefined
    : panel.selectedItem ?? (panel.selected === undefined ? undefined : `session:${panel.selected}`)
  const currentId = panel.request.subject.currentSessionId
  const currentItem = currentId === undefined ? undefined : `session:${currentId}`
  const current = currentItem !== undefined && visibleItems.some((item) => item.id === currentItem) ? [currentItem] : []
  const order: Array<string | PickerGroup> = visibleItems.map(item => item.id)
  const pickerKey = `session-browser-picker-${panel.serial}`
  const actions = footerActions(panel).map((action): PickerAction => ({
    id: action.id,
    label: action.base === focusedFooter(panel) && panel.zone === 'footer' ? `${action.label} [Enter]` : action.label,
    ...(action.primary === true ? { primary: true } : {}),
  }))
  const props: PickerProps & { readonly key: string } = {
    key: pickerKey,
    title: pathEntry ? 'Add directory' : 'Sessions',
    subtitle: pathEntry ? 'Host absolute path · Enter validate · Esc cancel' : pickerSubtitle(panel),
    layout: searching ? 'cards' : 'tree',
    size: 'lg',
    // The selected Session's native side preview is a picker CHILD subtree and
    // never a PickerItem payload. The client owns side/below/hide placement.
    preview: pathEntry ? 'none' : 'side',
    query: pathEntry ? panel.directoryPath : panel.query,
    cursor: pathEntry ? panel.directoryCursor : panel.cursor,
    placeholder: pathEntry ? '/path/to/project' : 'Search sessions and messages…',
    noun: 'sessions',
    focus: pathEntry ? panel.zone === 'footer' ? undefined : 'list' : panel.zone === 'list' ? 'list' : undefined,
    state: pathEntry ? 'ready' : panel.snapshot.listState === 'error' || panel.snapshot.listState === 'unavailable'
      ? 'error'
      : panel.snapshot.listState === 'loading' || (searching && panel.snapshot.searchState === 'loading')
        ? 'loading'
        : searching && (panel.snapshot.searchState === 'error' || panel.snapshot.searchState === 'unavailable')
          ? 'error'
          : 'ready',
    ...(pathEntry ? { message: 'Enter an absolute Host path to add a directory.' } : statusText(panel) === undefined ? {} : { message: statusText(panel) }),
    empty: pathEntry ? 'Enter the Host absolute path, then press Enter.' : emptyText(panel),
    total: visibleItems.length,
    items: visibleItems,
    order,
    ...(selected === undefined || !visibleItems.some((item) => item.id === selected) ? {} : { selected }),
    current,
    actions,
  }
  return ui.col(
    { key: `session-browser-layer-${panel.serial}` },
    pathEntry ? ui.picker(props) : ui.picker(props, previewLayer(panel, nativeKv)),
  )
}

/** The same-layer Rename editor: ONE native single-line field on the Browser
 *  layer (no second Picker, overlay or preview). The field is the ONLY raw
 *  title buffer; `Save`/`Cancel` are its own attached buttons and carry the
 *  page's revision token so an action from an earlier visit can never commit. */
function renameLayer(panel: SessionBrowserPanel): Node {
  const page = panel.actionsPage
  if (page === undefined || (page.target.sessionId === undefined && page.target.folderWorkspaceId === undefined)) {
    return ui.col({ key: `session-browser-rename-empty-${panel.serial}-${panel.pageVisit}` })
  }
  const target = page.target
  const folder = target.folderWorkspaceId === undefined ? undefined : target
  const targetIdentity = target.sessionId ?? target.folderWorkspaceId ?? ''
  const submitting = panel.renameSubmitting
  const props: InputProps & { readonly key: string } = {
    key: `session-browser-rename-${panel.serial}-${panel.pageVisit}`,
    variant: 'field',
    text: panel.renameTitle,
    cursor: panel.renameCursor,
    placeholder: folder === undefined ? 'Session title' : 'Workspace title',
    clear: !submitting && panel.renameTitle !== '',
    buttons: [
      { act: `rename-cancel#${panel.revision}`, text: 'Cancel', variant: 'quiet', keys: ['esc'], disabled: submitting },
      {
        act: `rename-save#${panel.revision}`,
        text: 'Save',
        variant: 'primary',
        keys: ['⏎'],
        busy: submitting,
        disabled: submitting || panel.renameTitle.trim() === '',
      },
    ],
  }
  // The Browser is an INLINE surface region: the client paints `layer` over the
  // live transcript on the same rows. A bare field is transparent, so the
  // chat's lines would show through its label and hint. The SAME non-modal
  // overlay card the Actions picker already gets gives the editor an opaque
  // surface; `modal:false` keeps the layer's existing seat semantics (no
  // modal-first takeover, Back/Close ladders unchanged).
  return ui.col(
    { key: `session-browser-rename-layer-${panel.serial}-${panel.pageVisit}` },
    ui.overlay(
      {
        key: `session-browser-rename-card-${panel.serial}-${panel.pageVisit}`,
        modal: false,
        anchor: 'center',
        size: 'md',
        head: folder === undefined ? 'Rename session' : 'Rename workspace',
        meta: `Target: ${sanitizeTerminalText(folder === undefined ? shortSessionId(targetIdentity) : targetIdentity)}`,
      },
      ui.field(
        {
          key: `session-browser-rename-field-${panel.serial}-${panel.pageVisit}`,
          label: folder === undefined ? 'Session title' : 'Workspace title',
          // Stacked: the label sits above and the field keeps the full card
          // width (the `row` variant squeezes the control into a narrow column
          // beside the label, hiding a long title behind the attached buttons).
          variant: 'stacked',
          hint: submitting
            ? (folder === undefined ? 'Saving title…' : 'Renaming workspace…')
            : folder === undefined
              ? 'The Host normalizes the accepted title. Save replaces the Session title; Cancel leaves it unchanged.'
              : 'The Host normalizes the accepted title. Save changes only the title; the path, Sessions and current Session stay.',
        },
        ui.input(props),
      ),
    ),
  )
}

function actionsLayer(panel: SessionBrowserPanel): Node {
  const page = panel.actionsPage
  if (page === undefined) return ui.col({ key: `session-browser-actions-empty-${panel.serial}` })
  const target = page.target
  const title = target.sessionId === undefined
    ? target.folderWorkspaceId === undefined ? 'Actions' : 'Folder Actions'
    : 'Session Actions'
  const folder = target.folderWorkspaceId === undefined
    ? undefined
    : panel.snapshot.workspace?.facts.find(fact => fact.workspaceId === target.folderWorkspaceId)
  const subtitle = target.sessionId === undefined
    ? folder === undefined
      ? 'No Session target'
      : `${sanitizeTerminalText(folder.title)} · ${sanitizeTerminalText(folder.path)}`
    : `${sanitizeTerminalText(target.title ?? shortSessionId(target.sessionId))} · ${sanitizeTerminalText(target.sessionId)}`
  // The raw Host order line names the registry position from the SAME accepted
  // order the page's decisions were derived from; it exists for an edge Folder
  // and for a single registration (1 / 1). The promotion note is added only
  // when the painted Current/Next position really differs.
  const position = folder === undefined ? undefined : panel.request.workspaceOrderPosition?.(folderTargetOf(target))
  const orderLine = position === undefined
    ? undefined
    : `Host order: ${position.hostPosition} / ${position.hostCount}${target.folderPromoted === true && position.hostPosition !== 1 ? ' · Current/Next shown first' : ''}`
  const menuItems = page.target.folderWorkspaceId === undefined ? actionMenuItems(panel, target) : page.items
  const rows: PickerItem[] = menuItems.map((item) => {
    const detail = item === 'copy'
      ? sanitizeTerminalText(target.sessionId ?? '')
      : item === 'archive'
        ? 'Archive this Session; history is retained. Active work asks for Stop & Archive first.'
        : item === 'unarchive'
          ? 'Restore this Session to ordinary Browse. The old pin is not restored.'
          : item === 'pin'
            ? 'Pin this Session ahead of its ordinary Workspace order. Its history and activity are unchanged.'
            : item === 'unpin'
              ? 'Return this Session to its ordinary Workspace order. The Session itself is unchanged.'
              : item === 'rename'
                ? 'Edit the exact Session title. The Host normalizes the accepted title.'
                : item === 'fork'
                  ? 'Create a new Session from this Session’s latest completed turn. This view stays open.'
                  : item === 'view'
            ? 'Archived sessions Hide / Show / Only. Applies locally and returns to Browse.'
            : item === 'add-directory'
              ? 'Open the Host absolute-path directory chooser.'
              : item === 'use-directory'
                ? 'Use the selected official Workspace for the next Session.'
                : item === 'new-session'
                  ? 'Create a new Session in the selected official Workspace.'
                  : item === 'rename-workspace'
                    ? 'Edit this Workspace title. The path, its Sessions and the current Session stay.'
                    : item === 'move-up' || item === 'move-down'
                      ? 'Move this Workspace one step in the Host order. Current/Next shown first may differ.'
                      : item === 'archive-all-workspace'
                        ? 'Archive every unarchived Session in this Workspace; active Sessions block the action.'
                        : item === 'remove-workspace'
                          ? 'Remove the registration only: files, Sessions and running tasks stay.'
                          : 'Open the read-only Session details.'
    return {
      id: actionMenuItemId(item),
      label: actionMenuItemLabel(item),
      detail,
      ...(item === 'copy' || item === 'details' ? { badges: [{ text: 'read-only', tone: 'muted' as const }] } : {}),
    }
  })
  const selected = page.selected
  const actions = footerActions(panel).map((action): PickerAction => ({
    id: action.id,
    label: action.base === focusedFooter(panel) && panel.zone === 'footer' ? `${action.label} [Enter]` : action.label,
    ...(action.primary === true ? { primary: true } : {}),
  }))
  const props: PickerProps & { readonly key: string } = {
    key: `session-browser-menu-${panel.serial}-${panel.pageVisit}`,
    title,
    subtitle: orderLine === undefined ? subtitle : `${subtitle} · ${orderLine}`,
    layout: 'rows',
    size: 'md',
    preview: 'none',
    placeholder: 'Choose an action',
    noun: 'actions',
    focus: panel.zone === 'list' ? 'list' : undefined,
    state: 'ready',
    ...(page.busy ? { message: actionPendingLabel(page) } : {}),
    empty: 'No action is available for this selection.',
    total: rows.length,
    items: rows,
    order: rows.map((item) => item.id),
    ...(selected === undefined || !rows.some(row => row.id === actionMenuItemId(selected))
      ? {}
      : { selected: actionMenuItemId(selected) }),
    actions,
  }
  return ui.col({ key: `session-browser-actions-layer-${panel.serial}-${panel.pageVisit}` }, ui.picker(props))
}

/** The same-layer View Options page: three native group headers over the eight
 *  candidate rows. `select` only highlights; the explicit Activate/Select/Enter
 *  applies exactly the addressed option and returns to the SAME Browse context.
 *  Group headers are native `PickerGroup`s, never selectable items. */
function viewLayer(panel: SessionBrowserPanel): Node {
  const page = panel.viewPage
  if (page === undefined) return ui.col({ key: `session-browser-view-empty-${panel.serial}` })
  const rows: PickerItem[] = SESSION_BROWSER_VIEW_OPTIONS.map((option) => ({
    id: option.id,
    label: sessionBrowserViewOptionLabel(option),
  }))
  const order: Array<string | PickerGroup> = []
  let section: string | undefined
  for (const option of SESSION_BROWSER_VIEW_OPTIONS) {
    if (option.section !== section) {
      section = option.section
      order.push({
        group: `view-section:${option.section.toLowerCase()}`,
        label: option.section,
        count: SESSION_BROWSER_VIEW_OPTIONS.filter(candidate => candidate.section === option.section).length,
      })
    }
    order.push(option.id)
  }
  const actions = footerActions(panel).map((action): PickerAction => ({
    id: action.id,
    label: action.base === focusedFooter(panel) && panel.zone === 'footer' ? `${action.label} [Enter]` : action.label,
    ...(action.primary === true ? { primary: true } : {}),
  }))
  const props: PickerProps & { readonly key: string } = {
    key: `session-browser-menu-${panel.serial}-${panel.pageVisit}`,
    title: 'View Options',
    layout: 'rows',
    size: 'md',
    preview: 'none',
    noun: 'options',
    focus: panel.zone === 'list' ? 'list' : undefined,
    state: 'ready',
    total: rows.length,
    items: rows,
    order,
    selected: SESSION_BROWSER_VIEW_OPTIONS[Math.min(Math.max(0, page.index), VIEW_OPTION_COUNT - 1)]!.id,
    current: currentSessionBrowserViewOptionIds(
      effectiveGroupMode(panel),
      effectiveSortMode(panel),
      panel.snapshot.archiveFilter ?? 'hide',
    ),
    actions,
  }
  return ui.col({ key: `session-browser-view-layer-${panel.serial}-${panel.pageVisit}` }, ui.picker(props))
}

/** The read-only Session Details Reader, built from the SAME shared display
 *  groups as the PiTUI Inspector. Identity stays its own first group; every
 *  short-fact group paints as ONE native `kv` grid when the pane negotiated it,
 *  and the complete per-fact text rows otherwise (the client owns value wrapping,
 *  so an unbroken ID or long cwd stays whole). The Host Search excerpt is Host
 *  content read as prose and therefore always keeps a complete wrapped `ui.text`.
 *
 *  Same-id Inspector data updates the SAME reading identity (same overlay/body/
 *  scroll key); only a real page/selection change opens a new reading.
 */
function detailReader(
  panel: SessionBrowserPanel,
  bind: (intent: BrowserIntent) => () => void,
  nativeKv: boolean,
): Node {
  const view = inspectorView(panel)
  const scope = `${panel.serial}-${panel.readerEpoch}`
  const bodyKey = `${DETAILS_BODY_KEY_PREFIX}${scope}`
  const groups: readonly SessionInspectorGroup[] = view === undefined
    ? []
    : [
        {
          id: 'identity',
          head: 'Identity',
          facts: [
            { label: 'Session ID', value: view.fullId },
            { label: 'Title', value: view.title },
            { label: 'State', value: view.identityState },
          ],
        },
        ...view.groups,
      ]
  return ui.col(
    { key: `session-browser-reader-layer-${panel.serial}` },
    ui.overlay(
      { key: `session-browser-reader-${scope}`, head: 'Session details', size: 'lg', modal: true },
      ui.row(
        { key: `session-browser-back-${scope}`, onClick: bind({ kind: 'back' }) },
        ui.text(span('← Back to sessions · Esc', 'accent')),
      ),
      ui.col(
        { key: bodyKey, gap: 'xs' },
        ...(view === undefined
          ? [ui.text(span('The selected session is no longer available.', 'muted'))]
          : [
              ui.text(sanitizeTerminalText(view.title)),
              ui.text(span(sanitizeTerminalText(view.stateLabel), 'muted')),
              ...(view.notice === ''
                ? []
                : [ui.text(span(sanitizeTerminalText(view.notice), view.state === 'error' ? 'error' : 'muted'))]),
              ...groups.map((group) => ui.col(
                { key: `session-browser-group-${group.id}`, gap: 'xs' },
                ui.text(span(sanitizeTerminalText(group.head), 'muted')),
                ...(nativeKv && group.prose !== true
                  ? [ui.kv({
                      key: `session-browser-kv-${group.id}`,
                      layout: 'grid',
                      items: group.facts.map((fact) => ({
                        k: sanitizeTerminalText(fact.label),
                        v: sanitizeTerminalText(fact.value),
                      })),
                    })]
                  : group.facts.flatMap((fact) => [
                      ui.text(span(sanitizeTerminalText(fact.label), 'muted')),
                      ui.text({ wrap: 'word' }, sanitizeTerminalText(fact.value)),
                    ])),
              )),
            ])
      ),
    ),
  )
}

/** The Stop-and-Archive danger page: the SAME layer, the exact target, the real
 *  Host activity families and both risks before any control. Cancel is the
 *  initial focus; `Stop & Archive` is committed only while the exact decision
 *  (including the still-painted target) can be read in THIS frame. */
const CONFIRM_CANCEL_ACTION = 'session-browser-confirm-cancel'
const CONFIRM_STOP_ACTION = 'session-browser-confirm-stop'
const CONFIRM_REMOVE_ACTION = 'session-browser-confirm-remove'

/** Whether the Folder confirm page can still paint its exact Folder and the
 *  owning callback for its kind. When the Folder left the accepted Browse
 *  corpus nothing may be committed for it. */
function folderConfirmTargetPainted(panel: SessionBrowserPanel, confirm: FolderConfirmPage): boolean {
  return panel.folderConfirmPage === confirm
    && folderTargetVisible(panel, confirm.workspaceId)
    && (confirm.kind === 'archive-all'
      ? panel.request.onArchiveAllWorkspaceSessions !== undefined
      : panel.request.onRemoveWorkspace !== undefined)
}

function confirmLayer(panel: SessionBrowserPanel): Node {
  const folderConfirm = panel.folderConfirmPage
  if (folderConfirm !== undefined) {
    const scope = `${panel.serial}-${panel.pageVisit}`
    const archiveAll = folderConfirm.kind === 'archive-all'
    const confirmPainted = folderConfirmTargetPainted(panel, folderConfirm)
    return ui.col(
      { key: `session-browser-confirm-layer-${scope}` },
      ui.overlay(
        { key: `session-browser-confirm-${scope}`, head: archiveAll ? 'Archive all sessions?' : 'Remove workspace?', size: 'md', modal: true },
        ui.col(
          { key: `session-browser-confirm-body-${scope}`, gap: 'xs' },
          ui.text({ wrap: 'word' }, span(`Target: ${sanitizeTerminalText(folderConfirm.title)} · ${sanitizeTerminalText(folderConfirm.path)}`, 'accent')),
          ...(archiveAll
            ? [
                ui.text({ wrap: 'word' }, span('Archives all unarchived sessions in this workspace and removes their pins.', 'muted')),
                ui.text({ wrap: 'word' }, span('Active sessions block this action; files on disk are never modified.', 'muted')),
              ]
            : [
                ui.text({ wrap: 'word' }, span('Removes the registration, not files or sessions.', 'muted')),
                ui.text({ wrap: 'word' }, span('Does not stop running tasks.', 'muted')),
              ]),
          ...(confirmPainted ? [] : [ui.text({ wrap: 'word' }, span(archiveAll
            ? 'This Workspace is no longer in this view; archiving is unavailable.'
            : 'This Workspace is no longer in this view; removal is unavailable.', 'error'))]),
          ...(folderConfirm.busy
            ? [ui.text(span(archiveAll ? 'Archiving all sessions…' : 'Removing registration…', 'muted'))]
            : [
                ui.button({
                  key: `session-browser-confirm-cancel-${scope}`,
                  text: `Cancel${folderConfirm.index === 0 ? ' [Enter]' : ''}`,
                  ...(folderConfirm.index === 0 ? { variant: 'primary' as const } : {}),
                  actions: { click: CONFIRM_CANCEL_ACTION },
                }),
                ...(confirmPainted
                  ? [ui.button({
                      key: `session-browser-confirm-remove-${scope}`,
                      text: `${archiveAll ? 'Archive all sessions' : 'Remove'}${folderConfirm.index === 1 ? ' [Enter]' : ''}`,
                      variant: 'danger' as const,
                      actions: { click: CONFIRM_REMOVE_ACTION },
                    })]
                  : []),
              ]),
        ),
      ),
    )
  }
  const confirm = panel.confirmPage
  if (confirm === undefined) return ui.col({ key: `session-browser-confirm-empty-${panel.serial}` })
  const scope = `${panel.serial}-${panel.pageVisit}`
  const identity = confirm.title === undefined
    ? sanitizeTerminalText(confirm.sessionId)
    : `${sanitizeTerminalText(confirm.title)} · ${sanitizeTerminalText(confirm.sessionId)}`
  const stopPainted = confirmTargetPainted(panel, confirm) && panel.request.onConfirmArchiveStop !== undefined
  return ui.col(
    { key: `session-browser-confirm-layer-${scope}` },
    ui.overlay(
      { key: `session-browser-confirm-${scope}`, head: 'Stop and archive?', size: 'lg', modal: true },
      ui.col(
        { key: `session-browser-confirm-body-${scope}`, gap: 'xs' },
        ui.text({ wrap: 'word' }, span(`Target: ${identity}`, 'accent')),
        ui.text({ wrap: 'word' }, span(sanitizeTerminalText(archiveActivitySummary(confirm.activity)), 'muted')),
        ui.text({ wrap: 'word' }, span('Work will be requested to stop. Queued input may be discarded.', 'muted')),
        ui.text({ wrap: 'word' }, span('Session history will be retained.', 'muted')),
        ...(stopPainted ? [] : [ui.text({ wrap: 'word' }, span('The selected session is no longer in this view; stopping is unavailable.', 'error'))]),
        ...(confirm.busy
          ? [ui.text(span('Requesting stop and archive…', 'muted'))]
          : [
              ui.button({
                key: `session-browser-confirm-cancel-${scope}`,
                text: `Cancel${confirm.index === 0 ? ' [Enter]' : ''}`,
                ...(confirm.index === 0 ? { variant: 'primary' as const } : {}),
                actions: { click: CONFIRM_CANCEL_ACTION },
              }),
              ...(stopPainted
                ? [ui.button({
                    key: `session-browser-confirm-stop-${scope}`,
                    text: `Stop & Archive${confirm.index === 1 ? ' [Enter]' : ''}`,
                    variant: 'danger' as const,
                    actions: { click: CONFIRM_STOP_ACTION },
                  })]
                : []),
            ]),
      ),
    ),
  )
}

function layer(
  panel: SessionBrowserPanel,
  bind: (intent: BrowserIntent) => () => void,
  nativeKv: boolean,
): Node {
  switch (panel.page) {
    case 'details': return detailReader(panel, bind, nativeKv)
    case 'actions': return actionsLayer(panel)
    case 'view': return viewLayer(panel)
    case 'rename': return renameLayer(panel)
    case 'confirm': return confirmLayer(panel)
    case 'browse': return pickerLayer(panel, nativeKv)
  }
}

export class TspSessionBrowser {
  private readonly surfaceId: string
  private readonly render: () => void
  private readonly canInteract: () => boolean
  private readonly notify: SessionBrowserPresentation['notify']
  private readonly nativeScroll: (id: string, to: ScrollTo) => void
  private readonly scrollSupported: boolean
  /** Whether the pane negotiated the read-only `kv` kind. Like `scrollSupported`
   *  it is a fixed mount-time capability of the pane, NOT panel state: it is never
   *  part of a snapshot or a draft a re-read can rewrite. */
  private readonly nativeKv: boolean
  private panel: SessionBrowserPanel | undefined
  private serial = 0
  private suspended = false
  private targets = new Map<string, EventTarget>()
  private readerBodyId: string | undefined

  constructor(deps: {
    surfaceId: string
    render(): void
    canInteract(): boolean
    notify: SessionBrowserPresentation['notify']
    nativeScroll(id: string, to: ScrollTo): void
    scrollSupported: boolean
    nativeKv: boolean
  }) {
    this.surfaceId = deps.surfaceId
    this.render = deps.render
    this.canInteract = deps.canInteract
    this.notify = deps.notify
    this.nativeScroll = deps.nativeScroll
    this.scrollSupported = deps.scrollSupported
    this.nativeKv = deps.nativeKv
  }

  readonly presentation: SessionBrowserPresentation = {
    open: (request) => this.open(request),
    notify: (message, kind) => this.notify(message, kind),
  }

  private current(): SessionBrowserPanel | undefined {
    const panel = this.panel
    if (panel === undefined || panel.disposed) return undefined
    if (!panel.request.subject.isCurrent()) {
      this.retire()
      return undefined
    }
    return panel
  }

  private open(request: SessionBrowserPanelRequest): SessionBrowserPanelHandle {
    this.retire()
    const panel: SessionBrowserPanel = {
      serial: ++this.serial,
      request,
      nextCreateWorkspaceId: request.subject.currentWorkspaceId,
      revision: 0,
      disposed: false,
      page: 'browse',
      zone: 'list',
      footerFocus: 'close',
      pageVisit: 0,
      selected: undefined,
      selectedItem: undefined,
      directoryEntry: request.initialDirectoryEntry === true,
      directoryPath: request.initialDirectoryPath ?? '',
      directoryCursor: request.initialDirectoryPath?.length ?? 0,
      directorySubmitting: false,
      unarchivePending: undefined,
      renameTitle: '',
      renameCursor: 0,
      renameSubmitting: false,
      renameIntent: undefined,
      actionsPage: undefined,
      viewPage: undefined,
      confirmPage: undefined,
      folderConfirmPage: undefined,
      query: '',
      cursor: 0,
      queryEdited: false,
      initialQueryApplied: false,
      readerEpoch: 0,
      snapshot: EMPTY_SNAPSHOT,
      previousBrowse: undefined,
      expandedWorkspaces: new Map(),
      historyLimits: new Map(),
    }
    this.panel = panel
    this.change(panel)
    return {
      isDisposed: () => panel.disposed,
      setSnapshot: (snapshot, options) => {
        if (this.current() !== panel) return
        if (options?.inspectorOnly === true) {
          // Presentation-only Inspector data: store the full snapshot and repaint
          // only when a real visible consumer (the selected native preview or the
          // Details reading) can show it. Never advance the native revision,
          // invalidate a painted action token, normalize the selection or create
          // a new reading identity.
          panel.snapshot = snapshot
          if (!this.suspended && (panel.page === 'details' || selectedSessionRow(panel) !== undefined)) this.render()
          return
        }
        if (options?.initialQuery !== undefined && !panel.initialQueryApplied) {
          panel.initialQueryApplied = true
          if (!panel.queryEdited) {
            panel.query = options.initialQuery
            panel.cursor = options.initialQuery.length
          }
        }
        panel.snapshot = snapshot
        normalize(panel)
        // An EXTERNAL accepted order re-projects the open Folder menu from the
        // SAME order its position line reads, so the painted verbs and the
        // decisions a new gesture commits are one fact. A page still waiting
        // for its own Move's follow keeps the menu the user chose: the arriving
        // snapshot may be unrelated, and it must neither fake that settlement
        // nor offer a next Move against an order that has not landed.
        this.reprojectOpenFolderMenu(panel)
        this.change(panel)
      },
      close: () => this.close(panel, false),
    }
  }

  private release(panel: SessionBrowserPanel, notifyOwner: boolean): void {
    if (panel.disposed) return
    panel.disposed = true
    panel.snapshot = EMPTY_SNAPSHOT
    panel.query = ''
    panel.selected = undefined
    // A follow-only Move wait belongs to this panel: releasing it ends the
    // wait (the dispatched official write stays as ACKed).
    retireActionsPage(panel)
    panel.viewPage = undefined
    panel.confirmPage = undefined
    if (this.panel === panel) {
      this.panel = undefined
      this.targets.clear()
      this.readerBodyId = undefined
    }
    if (notifyOwner) panel.request.onClose()
  }

  private close(panel: SessionBrowserPanel, notifyOwner: boolean): void {
    this.release(panel, notifyOwner)
    this.render()
  }

  retire(): void {
    const panel = this.panel
    if (panel === undefined) return
    this.release(panel, true)
  }

  isOpen(): boolean {
    return this.current() !== undefined
  }

  suspend(): void {
    if (!this.suspended) {
      this.suspended = true
      if (this.panel !== undefined) this.panel.revision++
      this.targets.clear()
      this.readerBodyId = undefined
      // PR2: a hidden page never keeps the selected-Session exact read alive.
      // The state is committed above before the owner is told to clear.
      const panel = this.panel
      if (panel !== undefined && !panel.disposed) panel.request.onInspectorSelection?.(undefined)
    }
  }

  desiredFocusId(): string | undefined {
    return this.targets.keys().next().value
  }

  private change(panel: SessionBrowserPanel): void {
    normalize(panel)
    panel.revision++
    if (this.panel === panel && !panel.disposed) this.render()
  }

  private updateQuery(panel: SessionBrowserPanel, query: string, cursor: number): void {
    const textChanged = query !== panel.query
    const wasSearching = queryMode(panel)
    const willSearch = sanitizeSessionSearchInput(query) !== ''
    if (!wasSearching && willSearch) {
      panel.previousBrowse = { selected: panel.selected, selectedItem: panel.selectedItem }
      // Cards contain no Folder row: the prior typed Folder must not survive as
      // an invisible target for Folder-only Footer actions. The restored browse
      // selection lives in `previousBrowse`.
      panel.selected = undefined
      panel.selectedItem = undefined
    } else if (wasSearching && !willSearch) {
      const previous = panel.previousBrowse
      panel.selected = previous?.selected
      panel.selectedItem = previous?.selectedItem
      panel.previousBrowse = undefined
    }
    panel.query = query
    panel.cursor = cursor
    panel.zone = 'list'
    const revision = panel.revision
    if (textChanged) {
      panel.queryEdited = true
      panel.request.onQueryChange(query)
    }
    if (this.panel !== panel || panel.disposed) return
    if (panel.revision === revision) this.change(panel)
  }

  // ── same-layer page transitions ──────────────────────────────────────────

  private openActions(panel: SessionBrowserPanel): void {
    if (this.current() !== panel) return
    const target = captureMenuTarget(panel)
    const items = actionMenuItems(panel, target)
    if (items.length === 0) return
    panel.actionsPage = { target, items, selected: items[0], busy: false, pending: undefined, moveDecisions: captureMoveDecisions(panel, target), follow: undefined }
    panel.page = 'actions'
    panel.pageVisit += 1
    panel.zone = 'list'
    panel.footerFocus = 'back'
    this.change(panel)
  }

  private openView(panel: SessionBrowserPanel): void {
    if (this.current() !== panel) return
    if (panel.request.initialDirectoryChooser === true) return
    if (panel.request.onSetViewOption === undefined) return
    retireActionsPage(panel)
    panel.viewPage = { index: 0 }
    panel.page = 'view'
    panel.pageVisit += 1
    panel.zone = 'list'
    panel.footerFocus = 'back'
    this.change(panel)
  }

  private closeMenuPage(panel: SessionBrowserPanel): void {
    // A running official mutation owns the page until its real settlement;
    // Back/Esc must not clear the page and reopen the same write entry. A
    // follow-only wait (the Move ACK already proved the write) is not a
    // mutation: leaving simply ends the wait.
    if (panel.actionsPage?.busy === true) return
    panel.page = 'browse'
    retireActionsPage(panel)
    panel.viewPage = undefined
    panel.confirmPage = undefined
    panel.folderConfirmPage = undefined
    panel.zone = 'list'
    panel.footerFocus = 'close'
    this.change(panel)
  }

  /** End a pending follow-only wait when its Folder page retires. The
   *  dispatched official write stays exactly as ACKed. */
  /** Open the same-layer raw title editor for the exact Actions target. */
  private openRename(panel: SessionBrowserPanel, page: ActionsPage, admission: { readonly intent: SessionRenameIntent; readonly title: SessionBrowserRenameTitle }): void {
    if (panel.page !== 'actions' || panel.actionsPage !== page || page.busy) return
    const target = page.target
    if (target.sessionId === undefined || panel.request.onRenameSession === undefined) return
    const row = selectedSessionRow(panel)
    if (row === undefined || row.id !== target.sessionId) return
    panel.renameIntent = admission.intent
    panel.renameTitle = admission.title.kind === 'known' ? admission.title.value : ''
    panel.renameCursor = panel.renameTitle.length
    panel.renameSubmitting = false
    panel.page = 'rename'
    panel.pageVisit += 1
    // No footer exists on this page, so no footer focus is initialized; the
    // zone stays `list` so Enter/Esc/edit keys always reach the editor.
    panel.zone = 'list'
    this.change(panel)
  }

  /** SB-5: open the same-layer editor over the RAW official Folder title. */
  private openFolderRename(panel: SessionBrowserPanel, page: ActionsPage): void {
    if (panel.page !== 'actions' || panel.actionsPage !== page || page.busy) return
    const target = page.target
    if (target.folderWorkspaceId === undefined || panel.request.onRenameWorkspace === undefined) return
    if (!folderMenuViewCurrent(panel, page) || !folderTargetVisible(panel, target.folderWorkspaceId)) return
    const folder = panel.snapshot.workspace?.facts.find(fact => fact.workspaceId === target.folderWorkspaceId)
    if (folder === undefined) return
    panel.renameIntent = undefined
    panel.renameTitle = folder.title
    panel.renameCursor = panel.renameTitle.length
    panel.renameSubmitting = false
    panel.page = 'rename'
    panel.pageVisit += 1
    panel.zone = 'list'
    this.change(panel)
  }

  private closeRename(panel: SessionBrowserPanel, backToActions: boolean): void {
    if (panel.renameSubmitting) return
    if (backToActions && panel.actionsPage !== undefined) {
      panel.page = 'actions'
      panel.pageVisit += 1
      panel.zone = 'list'
      panel.footerFocus = 'back'
      this.reprojectOpenFolderMenu(panel)
    } else {
      panel.page = 'browse'
      retireActionsPage(panel)
      panel.viewPage = undefined
      panel.confirmPage = undefined
      panel.folderConfirmPage = undefined
      panel.zone = 'list'
      panel.footerFocus = 'close'
    }
    panel.renameIntent = undefined
    this.change(panel)
  }

  private saveRename(panel: SessionBrowserPanel): void {
    const page = panel.actionsPage
    const target = page?.target
    if (panel.page !== 'rename' || page === undefined || panel.renameSubmitting) return
    if (target?.folderWorkspaceId !== undefined) {
      this.saveFolderRename(panel, page)
      return
    }
    const run = panel.request.onRenameSession
    const intent = panel.renameIntent
    if (target?.sessionId === undefined || intent === undefined || run === undefined) return
    const rawTitle = panel.renameTitle
    if (rawTitle.trim() === '') {
      this.notify('Session title must contain visible characters', 'error')
      return
    }
    const selected = selectedSessionRow(panel)
    if (selected === undefined || selected.id !== target.sessionId) {
      this.closeRename(panel, false)
      this.notify('Rename unavailable — view changed', 'error')
      return
    }
    panel.renameSubmitting = true
    this.change(panel)
    // Reentrant final seat: a repaint may have retired the page/target or
    // replaced this editor. The ORIGINAL intent is never retargeted.
    const liveSeat = (): boolean => this.current() === panel
      && panel.page === 'rename' && panel.actionsPage === page
      && panel.renameIntent === intent && selectedSessionRow(panel)?.id === target.sessionId
      && this.canInteract()
    if (!liveSeat()) {
      panel.renameSubmitting = false
      panel.renameIntent = undefined
      this.closeRename(panel, false)
      this.notify('Rename unavailable — view changed', 'error')
      return
    }
    let pending: Promise<SessionRenameActionOutcome>
    try {
      pending = run(intent, rawTitle, liveSeat)
    } catch (error) {
      panel.renameSubmitting = false
      this.notify(sanitizeTerminalText(safeErrorMessage(error)), 'error')
      this.change(panel)
      return
    }
    pending.then(
      (outcome) => {
        if (this.current() !== panel) return
        panel.renameSubmitting = false
        if (panel.page !== 'rename' || panel.actionsPage !== page) {
          this.notify(renameOutcomeNotice(outcome), renameOutcomeIsError(outcome) ? 'error' : 'info')
          return
        }
        if (outcome.kind === 'refused' || outcome.kind === 'busy') {
          this.notify(outcome.notice, 'error')
          this.change(panel)
          return
        }
        this.finishMenuPage(panel, renameOutcomeNotice(outcome), renameOutcomeIsError(outcome) ? 'error' : 'info')
      },
      (error: unknown) => {
        if (this.current() !== panel) return
        panel.renameSubmitting = false
        this.notify(sanitizeTerminalText(safeErrorMessage(error)), 'error')
        this.change(panel)
      },
    )
  }

  /** SB-5: save the Folder title through the shared owner. A real refusal
   *  keeps the user's edit; a retired page reports its result through the
   *  notice path only. */
  private saveFolderRename(panel: SessionBrowserPanel, page: ActionsPage): void {
    const target = page.target
    const run = panel.request.onRenameWorkspace
    if (target.folderWorkspaceId === undefined || run === undefined || panel.renameSubmitting) return
    const rawTitle = panel.renameTitle
    if (rawTitle.trim() === '') {
      this.notify('Workspace title must contain visible characters', 'error')
      return
    }
    if (!folderMenuViewCurrent(panel, page) || !folderTargetVisible(panel, target.folderWorkspaceId)) {
      this.closeRename(panel, false)
      this.notify('Rename unavailable — view changed', 'error')
      return
    }
    panel.renameSubmitting = true
    this.change(panel)
    const liveSeat = (): boolean => this.current() === panel
      && panel.page === 'rename' && panel.actionsPage === page
      && folderMenuViewCurrent(panel, page) && folderTargetVisible(panel, target.folderWorkspaceId)
      && this.canInteract()
    if (!liveSeat()) {
      panel.renameSubmitting = false
      this.closeRename(panel, false)
      this.notify('Rename unavailable — view changed', 'error')
      return
    }
    let pending: Promise<WorkspaceActionOutcome>
    try {
      pending = run(folderTargetOf(target), rawTitle, liveSeat)
    } catch (error) {
      panel.renameSubmitting = false
      this.notify(sanitizeTerminalText(safeErrorMessage(error)), 'error')
      this.change(panel)
      return
    }
    pending.then(
      (outcome) => {
        if (this.current() !== panel) return
        panel.renameSubmitting = false
        if (panel.page !== 'rename' || panel.actionsPage !== page) {
          this.notify(folderOutcomeNotice(outcome, 'Rename'), folderOutcomeIsError(outcome) ? 'error' : 'info')
          return
        }
        if (outcome.kind === 'refused' || outcome.kind === 'busy') {
          this.notify(outcome.notice, 'error')
          this.change(panel)
          return
        }
        this.finishMenuPage(panel, folderOutcomeNotice(outcome, 'Rename'), folderOutcomeIsError(outcome) ? 'error' : 'info')
      },
      (error: unknown) => {
        if (this.current() !== panel) return
        panel.renameSubmitting = false
        this.notify(sanitizeTerminalText(safeErrorMessage(error)), 'error')
        this.change(panel)
      },
    )
  }

  private openConfirm(panel: SessionBrowserPanel, page: ActionsPage, activity: readonly SessionArchiveActivity[]): void {    if (page.target.sessionId === undefined) return
    panel.confirmPage = {
      sessionId: page.target.sessionId,
      title: page.target.title,
      viewRevision: page.target.viewRevision,
      activity,
      index: 0,
      busy: false,
    }
    panel.page = 'confirm'
    panel.pageVisit += 1
    panel.zone = 'list'
    this.change(panel)
  }

  private closeConfirm(panel: SessionBrowserPanel): void {
    const actions = panel.actionsPage
    if (panel.folderConfirmPage !== undefined) {
      panel.folderConfirmPage = undefined
      if (actions !== undefined && actions.target.folderWorkspaceId !== undefined) {
        panel.page = 'actions'
        panel.zone = 'list'
        panel.footerFocus = 'back'
        this.reprojectOpenFolderMenu(panel)
      } else {
        panel.page = 'browse'
        panel.zone = 'list'
        panel.footerFocus = 'close'
      }
      this.change(panel)
      return
    }
    panel.confirmPage = undefined
    if (actions !== undefined) {
      panel.page = 'actions'
      panel.zone = 'list'
      panel.footerFocus = 'back'
    } else {
      panel.page = 'browse'
      panel.zone = 'list'
      panel.footerFocus = 'close'
    }
    this.change(panel)
  }

  /** Finish an Actions-page operation: return to Browse and report the ONE
   *  operation result. The page state is committed BEFORE any notice sink. */
  private finishMenuPage(panel: SessionBrowserPanel, notice: string | undefined, kind: 'info' | 'error' = 'info'): void {
    panel.page = 'browse'
    retireActionsPage(panel)
    panel.viewPage = undefined
    panel.confirmPage = undefined
    panel.folderConfirmPage = undefined
    panel.zone = 'list'
    panel.footerFocus = 'close'
    this.change(panel)
    if (notice !== undefined) this.notify(notice, kind)
  }

  private settleArchiveOutcome(
    panel: SessionBrowserPanel,
    page: ActionsPage,
    outcome: SessionArchiveActionOutcome,
    item: ActionMenuItem,
  ): void {
    if (this.current() !== panel) return
    if (panel.actionsPage !== page) {
      // The accepted roster retired this page while the mutation was in flight.
      // The operation still owns its ONE terminal result; deliver it through the
      // existing notice path without touching the successor page/selection or
      // reopening a danger confirmation for the retired target.
      this.notify(menuOutcomeNotice(outcome, item), archiveOutcomeIsError(outcome) ? 'error' : 'info')
      return
    }
    page.busy = false
    page.pending = undefined
    if (outcome.kind === 'needs-confirmation') {
      this.openConfirm(panel, page, outcome.activity)
      return
    }
    this.finishMenuPage(panel, menuOutcomeNotice(outcome, item), archiveOutcomeIsError(outcome) ? 'error' : 'info')
  }

  private failMenuPage(panel: SessionBrowserPanel, page: ActionsPage, error: unknown): void {
    if (this.current() !== panel) return
    const notice = sanitizeTerminalText(safeErrorMessage(error))
    if (panel.actionsPage !== page) {
      this.notify(notice, 'error')
      return
    }
    page.busy = false
    page.pending = undefined
    this.finishMenuPage(panel, notice, 'error')
  }

  private runArchiveItem(panel: SessionBrowserPanel, page: ActionsPage, item: 'archive' | 'unarchive'): void {
    if (page.busy || (panel.unarchivePending !== undefined && panel.unarchivePending === page.target.sessionId)
      || page.target.sessionId === undefined) return
    const run = item === 'archive' ? panel.request.onArchiveSession : panel.request.onUnarchiveSession
    if (run === undefined) return
    page.busy = true
    page.pending = item
    this.change(panel)
    let pending: Promise<SessionArchiveActionOutcome>
    try {
      pending = run(page.target.sessionId, page.target.viewRevision)
    } catch (error) {
      this.failMenuPage(panel, page, error)
      return
    }
    pending.then(
      (outcome) => this.settleArchiveOutcome(panel, page, outcome, item),
      (error: unknown) => this.failMenuPage(panel, page, error),
    )
  }

  /** SB-4A: pin/unpin the SAME captured target through the ONE root action
   *  owner. `select`/`activate` only highlight; only `Select`/Enter/`p` commit. */
  private runPinItem(panel: SessionBrowserPanel, page: ActionsPage, item: 'pin' | 'unpin'): void {
    if (page.busy || page.target.sessionId === undefined) return
    const run = item === 'pin' ? panel.request.onPinSession : panel.request.onUnpinSession
    if (run === undefined) return
    page.busy = true
    page.pending = item
    this.change(panel)
    // `change`/`render` may synchronously retire the page, suspend the seat or
    // report a selection callback. Re-admit the exact page, captured revision,
    // target and pin/archive facts in ONE synchronous cut immediately before
    // dispatch; a reentrant retirement/seat change dispatches nothing.
    if (!this.pinAdmissionCurrent(panel, page)) {
      if (this.current() === panel && panel.actionsPage === page) {
        page.busy = false
        page.pending = undefined
        this.finishMenuPage(panel, item === 'pin' ? 'Pin unavailable — view changed' : 'Unpin unavailable — view changed', 'error')
      }
      return
    }
    let pending: Promise<SessionArchiveActionOutcome>
    try {
      pending = run(page.target.sessionId, page.target.viewRevision)
    } catch (error) {
      this.failMenuPage(panel, page, error)
      return
    }
    pending.then(
      (outcome) => this.settleArchiveOutcome(panel, page, outcome, item),
      (error: unknown) => this.failMenuPage(panel, page, error),
    )
  }

  private pinAdmissionCurrent(panel: SessionBrowserPanel, page: ActionsPage): boolean {
    if (this.current() !== panel || !this.canInteract()) return false
    if (panel.page !== 'actions' || panel.actionsPage !== page || page.target.sessionId === undefined) return false
    const workspace = panel.snapshot.workspace
    if (workspace === undefined || !workspace.baselineProven) return false
    if (workspace.revision !== page.target.viewRevision) return false
    const row = visibleRows(panel).find(candidate => candidate.id === page.target.sessionId)
    if (row === undefined) return false
    return pinFactOf(panel, row) === page.target.pin && (row.archive ?? 'current') === page.target.archive
  }

  /** SB-4C: Fork the SAME captured target through the ONE shared root owner.
   *  `select`/`activate` only highlight; only `Select`/Enter/`f` commit. */
  private runForkItem(panel: SessionBrowserPanel, page: ActionsPage): void {
    if (page.busy || page.target.sessionId === undefined) return
    const run = panel.request.onForkSession
    if (run === undefined) return
    page.busy = true
    page.pending = 'fork'
    this.change(panel)
    // `change`/`render` may synchronously retire the page or suspend the seat.
    // Re-admit only the ORIGINAL page/seat/painted target; the accepted-row
    // query and live root archive are composed by the shared owner.
    if (!this.forkAdmissionCurrent(panel, page)) {
      if (this.current() === panel) {
        if (panel.actionsPage === page) {
          page.busy = false
          page.pending = undefined
          this.finishMenuPage(panel, 'Fork unavailable — view changed', 'error')
        } else {
          this.notify('Fork unavailable — view changed', 'error')
        }
      }
      return
    }
    const target: SessionForkTarget = {
      sessionId: page.target.sessionId,
      viewRevision: page.target.viewRevision,
      ...(page.target.formatStatus === undefined ? {} : { formatStatus: page.target.formatStatus }),
      ...(page.target.origin === undefined ? {} : { origin: page.target.origin }),
    }
    const liveSeat = (): boolean => this.forkAdmissionCurrent(panel, page)
    let pending: Promise<SessionForkActionOutcome>
    try {
      pending = run(target, liveSeat)
    } catch (error) {
      this.failForkMenuPage(panel, page, error)
      return
    }
    pending.then(
      (outcome) => this.settleForkOutcome(panel, page, outcome),
      (error: unknown) => this.failForkMenuPage(panel, page, error),
    )
  }

  private forkAdmissionCurrent(panel: SessionBrowserPanel, page: ActionsPage): boolean {
    if (this.current() !== panel || !this.canInteract()) return false
    if (panel.page !== 'actions' || panel.actionsPage !== page || page.target.sessionId === undefined) return false
    return visibleRows(panel).some(row => row.id === page.target.sessionId)
  }

  private failForkMenuPage(panel: SessionBrowserPanel, page: ActionsPage, error: unknown): void {
    if (this.current() !== panel) return
    // The shared owner already diagnosed the real pre-dispatch failure. A
    // retired page must not push that error into the current successor.
    if (panel.actionsPage !== page) return
    page.busy = false
    page.pending = undefined
    this.finishMenuPage(panel, sanitizeTerminalText(safeErrorMessage(error)), 'error')
  }

  private settleForkOutcome(panel: SessionBrowserPanel, page: ActionsPage, outcome: SessionForkActionOutcome): void {
    if (this.current() !== panel) return
    // A page retired while the Host work was in flight keeps its business
    // result out of the successor page; the canonical id remains in the
    // refreshed roster.
    if (panel.actionsPage !== page) return
    page.busy = false
    page.pending = undefined
    this.finishMenuPage(
      panel,
      forkOutcomeNotice(outcome),
      outcome.kind === 'forked' || outcome.kind === 'published-with-error' ? 'info' : 'error',
    )
  }

  private runCopyItem(panel: SessionBrowserPanel, page: ActionsPage): void {
    if (page.busy || page.target.sessionId === undefined) return
    const copy = panel.request.onCopySessionId
    if (copy === undefined) return
    const sessionId = page.target.sessionId
    page.busy = true
    page.pending = 'copy'
    this.change(panel)
    let pending: Promise<boolean>
    try {
      pending = copy(sessionId)
    } catch (error) {
      this.failMenuPage(panel, page, error)
      return
    }
    pending.then(
      (delivered) => {
        if (this.current() !== panel || panel.actionsPage !== page) return
        page.busy = false
        page.pending = undefined
        this.finishMenuPage(panel, delivered ? 'Session ID copied' : 'Copy failed', delivered ? 'info' : 'error')
      },
      (error: unknown) => this.failMenuPage(panel, page, error),
    )
  }

  /** The footer's ONE direct Unarchive gesture: one dispatch, one settlement,
   *  and no second dispatch while the first is in flight. */
  private runUnarchivePrimary(panel: SessionBrowserPanel): void {
    const row = selectedSessionRow(panel)
    if (row === undefined || row.archive !== 'archived' || panel.unarchivePending !== undefined) return
    const run = panel.request.onUnarchiveSession
    if (run === undefined) return
    const viewRevision = panel.snapshot.workspace?.revision ?? 0
    panel.unarchivePending = row.id
    this.change(panel)
    let pending: Promise<SessionArchiveActionOutcome>
    try {
      pending = run(row.id, viewRevision)
    } catch (error) {
      panel.unarchivePending = undefined
      this.finishMenuPage(panel, sanitizeTerminalText(safeErrorMessage(error)), 'error')
      return
    }
    pending.then(
      (outcome) => {
        if (this.current() !== panel) return
        panel.unarchivePending = undefined
        this.change(panel)
        this.notify(
          outcome.kind === 'stale'
            ? 'Archive unavailable — view changed'
            : outcome.kind === 'needs-confirmation'
              ? 'Not archived · Session is still active'
              : outcome.notice,
          outcome.kind === 'stale' || outcome.kind === 'needs-confirmation' || outcome.kind === 'refused'
            || outcome.kind === 'indeterminate' || outcome.kind === 'unavailable' || outcome.kind === 'busy'
            ? 'error'
            : 'info',
        )
      },
      (error: unknown) => {
        if (this.current() !== panel) return
        panel.unarchivePending = undefined
        this.change(panel)
        this.notify(sanitizeTerminalText(safeErrorMessage(error)), 'error')
      },
    )
  }

  private runConfirmStop(panel: SessionBrowserPanel): void {
    const confirm = panel.confirmPage
    if (panel.page !== 'confirm' || confirm === undefined || confirm.busy) return
    if (!confirmTargetPainted(panel, confirm)) return
    const run = panel.request.onConfirmArchiveStop
    if (run === undefined) return
    confirm.busy = true
    confirm.index = 1
    this.change(panel)
    let pending: Promise<SessionArchiveActionOutcome>
    try {
      pending = run(confirm.sessionId, confirm.viewRevision)
    } catch (error) {
      this.failConfirm(panel, confirm, error)
      return
    }
    pending.then(
      (outcome) => {
        if (this.current() !== panel) return
        if (panel.confirmPage !== confirm) {
          // The confirmation page was retired while the stop was in flight.
          // Report the ONE terminal result; never reopen a confirmation for the
          // gone target or mutate the successor page.
          this.notify(archiveOutcomeNotice(outcome), archiveOutcomeIsError(outcome) ? 'error' : 'info')
          return
        }
        this.finishMenuPage(panel, archiveOutcomeNotice(outcome),
          archiveOutcomeIsError(outcome) ? 'error' : 'info')
      },
      (error: unknown) => this.failConfirm(panel, confirm, error),
    )
  }

  private failConfirm(panel: SessionBrowserPanel, confirm: ConfirmPage, error: unknown): void {
    if (this.current() !== panel) return
    const notice = sanitizeTerminalText(safeErrorMessage(error))
    if (panel.confirmPage !== confirm) {
      this.notify(notice, 'error')
      return
    }
    confirm.busy = false
    this.finishMenuPage(panel, notice, 'error')
  }

  // ── SB-5: Folder move / remove through the shared action owner ───────────

  /** Open the Folder danger confirmation for the exact Folder page. */
  private openFolderConfirm(panel: SessionBrowserPanel, page: ActionsPage, kind: FolderConfirmPage['kind']): void {
    const target = page.target
    const run = kind === 'archive-all'
      ? panel.request.onArchiveAllWorkspaceSessions
      : panel.request.onRemoveWorkspace
    if (target.folderWorkspaceId === undefined || run === undefined) return
    if (!folderMenuViewCurrent(panel, page) || !folderTargetVisible(panel, target.folderWorkspaceId)) return
    const folder = panel.snapshot.workspace?.facts.find(fact => fact.workspaceId === target.folderWorkspaceId)
    if (folder === undefined) return
    panel.folderConfirmPage = {
      kind,
      workspaceId: folder.workspaceId,
      title: folder.title,
      path: folder.path,
      viewRevision: target.viewRevision,
      index: 0,
      busy: false,
    }
    panel.page = 'confirm'
    panel.pageVisit += 1
    panel.zone = 'list'
    this.change(panel)
  }

  /** The ONE explicit Folder confirmation: dispatch only while the exact
   *  Folder is still painted; the shared owner re-proves root/target at the
   *  real cut. */
  private runFolderConfirm(panel: SessionBrowserPanel): void {
    const confirm = panel.folderConfirmPage
    if (panel.page !== 'confirm' || confirm === undefined || confirm.busy) return
    if (!folderConfirmTargetPainted(panel, confirm)) return
    const run = confirm.kind === 'archive-all'
      ? panel.request.onArchiveAllWorkspaceSessions
      : panel.request.onRemoveWorkspace
    if (run === undefined) return
    const verb = confirm.kind === 'archive-all' ? 'Archive' : 'Remove'
    confirm.busy = true
    confirm.index = 1
    this.change(panel)
    const liveSeat = (): boolean => this.current() === panel && panel.page === 'confirm'
      && panel.folderConfirmPage === confirm && folderConfirmTargetPainted(panel, confirm) && this.canInteract()
    let pending: Promise<WorkspaceActionOutcome>
    try {
      pending = run({ workspaceId: confirm.workspaceId, viewRevision: confirm.viewRevision }, liveSeat)
    } catch (error) {
      this.failFolderConfirm(panel, confirm, error)
      return
    }
    pending.then(
      (outcome) => {
        if (this.current() !== panel) return
        if (panel.folderConfirmPage !== confirm) {
          this.notify(folderOutcomeNotice(outcome, verb), folderOutcomeIsError(outcome) ? 'error' : 'info')
          return
        }
        this.finishMenuPage(panel, folderOutcomeNotice(outcome, verb), folderOutcomeIsError(outcome) ? 'error' : 'info')
      },
      (error: unknown) => this.failFolderConfirm(panel, confirm, error),
    )
  }

  private failFolderConfirm(panel: SessionBrowserPanel, confirm: FolderConfirmPage, error: unknown): void {
    if (this.current() !== panel) return
    const notice = sanitizeTerminalText(safeErrorMessage(error))
    if (panel.folderConfirmPage !== confirm) {
      this.notify(notice, 'error')
      return
    }
    confirm.busy = false
    this.finishMenuPage(panel, notice, 'error')
  }

  /** ONE registry-order move. `select`/`activate` only highlight; the shared
   *  owner derives the anchor from the SAME captured order and refuses the
   *  move if an external reorder already changed the neighbour relation. A
   *  settled ACK keeps this menu; while its follow has not landed the page is
   *  NOT busy (Back/Close is legal) and a second Move waits. */
  private runFolderMove(panel: SessionBrowserPanel, page: ActionsPage, direction: WorkspaceMoveDirection): void {
    const target = page.target
    const run = panel.request.onMoveWorkspace
    if (page.busy || page.follow !== undefined || target.folderWorkspaceId === undefined || run === undefined) return
    if (!folderMoveOffered(panel, target, direction)) return
    const expectedAnchor = page.moveDecisions[direction]
    if (expectedAnchor === undefined) return
    page.busy = true
    page.pending = direction === 'up' ? 'move-up' : 'move-down'
    this.change(panel)
    const liveSeat = (): boolean => this.current() === panel && panel.page === 'actions'
      && panel.actionsPage === page && folderMenuViewCurrent(panel, page)
      && folderTargetVisible(panel, target.folderWorkspaceId) && this.canInteract()
    if (!liveSeat()) {
      if (panel.actionsPage === page) {
        page.busy = false
        page.pending = undefined
        this.finishMenuPage(panel, 'Move unavailable — view changed', 'error')
      }
      return
    }
    let pending: Promise<WorkspaceActionOutcome>
    try {
      pending = run({ ...folderTargetOf(target), expectedAnchor }, direction, liveSeat)
    } catch (error) {
      this.failFolderMenuPage(panel, page, error)
      return
    }
    pending.then(
      (outcome) => this.settleFolderMove(panel, page, outcome),
      (error: unknown) => this.failFolderMenuPage(panel, page, error),
    )
  }

  private settleFolderMove(panel: SessionBrowserPanel, page: ActionsPage, outcome: WorkspaceActionOutcome): void {
    if (this.current() !== panel) {
      // The write settled after this panel stopped being current: its follow
      // observer must not outlive the surface (the official write keeps its
      // result; the new panel is never touched).
      if (outcome.kind === 'moved') outcome.abandon?.()
      return
    }
    if (panel.actionsPage !== page) {
      if (outcome.kind === 'moved') outcome.abandon?.()
      this.notify(folderOutcomeNotice(outcome, 'Move'), folderOutcomeIsError(outcome) ? 'error' : 'info')
      return
    }
    if (outcome.kind === 'moved') {
      if (outcome.settled) {
        // The accepted view already presents the ACK order: state the real
        // outcome ONCE and re-project; nothing further is waited for.
        this.notify(folderOutcomeNotice(outcome, 'Move'), 'info')
        this.refreshFolderMenu(panel)
        return
      }
      // Follow-only wait: the ACK proved the official write and is stated at
      // once; the painted menu stays exactly as the user chose it (it cannot
      // yet offer a legal next Move — the real order has not arrived), the
      // page is not busy, Back/Close ends the wait, and the SAME page is
      // re-derived only when its real follow lands.
      page.busy = false
      page.pending = undefined
      page.follow = { abandon: outcome.abandon ?? (() => {}) }
      // The projection withdraws the Move verbs for the wait and brings back
      // the real ones when the follow lands: the frame, the highlight, the
      // arrows and the commit all read this same list.
      this.refreshFolderMenu(panel)
      this.notify(folderOutcomeNotice(outcome, 'Move'), 'info')
      outcome.followed.then(() => {
        if (this.current() !== panel || panel.actionsPage !== page) return
        page.follow = undefined
        this.refreshFolderMenu(panel)
      })
      return
    }
    page.busy = false
    page.pending = undefined
    if (outcome.kind === 'refused' || outcome.kind === 'busy') {
      this.notify(outcome.notice, 'error')
      this.change(panel)
      return
    }
    this.finishMenuPage(panel, folderOutcomeNotice(outcome, 'Move'), 'error')
  }

  /** Project THIS Folder page from the current accepted facts: the Folder it
   *  targets, the verbs it offers and the decision each painted Move row
   *  carries. This IS the page's one verb list — the frame, highlight,
   *  navigation, shortcuts and the explicit Select/Enter all read it, so they
   *  cannot disagree. A page waiting for its own Move's follow projects without
   *  the Move verbs (the real order has not landed); the wait is never ended
   *  here and no snapshot can fake its settlement. Returns false when the Folder
   *  really left the accepted view (the caller retires the page). */
  private projectFolderMenu(panel: SessionBrowserPanel, page: ActionsPage): boolean {
    const workspaceId = page.target.folderWorkspaceId
    if (workspaceId === undefined) return false
    const workspace = panel.snapshot.workspace
    const folder = workspace?.facts.find(fact => fact.workspaceId === workspaceId)
    if (workspace === undefined || !workspace.baselineProven || folder === undefined
      || !folderTargetVisible(panel, workspaceId)) return false
    const target = captureMenuTarget(panel)
    // An empty projection is NOT a reason to retire the page: while its own
    // Move follow is pending, a composition that installs no other Folder verb
    // legitimately has nothing to offer, and Back/Close must stay reachable.
    // Only the Folder really leaving the accepted view retires it.
    const items = actionMenuItems(panel, target)
    page.target = target
    page.items = items
    page.moveDecisions = captureMoveDecisions(panel, target, items)
    return true
  }

  /** Re-project the open Folder Actions page whenever it is shown again (an
   *  accepted snapshot, a return from a sub-page, a settled Move or its follow). */
  private reprojectOpenFolderMenu(panel: SessionBrowserPanel): void {
    const open = panel.actionsPage
    // Folder pages only: a Session Actions page keeps its own captured facts.
    if (panel.page !== 'actions' || open === undefined || open.busy || open.target.folderWorkspaceId === undefined) return
    if (!this.projectFolderMenu(panel, open)) {
      if (open.follow !== undefined) { open.follow.abandon(); open.follow = undefined }
      this.finishMenuPage(panel, 'Workspace unavailable')
      return
    }
    this.change(panel)
  }

  /** The settlement cut's re-projection: the page's own Move outcome (or its
   *  follow) changed the facts the menu is made of. */
  private refreshFolderMenu(panel: SessionBrowserPanel): void {
    const page = panel.actionsPage
    if (panel.page !== 'actions' || page === undefined) return
    if (!this.projectFolderMenu(panel, page)) {
      if (page.follow !== undefined) { page.follow.abandon(); page.follow = undefined }
      this.finishMenuPage(panel, 'Workspace unavailable')
      return
    }
    page.busy = false
    page.pending = undefined
    this.change(panel)
  }

  private failFolderMenuPage(panel: SessionBrowserPanel, page: ActionsPage, error: unknown): void {
    if (this.current() !== panel) return
    if (panel.actionsPage !== page) return
    page.busy = false
    page.pending = undefined
    this.finishMenuPage(panel, sanitizeTerminalText(safeErrorMessage(error)), 'error')
  }

  private applyViewOption(panel: SessionBrowserPanel, option: SessionBrowserViewOption): void {
    const set = panel.request.onSetViewOption
    if (set === undefined) return
    // The page state is committed BEFORE the shared owner notifies subscribers.
    retireActionsPage(panel)
    panel.page = 'browse'
    panel.viewPage = undefined
    panel.zone = 'list'
    panel.footerFocus = 'close'
    this.change(panel)
    set(option)
  }

  /** One Actions-page item commit. `navigation` is true only for the read-only
   *  opening items a row activation is allowed to run. */
  private commitMenuItem(panel: SessionBrowserPanel, index: number, navigation: boolean): void {
    const page = panel.actionsPage
    if (panel.page !== 'actions' || page === undefined || page.busy) return
    // `index` is the SDK's own address of a row in the frame the event came
    // from; a row that no longer exists in the CURRENT projection commits
    // nothing (never the verb that took its place). `-1` names the selected
    // identity (the footer Select / Enter), which may have been withdrawn.
    const addressed = index < 0 ? page.selected : page.items[Math.min(index, page.items.length - 1)]
    // A verb the projection no longer offers (a Move withdrawn for its own
    // follow wait, or one an external order removed) has no commit authority.
    if (addressed === undefined || !page.items.includes(addressed)) return
    const item = addressed
    if (navigation && !NAVIGATION_MENU_ITEMS.has(item)) return
    page.selected = item
    switch (item) {
      case 'details': {
        if (page.target.sessionId === undefined) return
        if (!visibleRows(panel).some(row => row.id === page.target.sessionId)) {
          this.finishMenuPage(panel, 'The selected session is no longer available.', 'error')
          return
        }
        retireActionsPage(panel)
        panel.page = 'details'
        panel.readerEpoch++
        panel.zone = 'list'
        this.change(panel)
        return
      }
      case 'copy':
        this.runCopyItem(panel, page)
        return
      case 'archive':
      case 'unarchive':
        this.runArchiveItem(panel, page, item)
        return
      case 'pin':
      case 'unpin':
        this.runPinItem(panel, page, item)
        return
      case 'rename': {
        const admission = panel.request.onRenameAdmission?.({
          sessionId: page.target.sessionId!,
          viewRevision: page.target.viewRevision,
          ...(page.target.formatStatus === undefined ? {} : { formatStatus: page.target.formatStatus }),
          ...(page.target.origin === undefined ? {} : { origin: page.target.origin }),
        })
        if (admission === undefined) return
        if (admission.kind === 'editable') {
          this.openRename(panel, page, admission)
          return
        }
        this.finishMenuPage(
          panel,
          admission.kind === 'stale' ? 'Rename unavailable — view changed' : admission.notice,
          admission.kind === 'open-required' ? 'info' : 'error',
        )
        return
      }
      case 'fork':
        this.runForkItem(panel, page)
        return
      case 'view':
        this.openView(panel)
        return
      case 'add-directory':
        retireActionsPage(panel)
        panel.page = 'browse'
        panel.directoryEntry = true
        panel.directoryPath = ''
        panel.directoryCursor = 0
        panel.zone = 'list'
        panel.footerFocus = 'confirm-directory'
        this.change(panel)
        return
      case 'use-directory':
        this.useDirectory(panel, page.target.folderWorkspaceId)
        return
      case 'new-session':
        this.newSession(panel, page.target.folderWorkspaceId)
        return
      case 'rename-workspace':
        this.openFolderRename(panel, page)
        return
      case 'move-up':
        this.runFolderMove(panel, page, 'up')
        return
      case 'move-down':
        this.runFolderMove(panel, page, 'down')
        return
      case 'archive-all-workspace':
        this.openFolderConfirm(panel, page, 'archive-all')
        return
      case 'remove-workspace':
        this.openFolderConfirm(panel, page, 'remove')
        return
    }
  }

  private useDirectory(panel: SessionBrowserPanel, workspaceId: string | undefined): void {
    if (workspaceId === undefined || !folderTargetVisible(panel, workspaceId)) return
    const workspace = panel.snapshot.workspace?.facts.find(fact => fact.workspaceId === workspaceId)
    if (workspace === undefined) return
    panel.request.onUseDirectory?.(workspaceId, workspace.path)
    this.close(panel, true)
  }

  private newSession(panel: SessionBrowserPanel, workspaceId: string | undefined): void {
    if (workspaceId === undefined || !folderTargetVisible(panel, workspaceId)) return
    panel.request.onNewSession?.(workspaceId)
  }

  private menuItemIndex(panel: SessionBrowserPanel, item: string): number {
    const items = panel.actionsPage?.items ?? []
    return items.findIndex(candidate => actionMenuItemId(candidate) === item)
  }

  private footerActivate(panel: SessionBrowserPanel): void {
    const base = focusedFooter(panel)
    if (base === undefined) return
    this.footerIntent(panel, base)
  }

  private footerIntent(panel: SessionBrowserPanel, base: FooterBase): void {
    if (panel.page === 'actions' || panel.page === 'view') {
      if (base === 'back') {
        this.closeMenuPage(panel)
        return
      }
      if (base === 'select') {
        if (panel.page === 'view' && panel.viewPage !== undefined) {
          const option = SESSION_BROWSER_VIEW_OPTIONS[Math.min(Math.max(0, panel.viewPage.index), VIEW_OPTION_COUNT - 1)]!
          this.applyViewOption(panel, option.option)
          return
        }
        this.commitMenuItem(panel, -1, false)
        return
      }
      return
    }
    if (panel.page !== 'browse') return
    if (knownOnlyEmpty(panel) && base !== 'close' && base !== 'actions') return
    if (base === 'close') {
      if (panel.directoryEntry) {
        if (!panel.directorySubmitting) this.act(panel, panel.revision, { kind: 'directory-cancel' })
        return
      }
      this.act(panel, panel.revision, { kind: 'close' })
      return
    }
    if (base === 'actions') {
      this.openActions(panel)
      return
    }
    if (base === 'confirm-directory') {
      if (!panel.directorySubmitting && panel.request.onAddDirectory !== undefined) {
        this.act(panel, panel.revision, { kind: 'directory-submit' })
      }
      return
    }
    // The ONE applicable primary of the current typed target.
    if (base === 'resume') {
      const row = selectedSessionRow(panel)
      if (row !== undefined && row.id !== panel.request.subject.currentSessionId
        && (row.archive ?? 'current') === 'current') {
        this.act(panel, panel.revision, { kind: 'resume', sessionId: row.id, source: 'footer' })
      }
      return
    }
    if (base === 'unarchive') {
      this.runUnarchivePrimary(panel)
      return
    }
    if (base === 'use-directory') {
      const item = panel.selectedItem
      if (item?.startsWith('workspace:')) this.act(panel, panel.revision, { kind: 'use-directory', workspaceId: item.slice('workspace:'.length) })
      return
    }
    if (base === 'new-session') {
      const item = panel.selectedItem
      if (item?.startsWith('workspace:')) this.act(panel, panel.revision, { kind: 'new-session' })
    }
  }

  private act(panel: SessionBrowserPanel, revision: number, intent: BrowserIntent): void {
    if (!this.canInteract() || this.current() !== panel || panel.revision !== revision) return
    switch (intent.kind) {
      case 'close':
        this.close(panel, true)
        return
      case 'zone':
        panel.zone = intent.zone
        if (intent.zone === 'footer') panel.footerFocus = footerActions(panel)[0]?.base ?? panel.footerFocus
        this.change(panel)
        return
      case 'footer-focus':
        stepFooterFocus(panel, intent.delta)
        this.change(panel)
        return
      case 'footer-activate':
        this.footerActivate(panel)
        return
      case 'open-actions':
        this.openActions(panel)
        return
      case 'open-view':
        this.openView(panel)
        return
      case 'menu-highlight': {
        if (panel.page === 'actions' && panel.actionsPage !== undefined) {
          panel.actionsPage.selected = panel.actionsPage.items[Math.max(0, Math.min(intent.index, panel.actionsPage.items.length - 1))]
          this.change(panel)
          return
        }
        if (panel.page === 'view') {
          if (panel.viewPage !== undefined) {
            panel.viewPage.index = Math.min(Math.max(0, intent.index), VIEW_OPTION_COUNT - 1)
            this.change(panel)
          }
          return
        }
        const page = panel.actionsPage
        if (panel.page !== 'actions' || page === undefined) return
        page.selected = page.items[Math.min(Math.max(0, intent.index), page.items.length - 1)]
        this.change(panel)
        return
      }
      case 'menu-activate':
        if (panel.page === 'view') {
          if (panel.viewPage !== undefined) {
            const option = SESSION_BROWSER_VIEW_OPTIONS[Math.min(Math.max(0, intent.index), VIEW_OPTION_COUNT - 1)]!
            this.applyViewOption(panel, option.option)
          }
          return
        }
        this.commitMenuItem(panel, intent.index, true)
        return
      case 'menu-commit':
        if (panel.page === 'view') {
          if (panel.viewPage !== undefined) {
            const option = SESSION_BROWSER_VIEW_OPTIONS[Math.min(Math.max(0, intent.index), VIEW_OPTION_COUNT - 1)]!
            this.applyViewOption(panel, option.option)
          }
          return
        }
        this.commitMenuItem(panel, intent.index, false)
        return
      case 'menu-back':
        this.closeMenuPage(panel)
        return
      case 'rename-edit':
        if (panel.page !== 'rename' || panel.renameSubmitting) return
        panel.renameTitle = intent.title
        panel.renameCursor = intent.cursor
        this.change(panel)
        return
      case 'rename-save':
        this.saveRename(panel)
        return
      case 'rename-cancel':
        if (panel.page === 'rename' && !panel.renameSubmitting) this.closeRename(panel, true)
        return
      case 'confirm-focus': {
        const folderConfirm = panel.folderConfirmPage
        if (folderConfirm !== undefined) {
          if (panel.page !== 'confirm' || folderConfirm.busy) return
          folderConfirm.index = intent.index === 1 && folderConfirmTargetPainted(panel, folderConfirm) ? 1 : 0
          this.change(panel)
          return
        }
        const confirm = panel.confirmPage
        if (panel.page !== 'confirm' || confirm === undefined || confirm.busy) return
        confirm.index = intent.index === 1 && confirmTargetPainted(panel, confirm) ? 1 : 0
        this.change(panel)
        return
      }
      case 'confirm-cancel':
        if (panel.page === 'confirm' && panel.confirmPage?.busy !== true && panel.folderConfirmPage?.busy !== true) this.closeConfirm(panel)
        return
      case 'confirm-stop':
        if (panel.folderConfirmPage !== undefined) this.runFolderConfirm(panel)
        else this.runConfirmStop(panel)
        return
      default:
        break
    }
  if (panel.page === 'details') {
      if (intent.kind === 'back') {
        panel.page = 'browse'
        panel.zone = 'list'
        this.change(panel)
      } else if (intent.kind === 'reader-scroll' && this.scrollSupported && this.readerBodyId !== undefined) {
        this.nativeScroll(this.readerBodyId, intent.step)
      }
      return
    }
    switch (intent.kind) {
      case 'browse-workspace': {
        if (!visiblePickerIds(panel).has(`workspace:${intent.workspaceId}`)) return
        panel.selectedItem = `workspace:${intent.workspaceId}`
        panel.selected = undefined
        if (intent.toggle) {
          const expanded = panel.expandedWorkspaces.get(intent.workspaceId)
            ?? defaultWorkspaceExpanded(panel, intent.workspaceId)
          if (!expanded) {
            if (!panel.historyLimits.has(intent.workspaceId)) {
              panel.historyLimits.set(intent.workspaceId, intent.workspaceId === priorityWorkspaceId(panel) ? 8 : 5)
            }
            panel.expandedWorkspaces.set(intent.workspaceId, true)
          } else {
            panel.expandedWorkspaces.set(intent.workspaceId, false)
          }
        }
        this.change(panel)
        return
      }
      case 'browse-more': {
        if (!visiblePickerIds(panel).has(`more:${intent.workspaceId}`)) return
        panel.selectedItem = `more:${intent.workspaceId}`
        panel.selected = undefined
        if (intent.reveal) {
          const expanded = panel.expandedWorkspaces.get(intent.workspaceId)
            ?? defaultWorkspaceExpanded(panel, intent.workspaceId)
          if (expanded) {
            const current = panel.historyLimits.get(intent.workspaceId)
              ?? (intent.workspaceId === priorityWorkspaceId(panel) ? 8 : 0)
            panel.historyLimits.set(intent.workspaceId, current + 5)
          } else {
            panel.historyLimits.set(intent.workspaceId, 5)
          }
          panel.expandedWorkspaces.set(intent.workspaceId, true)
        }
        this.change(panel)
        return
      }
      case 'use-directory': {
        this.useDirectory(panel, intent.workspaceId)
        return
      }
      case 'directory-edit':
        panel.directoryPath = intent.text
        panel.directoryCursor = intent.cursor
        this.change(panel)
        return
      case 'directory-cancel':
        if (panel.directorySubmitting) return
        panel.directoryEntry = false
        panel.directoryPath = ''
        panel.directoryCursor = 0
        panel.zone = 'list'
        this.change(panel)
        return
      case 'directory-submit': {
        if (panel.directorySubmitting) return
        const path = panel.directoryPath.trim()
        if (!path.startsWith('/')) {
          this.notify('Enter an absolute Host path beginning with /.', 'error')
          return
        }
        panel.directorySubmitting = true
        this.change(panel)
        panel.request.onAddDirectory?.(path, outcome => {
          if (this.current() !== panel) return
          panel.directorySubmitting = false
          if (outcome.kind === 'registered') {
            panel.nextCreateWorkspaceId = outcome.workspaceId
            if (panel.request.initialDirectoryChooser === true) {
              this.close(panel, true)
              return
            }
            panel.directoryEntry = false
            panel.snapshot = { ...panel.snapshot, refreshError: undefined }
            this.notify(`Directory added: ${outcome.path}`, 'info')
          } else {
            this.notify(outcome.message, 'error')
          }
          this.change(panel)
        })
        return
      }
      case 'new-session': {
        const item = panel.selectedItem
        if (item?.startsWith('workspace:')) this.newSession(panel, item.slice('workspace:'.length))
        return
      }
      case 'add-directory':
        panel.directoryEntry = true
        panel.directoryPath = ''
        panel.directoryCursor = 0
        this.change(panel)
        return
      case 'workspace-toggle': {
        if (!visiblePickerIds(panel).has(intent.workspaceId)) return
        const workspaceId = intent.workspaceId.slice('workspace:'.length)
        const expanded = panel.expandedWorkspaces.get(workspaceId)
          ?? defaultWorkspaceExpanded(panel, workspaceId)
        panel.expandedWorkspaces.set(workspaceId, !expanded)
        this.change(panel)
        return
      }
      case 'browse-row':
        if (!visibleRows(panel).some((row) => row.id === intent.sessionId)) return
        panel.selected = intent.sessionId
        panel.selectedItem = `session:${intent.sessionId}`
        panel.zone = 'list'
        this.change(panel)
        return
      case 'resume': {
        if (panel.snapshot.resumePending || !visibleRows(panel).some((row) => row.id === intent.sessionId)) return
        // SB-3: archive classification comes BEFORE the current-row Return. An
        // archived actual-current row is READ-ONLY; its applicable Unarchive
        // primary is the recovery, and an unknown fact never opens or returns.
        const archive = visibleRows(panel).find(row => row.id === intent.sessionId)?.archive ?? 'current'
        if (archive !== 'current') {
          this.notify(
            archive === 'archived' ? 'Session archived — resolve or unarchive' : SESSION_ARCHIVE_STATE_UNKNOWN_NOTICE,
            'error',
          )
          return
        }
        // Activating the Session this Browser was opened from closes it: it is
        // a return to the same Session, never a Resume intent.
        if (intent.sessionId === panel.request.subject.currentSessionId) {
          this.close(panel, true)
          return
        }
        panel.selected = intent.sessionId
        panel.zone = 'list'
        const revisionBeforeIntent = panel.revision
        panel.request.onResumeIntent({
          sessionId: intent.sessionId,
          currentSessionId: panel.request.subject.currentSessionId,
          source: intent.source,
        })
        if (this.current() === panel && panel.revision === revisionBeforeIntent) this.change(panel)
        return
      }
      case 'details':
        if (selectedSessionRow(panel) === undefined) return
        panel.page = 'details'
        panel.readerEpoch++
        panel.zone = 'list'
        this.change(panel)
        return
      case 'query':
        this.updateQuery(panel, intent.query, intent.cursor)
        return
      default:
        return
    }
  }

  private directoryKeyIntent(panel: SessionBrowserPanel, key: Key): BrowserIntent | undefined {
    if (!panel.directoryEntry || panel.directorySubmitting) return undefined
    if (key.name === 'escape') return { kind: 'directory-cancel' }
    if (key.name === 'enter' || key.name === 'return') return { kind: 'directory-submit' }
    if (key.name === 'backspace') {
      const next = panel.directoryPath.slice(0, Math.max(0, panel.directoryCursor - 1)) + panel.directoryPath.slice(panel.directoryCursor)
      return { kind: 'directory-edit', text: next, cursor: Math.max(0, panel.directoryCursor - 1) }
    }
    if (key.name === 'left') return { kind: 'directory-edit', text: panel.directoryPath, cursor: Math.max(0, panel.directoryCursor - 1) }
    if (key.name === 'right') return { kind: 'directory-edit', text: panel.directoryPath, cursor: Math.min(panel.directoryPath.length, panel.directoryCursor + 1) }
    if (key.text !== undefined && !key.ctrl && !key.alt && !key.meta) {
      const text = panel.directoryPath.slice(0, panel.directoryCursor) + key.text + panel.directoryPath.slice(panel.directoryCursor)
      return { kind: 'directory-edit', text, cursor: panel.directoryCursor + key.text.length }
    }
    return undefined
  }

  private menuKeyIntent(panel: SessionBrowserPanel, key: Key): BrowserIntent | undefined {
    if (key.name === 'escape') return { kind: 'menu-back' }
    if (key.name === 'tab') return { kind: 'zone', zone: panel.zone === 'footer' ? 'list' : 'footer' }
    if (panel.zone === 'footer') {
      if (key.name === 'left' || key.name === 'up') return { kind: 'footer-focus', delta: -1 }
      if (key.name === 'right' || key.name === 'down') return { kind: 'footer-focus', delta: 1 }
      if (key.name === 'enter') return { kind: 'footer-activate' }
      return undefined
    }
    const count = panel.page === 'view'
      ? VIEW_OPTION_COUNT
      : panel.actionsPage?.items.length ?? 0
    // The Actions page's keyboard position is the SELECTED verb's own; a
    // selection the projection withdrew is "nowhere" (-1), never the first row.
    const at = panel.page === 'view'
      ? panel.viewPage?.index ?? 0
      : panel.actionsPage === undefined || panel.actionsPage.selected === undefined
        ? -1
        : panel.actionsPage.items.indexOf(panel.actionsPage.selected)
    // SB-4A: the ONE local unmodified `p` shortcut inside the Actions page
    // only. It commits the SAME explicit sink as `Select`/Enter and exists only
    // while the exact page paints the applicable pin/unpin item.
    // SB-4C: the ONE local unmodified `f` shortcut (Fork).
    // SB-5: the Folder menu's bare u/d/x commit Move up/down and the Remove
    // confirmation entry; bare r matches either rename verb the page paints.
    if (panel.page === 'actions' && !key.ctrl && !key.alt && !key.meta && !key.shift) {
      const actions = panel.actionsPage
      if (actions !== undefined) {
        const wanted: Partial<Record<string, ActionMenuItem>> = {
          r: actions.target.folderWorkspaceId === undefined ? 'rename' : 'rename-workspace',
          f: 'fork',
          u: 'move-up',
          d: 'move-down',
          x: 'remove-workspace',
          ...(actions.target.folderWorkspaceId === undefined ? {} : { a: 'archive-all-workspace' }),
        }
        const item = wanted[key.name]
        const index = item === undefined ? -1 : actions.items.findIndex(candidate => candidate === item)
        if (index >= 0) return { kind: 'menu-commit', index }
      }
      if (key.name === 'r' || key.name === 'f' || key.name === 'u' || key.name === 'd' || key.name === 'x' || key.name === 'a') return undefined
    }
    if (panel.page === 'actions' && key.name === 'p' && !key.ctrl && !key.alt && !key.meta && !key.shift) {
      const actions = panel.actionsPage
      if (actions !== undefined) {
        const index = actions.items.findIndex(item => item === 'pin' || item === 'unpin')
        if (index >= 0) return { kind: 'menu-commit', index }
      }
      return undefined
    }
    if (key.name === 'up' || key.name === 'home') {
      // From "nowhere" the arrows re-enter the list at its end / start.
      return { kind: 'menu-highlight', index: key.name === 'home' ? 0 : at < 0 ? count - 1 : Math.max(0, at - 1) }
    }
    if (key.name === 'down' || key.name === 'end') {
      return { kind: 'menu-highlight', index: key.name === 'end' ? count - 1 : at < 0 ? 0 : Math.min(count - 1, at + 1) }
    }
    // Enter commits the selected verb itself: with no selection (withdrawn)
    // this is -1 and commits nothing — never the row that took its place.
    if (key.name === 'enter') return { kind: 'menu-commit', index: at }
    return undefined
  }

  private confirmKeyIntent(panel: SessionBrowserPanel, key: Key): BrowserIntent | undefined {
    if (panel.folderConfirmPage !== undefined) {
      const folderConfirm = panel.folderConfirmPage
      if (folderConfirm.busy) return undefined
      if (key.name === 'escape') return { kind: 'confirm-cancel' }
      const confirmPainted = folderConfirmTargetPainted(panel, folderConfirm)
      if (key.name === 'tab' || key.name === 'left' || key.name === 'right' || key.name === 'up' || key.name === 'down') {
        return { kind: 'confirm-focus', index: confirmPainted && folderConfirm.index === 0 ? 1 : 0 }
      }
      if (key.name === 'enter') return { kind: folderConfirm.index === 1 ? 'confirm-stop' : 'confirm-cancel' }
      return undefined
    }
    const confirm = panel.confirmPage
    if (confirm === undefined || confirm.busy) return undefined
    if (key.name === 'escape') return { kind: 'confirm-cancel' }
    const stopPainted = confirmTargetPainted(panel, confirm) && panel.request.onConfirmArchiveStop !== undefined
    if (key.name === 'tab' || key.name === 'left' || key.name === 'right' || key.name === 'up' || key.name === 'down') {
      return { kind: 'confirm-focus', index: stopPainted && confirm.index === 0 ? 1 : 0 }
    }
    if (key.name === 'enter') return { kind: confirm.index === 1 ? 'confirm-stop' : 'confirm-cancel' }
    return undefined
  }

  /** The Rename editor has NO footer: its Save/Cancel are the native field's
   *  attached buttons, so the input itself is the one edit seat. Tab/Shift+Tab
   *  are left to the client's own native focus behaviour (never a route into a
   *  nonexistent application footer); Enter saves and Esc cancels from every
   *  key, and every other key edits the same raw buffer. */
  private renameKeyIntent(panel: SessionBrowserPanel, key: Key): BrowserIntent | undefined {
    if (panel.renameSubmitting) return undefined
    if (key.name === 'escape') return { kind: 'rename-cancel' }
    if (key.name === 'tab') return undefined
    if (key.name === 'enter' || key.name === 'return') return { kind: 'rename-save' }
    return editRename(panel, key)
  }

  private keyIntent(panel: SessionBrowserPanel, key: Key): BrowserIntent | undefined {
    if (panel.page === 'rename') return this.renameKeyIntent(panel, key)
    if (panel.page === 'actions' || panel.page === 'view') return this.menuKeyIntent(panel, key)
    if (panel.page === 'confirm') return this.confirmKeyIntent(panel, key)
    if (panel.directoryEntry) {
      // The Host path submode owns its keys: Cancel always leaves the submode
      // (never the whole Browser), Tab moves between its editor and its
      // Use directory/Cancel actions, and verification fences every key.
      if (panel.directorySubmitting) return undefined
      if (key.name === 'escape') return { kind: 'directory-cancel' }
      if (key.name === 'tab') return { kind: 'zone', zone: panel.zone === 'footer' ? 'list' : 'footer' }
      if (panel.zone === 'footer') {
        if (key.name === 'left' || key.name === 'right' || key.name === 'up' || key.name === 'down') {
          return { kind: 'footer-focus', delta: key.name === 'left' || key.name === 'up' ? -1 : 1 }
        }
        if (key.name === 'enter' || key.name === 'return') return { kind: 'footer-activate' }
        return undefined
      }
      return this.directoryKeyIntent(panel, key)
    }
    if (key.ctrl === true && key.name === 'c') return undefined
    if (panel.page === 'details') {
      if (key.name === 'escape' || key.name === 'enter') return { kind: 'back' }
      const scroll: ScrollTo | undefined = key.name === 'up' ? 'line-up'
        : key.name === 'down' ? 'line-down'
          : key.name === 'page_up' ? 'page-up'
            : key.name === 'page_down' ? 'page-down'
              : key.name === 'home' ? 'start'
                : key.name === 'end' ? 'end'
                  : undefined
      return scroll === undefined ? undefined : { kind: 'reader-scroll', step: scroll }
    }
    // Exact unmodified F2: one local inspect intent through the SAME offered
    // Details admission the action click uses. A typed query with no legal
    // selected result, a Folder/Show-more/New row, Details itself, a directory
    // editor and a closed page fall through as inert. A pending switch does not
    // gate this read-only page: the existing Details admission is the sole gate,
    // and `act` still re-proves canInteract/currentness/target.
    if (matchesKeyId(key, SESSION_WORKSPACE_CHORDS.inspect.keys[0])) {
      return { kind: 'details' }
    }
    // F3/F4 are root list/result chords: the Details Reader, the inline path
    // editor, a suspended modal and the page seats keep their own keyboard.
    if (panel.zone === 'list' && matchesKeyId(key, SESSION_WORKSPACE_CHORDS.actions.keys[0])) {
      // A Session row or an official registered Folder offers its Actions page;
      // a synthetic/unknown Folder never exposes a registration write.
      if (selectedSessionRow(panel) === undefined && !officialWorkspaceSelected(panel)) return undefined
      return { kind: 'open-actions' }
    }
    if (panel.zone === 'list' && matchesKeyId(key, SESSION_WORKSPACE_CHORDS.view.keys[0])) {
      return panel.request.onSetViewOption === undefined || panel.request.initialDirectoryChooser === true
        ? undefined
        : { kind: 'open-view' }
    }
    if (key.name === 'escape') {
      if (panel.query !== '') return { kind: 'query', query: '', cursor: 0 }
      return { kind: 'close' }
    }
    if (key.name === 'tab') {
      const searching = queryMode(panel)
      const ring: readonly BrowserZone[] = ['list', 'footer']
      const at = Math.max(ring.indexOf(panel.zone), 0)
      return { kind: 'zone', zone: ring[(at + (key.shift === true ? -1 : 1) + ring.length) % ring.length]! }
    }
    if (panel.zone === 'footer') {
      if (key.name === 'left' || key.name === 'right' || key.name === 'up' || key.name === 'down') {
        return { kind: 'footer-focus', delta: key.name === 'left' || key.name === 'up' ? -1 : 1 }
      }
      if (key.name === 'enter') return { kind: 'footer-activate' }
      const edited = editQuery(panel, key)
      return edited === undefined ? undefined : { kind: 'query', ...edited }
    }
    const selectedId = panel.selectedItem ?? (panel.selected === undefined ? undefined : `session:${panel.selected}`)
    if (selectedId?.startsWith('workspace:') && (key.name === 'left' || key.name === 'right')) {
      const workspaceId = selectedId.slice('workspace:'.length)
      const expanded = panel.expandedWorkspaces.get(workspaceId)
        ?? defaultWorkspaceExpanded(panel, workspaceId)
      if (key.name === 'right' && !expanded) return { kind: 'browse-workspace', workspaceId, toggle: true }
      if (key.name === 'left' && expanded) return { kind: 'browse-workspace', workspaceId, toggle: true }
    }
    if (key.name === 'enter') {
      if (selectedId?.startsWith('workspace:')) return { kind: 'browse-workspace', workspaceId: selectedId.slice('workspace:'.length), toggle: true }
      if (selectedId?.startsWith('more:')) return { kind: 'browse-more', workspaceId: selectedId.slice('more:'.length), reveal: true }
      const session = selectedSessionRow(panel)
      return session === undefined ? undefined : { kind: 'resume', sessionId: session.id, source: 'enter' }
    }
    const pickerItems = currentPickerItems(panel)
    const index = Math.max(0, pickerItems.findIndex(item => item.id === selectedId))
    const targetIndex = key.name === 'home' ? 0
      : key.name === 'end' ? pickerItems.length - 1
        : key.name === 'up' ? Math.max(0, index - 1)
          : key.name === 'down' ? Math.min(pickerItems.length - 1, index + 1)
            : key.name === 'page_up' ? Math.max(0, index - 5)
              : key.name === 'page_down' ? Math.min(pickerItems.length - 1, index + 5)
                : undefined
    const target = targetIndex === undefined ? undefined : pickerItems[targetIndex]
    if (target !== undefined && target.id !== selectedId) {
      if (target.id.startsWith('workspace:')) return { kind: 'browse-workspace', workspaceId: target.id.slice('workspace:'.length), toggle: false }
      if (target.id.startsWith('more:')) return { kind: 'browse-more', workspaceId: target.id.slice('more:'.length), reveal: false }
      if (target.id.startsWith('session:')) return { kind: 'browse-row', sessionId: target.id.slice('session:'.length) }
    }

    const edited = editQuery(panel, key)
    return edited === undefined ? undefined : { kind: 'query', ...edited }
  }

  handleKey(key: Key): boolean {
    const panel = this.current()
    if (panel === undefined) return false
    if (key.ctrl === true && key.name === 'c') return false
    if (!this.canInteract()) return true
    const intent = this.keyIntent(panel, key)
    if (intent !== undefined) this.act(panel, panel.revision, intent)
    return true
  }

  private rowIntent(panel: SessionBrowserPanel, item: string, kind: 'select' | 'activate'): BrowserIntent | undefined {
    if (knownOnlyEmpty(panel)) return undefined
    if (!visiblePickerIds(panel).has(item)) return undefined
    if (item.startsWith('workspace:')) return kind === 'select'
      ? { kind: 'browse-workspace', workspaceId: item.slice('workspace:'.length), toggle: false }
      : { kind: 'browse-workspace', workspaceId: item.slice('workspace:'.length), toggle: true }
    if (item.startsWith('more:')) return kind === 'select'
      ? { kind: 'browse-more', workspaceId: item.slice('more:'.length), reveal: false }
      : { kind: 'browse-more', workspaceId: item.slice('more:'.length), reveal: true }
    const id = item.startsWith('session:') ? item.slice('session:'.length) : undefined
    if (id === undefined) return undefined
    return kind === 'select'
      ? { kind: 'browse-row', sessionId: id }
      : { kind: 'resume', sessionId: id, source: 'activate' }
  }

  private eventIntent(panel: SessionBrowserPanel, event: TspEvent, target: EventTarget): BrowserIntent | undefined {
    if (panel.directorySubmitting) return undefined
    // The inline Add-directory seat paints no picker rows; a native row event
    // addressed to the same picker key is latent Browse input and must not
    // select/resume/toggle the retained projection behind the editor.
    if (panel.directoryEntry && (event.ev === 'select' || event.ev === 'activate' || event.ev === 'toggle')) return undefined
    if (panel.page === 'rename') {
      if (panel.renameSubmitting) return undefined
      if (event.ev === 'edit' && target.kind === 'picker') {
        const title = panel.renameTitle.slice(0, event.from) + event.text + panel.renameTitle.slice(event.to)
        return { kind: 'rename-edit', title, cursor: event.cursor }
      }
      if (event.ev === 'action') {
        // The field's own clear affordance empties the same raw buffer; it is
        // an edit, never a write.
        if (event.act === 'clear' && target.kind === 'picker') return { kind: 'rename-edit', title: '', cursor: 0 }
        const match = /^(rename-save|rename-cancel)#(\d+)$/u.exec(event.act ?? '')
        if (match === null || Number(match[2]) !== panel.revision) return undefined
        return match[1] === 'rename-save' ? { kind: 'rename-save' } : { kind: 'rename-cancel' }
      }
      return undefined
    }
    if (panel.page === 'confirm') {
      if (event.ev !== 'action') return undefined
      if (target.kind === 'confirm-cancel' && event.act === CONFIRM_CANCEL_ACTION) {
        return { kind: 'confirm-cancel' }
      }
      if (panel.folderConfirmPage !== undefined) {
        if (target.kind === 'confirm-remove' && event.act === CONFIRM_REMOVE_ACTION
          && folderConfirmTargetPainted(panel, panel.folderConfirmPage)) return { kind: 'confirm-stop' }
        return undefined
      }
      if (target.kind === 'confirm-stop' && event.act === CONFIRM_STOP_ACTION
        && panel.confirmPage !== undefined
        && confirmTargetPainted(panel, panel.confirmPage)) return { kind: 'confirm-stop' }
      return undefined
    }
    if (panel.page === 'actions' || panel.page === 'view') {
      if (event.ev === 'select' || event.ev === 'activate') {
        if (target.kind !== 'menu' || event.item === undefined) return undefined
        const index = panel.page === 'view'
          ? VIEW_OPTION_INDEX.get(event.item as SessionBrowserViewOptionId) ?? -1
          : this.menuItemIndex(panel, event.item)
        if (index < 0) return undefined
        if (event.ev === 'select') return { kind: 'menu-highlight', index }
        // A native row activation is navigation only. A mutation item is
        // highlight-only; the explicit Select/Enter/`p` is the ONE commit.
        if (panel.page === 'view') return { kind: 'menu-activate', index }
        const item = panel.actionsPage?.items[index]
        return item !== undefined && NAVIGATION_MENU_ITEMS.has(item)
          ? { kind: 'menu-activate', index }
          : { kind: 'menu-highlight', index }
      }
      if (event.ev === 'action' && target.kind === 'menu') {
        const match = /^(back|select)#(\d+)$/u.exec(event.act ?? '')
        if (match === null || Number(match[2]) !== panel.revision) return undefined
        if (match[1] === 'back') return { kind: 'menu-back' }
        // The footer Select names the SELECTED identity of the Actions page
        // (never a row address: an external reorder can move rows under it).
        return panel.page === 'view'
          ? { kind: 'menu-commit', index: panel.viewPage?.index ?? 0 }
          : { kind: 'menu-commit', index: -1 }
      }
      return undefined
    }
    if (event.ev === 'edit') {
      if (target.kind !== 'picker' || !panel.directoryEntry) return undefined
      const text = panel.directoryPath.slice(0, event.from) + event.text + panel.directoryPath.slice(event.to)
      return { kind: 'directory-edit', text, cursor: event.cursor }
    }
    if (event.ev === 'toggle') {
      if (knownOnlyEmpty(panel)) return undefined
      if (target.kind !== 'picker' || event.item === undefined || !event.item.startsWith('workspace:')) return undefined
      return { kind: 'workspace-toggle', workspaceId: event.item }
    }
    if (event.ev === 'select' || event.ev === 'activate') {
      if (target.kind !== 'picker' || event.item === undefined) return undefined
      return this.rowIntent(panel, event.item, event.ev)
    }
    if (event.ev !== 'action') return undefined
    if (target.kind === 'back') {
      if (event.act === 'click' && panel.page === 'details' && target.readerEpoch === panel.readerEpoch) return { kind: 'back' }
      return undefined
    }
    if (target.kind !== 'picker' || panel.page !== 'browse') return undefined
    if (event.act === 'close') return panel.directoryEntry ? { kind: 'directory-cancel' } : { kind: 'close' }
    return undefined
  }

  handleEvent(event: TspEvent): boolean {
    if (event.ev !== 'select' && event.ev !== 'activate' && event.ev !== 'toggle' && event.ev !== 'edit' && event.ev !== 'action') return false
    if (!('sf' in event) || event.sf !== this.surfaceId || !('id' in event) || typeof event.id !== 'string') return false
    const target = this.targets.get(event.id)
    if (target === undefined) return false
    const panel = this.current()
    if (panel === undefined || target.panel !== panel || target.revision !== panel.revision || target.page !== panel.page) return false
    if (!this.canInteract()) return false
    if (event.ev === 'action' && target.kind === 'picker' && panel.page === 'browse' && event.act !== 'close') {
      const match = /^(actions|resume|unarchive|new-session|use-directory|confirm-directory)#(\d+)$/u.exec(event.act ?? '')
      if (match !== null && Number(match[2]) === panel.revision) {
        this.footerIntent(panel, match[1] as FooterBase)
        return true
      }
    }
    const intent = this.eventIntent(panel, event, target)
    if (intent !== undefined) this.act(panel, target.revision, intent)
    return true
  }

  renderLayer(): Node | undefined {
    this.targets.clear()
    this.readerBodyId = undefined
    const panel = this.current()
    if (panel === undefined) return undefined
    if (this.suspended) {
      this.suspended = false
      panel.revision++
    }
    const revision = panel.revision
    const node = layer(panel, (intent) => () => this.act(panel, revision, intent), this.nativeKv)
    const pickerKey = `session-browser-picker-${panel.serial}`
    const renameKey = `session-browser-rename-${panel.serial}-${panel.pageVisit}`
    const menuKey = `session-browser-menu-${panel.serial}-${panel.pageVisit}`
    const backKey = `session-browser-back-${panel.serial}-${panel.readerEpoch}`
    const confirmCancelKey = `session-browser-confirm-cancel-${panel.serial}-${panel.pageVisit}`
    const confirmStopKey = `session-browser-confirm-stop-${panel.serial}-${panel.pageVisit}`
    const confirmRemoveKey = `session-browser-confirm-remove-${panel.serial}-${panel.pageVisit}`
    for (const root of View.from({ layer: node }).regions) {
      const visit = (candidate: typeof root): void => {
        if (candidate === undefined) return
        const key = candidate.props['key']
        const kind: TargetKind = key === pickerKey || key === renameKey ? 'picker'
          : key === menuKey ? 'menu'
            : key === backKey ? 'back'
              : key === confirmCancelKey ? 'confirm-cancel'
                : key === confirmStopKey ? 'confirm-stop'
                  : key === confirmRemoveKey ? 'confirm-remove'
                    : 'other'
        this.targets.set(candidate.id, { panel, revision, page: panel.page, readerEpoch: panel.readerEpoch, kind })
        if (typeof key === 'string' && key.startsWith(DETAILS_BODY_KEY_PREFIX)) this.readerBodyId = candidate.id
        for (const child of candidate.children) visit(child)
      }
      visit(root)
    }
    // PR2: the native Presenter reports its OWN typed Session selection after
    // the real targets are committed. A Details Reader, the inline directory
    // editor, a folder or a Show-more row reports no Session target.
    this.reportInspectorSelection(panel)
    return node
  }

  /** The ONE selected-Session report of a committed native layer. It uses the
   *  SAME typed selection the Resume/Details actions use; a browse cursor
   *  anchored on a Folder is never guessed into a Session. The Details reading
   *  keeps the SAME admitted id/origin alive (its page paints that identity), so
   *  entering Details neither clears nor reopens the exact read. */
  private reportInspectorSelection(panel: SessionBrowserPanel): void {
    if (panel.disposed || this.panel !== panel) return
    const selected = panel.directoryEntry ? undefined : selectedSessionRow(panel)
    panel.request.onInspectorSelection?.(selected === undefined
      ? undefined
      : { sessionId: selected.id, origin: queryMode(panel) ? 'search' : 'browse' })
  }
}
