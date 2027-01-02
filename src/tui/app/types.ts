/**
 * Presentation and controller contract types owned by the TUI surface
 * (`src/tui-app.ts`): state shapes, handles, hit-test descriptors, and
 * option payloads shared by the root facade and its TUI helper modules.
 *
 * This module is type-only: every dependency is imported with `import type`
 * and it must never import back from the root facade.
 * @module @xmoon76/dsh-pi-tui/tui/app/types
 */

import type { ActionCardId } from '@deepseek-ai/dsh-action-cards/types'
import type {
  AltScreenSearchIndex,
  AltScreenSearchMatch,
  AltScreenSearchSegment,
  Component,
  Focusable,
  KeyId,
  OverlayHandle,
  TuiAltScreen,
  TuiMainScreen,
  TuiMouseEvent,
  TuiMouseEventResult,
} from '@xmoon76/pi-tui'
import type {
  SessionBrowserReadSnapshot,
  SessionBrowserSubject,
  SessionInspectorSelection,
} from '../../app/command/session-browser-presentation.ts'
import type {
  ScheduleIntent,
  ScheduleWorkspaceSnapshot,
} from '../../app/schedule/presentation.ts'
import type {
  UserShellPresentationPlacement,
  UserShellSubmissionState,
} from '../../app/submission/user-shell.ts'
import type { PastedImageIntakePort } from '../../app/surface/pasted-image-intake.ts'
import type { PendingTailRow } from '../../app/surface/pending-presentation.ts'
import type { SessionHubOpenOptions } from '../../app/surface/session-hub-presentation-port.ts'
import type { StreamingToolPreview } from '../../app/surface/streaming-tool-preparing.ts'
import type { TeamBrowserPresentation } from '../../app/surface/task-presentation-port.ts'
import type { TaskPanelItem } from '../../app/surface/task-presentation.ts'
import type {
  JobInspectorState,
  TaskBrowserViewState,
} from '../../app/surface/task-runtime.ts'
import type { InputMemoryRecall } from '../../client/history/memory-recall.ts'
import type { SvgRasterLoader } from '../../client/media/svg/raster-loader.ts'
import type {
  DeliveredFilesCapability,
  DeliveredFilesSnapshot,
} from '../../domain/deliverables/catalog.ts'
import type { IconStyle } from '../../domain/display/icons.ts'
import type {
  DisplayPreset,
  DisplayState,
} from '../../domain/display/preset.ts'
import type { ImageAttachmentRefLike } from '../../domain/media/types.ts'
import type { StatusStore } from '../../domain/status/store.ts'
import type { UsageStatus } from '../../domain/status/types.ts'
import type { ViewerAccess } from '../../domain/task/browser.ts'
import type { TerminalProgressMode } from '../../domain/terminal-progress/settings.ts'
import type { PublishedVisual } from '../../domain/visual/publication.ts'
import type { EditorRegistry } from '../../extension/internal/editor-registry.ts'
import type { RendererRegistry } from '../../extension/internal/renderer-registry.ts'
import type { SurfaceHost } from '../../extension/internal/surface-host.ts'
import type { ActionCardsPort } from '../../runtime/action-cards-port.ts'
import type { DeliveredFilePreviewCapability } from '../../runtime/deliverables-port.ts'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import type { OwnedTaskOptions } from '../../runtime/process/tasks.ts'
import type { SessionMarkdownReadResult } from '../../runtime/session-markdown-port.ts'
import type {
  TranscriptMessage,
  TranscriptSearchMatch,
  TurnActivity,
} from '../../transcript.ts'
import type { ResponsiveOverlayFrame } from '../components/frame.ts'
import type { DraftPreviewRemoveHit } from '../components/media/draft-image-preview.ts'
import type { ImageThumbnail } from '../components/media/image-thumbnail.ts'
import type { TranscriptGutterComponent } from '../components/transcript-leaves.ts'
import type {
  RenderedSearchSelection,
  SearchHighlightPaintSelector,
} from '../components/transcript/search-presentation.ts'
import type {
  FooterClickId,
  FooterPaintProjection,
} from '../footer/composer.ts'
import type { SessionHubOverlay } from '../hub/session-hub-overlay.ts'
import type {
  QuestionFlow,
  QuestionFlowDraft,
  QuestionFrame,
  QuestionMouseGesture,
} from '../interaction/question.ts'
import type {
  SaveLocationFrame,
  SaveLocationPrompt,
  SaveLocationResult,
} from '../interaction/save-location.ts'
import type {
  TranscriptSearchComponent,
  TranscriptSearchCoverage,
  TranscriptSearchScope,
} from '../interaction/transcript-search.ts'
import type { AccountInitialView } from '../panels/account-workspace-page.ts'
import type { ApprovalMouseGesture, ApprovalSheetFrame } from '../panels/approval-dialog.ts'
import type { JobInspectorPanel } from '../panels/job-inspector-panel.ts'
import type { ModelsInitialView } from '../panels/models-workspace-page.ts'
import type {
  SessionWorkspaceActivityFacts,
  SessionWorkspacePanelHost,
} from '../panels/session-workspace-panel.ts'
import type {
  SettingsAuthPage,
  SettingsWorkspaceCategoryId,
  SettingsWorkspaceCommitOutcome,
  SettingsWorkspaceCommitRequest,
  SettingsWorkspaceRowFacts,
  SettingsWorkspaceRowId,
} from '../panels/settings-workspace-panel.ts'
import type {
  DaemonSetupCapability,
  DaemonSetupConfirm,
  DaemonSetupReadStatus,
} from '../presentation/daemon-setup.ts'
import type { ProgramStatus } from '../terminal/program-status.ts'
import type { WorkLifetime } from '../transcript/activity-clock.ts'
import type { TranscriptContainerPath } from '../transcript/container-owner.ts'
import type { ContextCluster } from '../transcript/context-structure.ts'
import type { FocusProjectedBlock } from '../transcript/focus-projection.ts'
import type {
  TranscriptStructureBlock,
  TranscriptWorkSpan,
} from '../transcript/structure.ts'
import type { ToolPresenter } from '../transcript/tool-presentation.ts'
import type { DockWorktreeAction } from '../worktree/dock-worktree.ts'

/** The fullscreen viewport intent of one Focus disclosure transition (plan
 * 2026-08-25 §8): the disclosure state (expanded/collapsed) and the
 * viewport treatment are ORTHOGONAL — an expand must not automatically
 * scroll to the end, and a collapse must not automatically anchor.
 *
 * - `'follow-end'`: update the layout, then scroll to the end and KEEP
 *   following live output — ONLY for a running Thought when the user was
 *   already following the end.
 * - `'preserve'`: update the layout, keep (clamp) the pre-mutation
 *   scrollTop and disable follow-end — the historical browsing default.
 * - `'anchor-turn'`: update the layout, then anchor the turn's Thought
 *   header in view with follow-end disabled (the collapse contract).
 * - `undefined`: the caller owns the viewport (search jumps).
 */
export type FocusFullscreenViewportIntent = 'follow-end' | 'preserve' | 'anchor-turn'

/** Which edge of the previous fullscreen viewport should stay in place when
 * a virtual transcript window is replaced by its overlapping neighbor. */
export type TranscriptViewportAnchorEdge = 'top' | 'bottom'

/** Why the transcript-search overlay is closing. The runner uses this explicit
 * intent to distinguish an in-place dismiss from a latest reset or a physical
 * surface swap. */
export type TranscriptSearchCloseReason = 'dismiss' | 'jump-latest' | 'surface-change'

export type TranscriptSearchAction = 'app.transcript.search' | 'app.transcript.search.view'

export interface TranscriptSearchOpening {
  screen: TuiAltScreen | undefined
  readonly component: TranscriptSearchComponent
  readonly temporaryReader: boolean
  admitted: boolean
  openCallbackInFlight: boolean
  mountInFlight: boolean
  closeRequested: boolean
  closeReason: TranscriptSearchCloseReason
  closeNotified: boolean
}

/** One rendered transcript row used to restore a viewport after re-windowing.
 * Object identity is preferred for overlapping folder projections; row kind and
 * occurrence preserve the discriminator when a caller supplies fresh objects.
 * `message`/`activity` rows are identified by their turn; a Compact Work /
 * Context-cluster row by its stable owner message; an ephemeral
 * `pending-user` block has neither and is identified by its stable pending key
 * (a local echo and its authoritative replacement share it). */
export interface TranscriptViewportAnchorPoint {
  readonly rowKind: 'message' | 'activity' | 'pending-user' | 'work' | 'context-cluster'
  /** The owning turn (`message`/`activity`/`work`/`context-cluster` rows). */
  readonly turn?: number
  /** The zero-based occurrence of this row kind within its turn. */
  readonly occurrence: number
  readonly message?: TranscriptMessage
  readonly activity?: TurnActivity
  /** The stable pending-user disclosure key (`pending-user` rows only). */
  readonly pendingKey?: string
  /** The stable Work-span owner (`work` rows only). */
  readonly workOwner?: TranscriptMessage
  /** The stable cluster owner (`context-cluster` rows only). */
  readonly clusterOwner?: TranscriptMessage
  /** The line inside the row that was at the selected viewport edge. */
  readonly rowOffset: number
  /** The line's offset from the viewport top (0 for the top edge). */
  readonly viewportOffset: number
}

/** A two-edge viewport snapshot. Paging older prefers `top`; paging newer
 * prefers `bottom`, while the other edge remains a safe overlap fallback. */
export interface TranscriptViewportAnchor {
  readonly scrollTop: number
  readonly top?: TranscriptViewportAnchorPoint
  readonly bottom?: TranscriptViewportAnchorPoint
}

/** One Workflow card row hit target (PR2 plan §12.5): the minimal per-line
 * metadata the fullscreen click map consumes — run header, phase header,
 * inline running member, phase `View N agents`, run `View all N agents`. */
export type WorkflowHit =
  | { readonly kind: 'run'; readonly runId: string }
  | { readonly kind: 'phase'; readonly runId: string; readonly phaseKey: string }
  | { readonly kind: 'member'; readonly runId: string; readonly seq: number; readonly childId: string }
  | { readonly kind: 'phase-agents'; readonly runId: string; readonly phaseKey: string }
  | { readonly kind: 'run-agents'; readonly runId: string }

/** The temporary search presentation target (plan §6): the current match, its
 * query and the resolved CURRENT visible card. While search is open it drives
 * presentation only — effective Focus/secondary/PTC/Workflow reveal and the
 * rendered highlight. An ordinary dismiss may promote the CURRENT effective
 * reveal through the close transaction into an existing user disclosure owner. */
export interface TranscriptSearchPresentationTarget {
  readonly query: string
  readonly match: TranscriptSearchMatch
  readonly message: TranscriptMessage
}

/** One ATOMIC search-presentation commit (perf plan S2 §5.1): the weak-match
 * representative set and the current target are published together, so a query
 * change / Next / Prev rebuilds the message tree AT MOST ONCE per projection
 * epoch. `grantReveal` marks an explicit navigation (which re-grants the
 * temporary reveal); a passive projection rebind leaves the current grant —
 * including a user collapse — intact.
 *
 * `matchMessages` is compared by REFERENCE: the runner must pass the SAME set
 * object while the resolved representative cards are unchanged (it does — see
 * the runner's `resolveSearchMatchMessages`). A fresh equal set is treated as a
 * change, which is why the runner mirrors the published identity. */
export interface TranscriptSearchPresentation {
  readonly matchMessages: ReadonlySet<TranscriptMessage>
  readonly target?: TranscriptSearchPresentationTarget
  readonly grantReveal?: boolean
}

/** Test-only structural counters for the search presentation hot path
 * (perf plan S1 §4.1): prove a same-window search interaction performs at most
 * one rebuild, no remeasure and no full transcript render. */
export interface TranscriptSearchPresentationDiagnostics {
  /** `rebuildMessages()` entries. */
  rebuilds: number
  /** `refreshMessageRows()` entries. */
  remeasures: number
  /** Calls to the indexed rendered-search lookup in the normal host path. */
  renderedMatchLookups: number
  /** Full rendered-result cache hits (`AltScreenSearchResult.changed === false`). */
  renderedMatchResultCacheHits: number
  /** Full `messagesView.render()` height probes. */
  fullRenders: number
  /** `setTranscript()` commits. */
  transcriptSets: number
  /** Disposable source-cell probe renders for the current plain-text target.
   * A static frame and every non-current card must contribute zero. */
  plainTextProofs: number
  /** Calls to the F1 Markdown cell proof for the current Assistant target.
   * Every non-current card and every View/scroll frame must contribute zero. */
  markdownProofs: number
  /** Real `scrollTo` mutations made by the one-shot post-paint occlusion
   * correction. A passive/scroll-only frame must contribute zero, and one
   * explicit navigation at most one. */
  occlusionCorrections: number
}

/** Test-only counters for transcript presentation invalidation. These counters
 * describe work that actually happened, not the intended branch. */
export interface TranscriptPresentationDiagnostics {
  setCalls: number
  structuralCommits: number
  contentCommits: number
  noopCommits: number
  dirtyBlocks: number
  mountReplacements: number
  rowMapRefreshes: number
  structuralFallbacks: number
  /** Uncached reveal-ancestry resolutions. A projection may resolve the two
   * independent requests' targets a small constant number of times; it must
   * never be proportional to rows or Work spans. */
  searchOwnerResolutions: number
}

/** Internal labels for the structural rebuild sites. */
export type TranscriptRebuildReason =
  | 'transcript-structure'
  | 'search-presentation'
  | 'focus-disclosure'
  | 'window'
  | 'resize'
  | 'renderer-registry'
  | 'theme-keymap'
  | 'context-identity'
  | 'local-card'
  | 'other'

/** The owned-task entry hosts wire to `runOwned` (diag pre-attached):
 * UI-layer one-shot flows route their async work through it instead of a
 * bare `void promise` (AGENTS.md hard rule). */
export type OwnedRunner = <T>(
  label: string,
  task: () => T | Promise<T>,
  options: Omit<OwnedTaskOptions<T>, 'diag' | 'sessionId'>,
) => void

/** The subagent viewer address: the exact direct parent + the child, the
 * catalog mode, the store activity, and the SURFACE authority. The mode
 * is the child's DURABLE semantic; the access is the CURRENT viewer
 * authority (plan §6.10) — a depth-1 continuable child is interactive,
 * everything else is read-only from this surface (a nested descendant
 * belongs to its exact parent, never to the root). The parent session id
 * pins the follow-up write path (the DSH continuation contract requires
 * the EXACT live direct parent Agent; the UI never guesses the parent
 * from the current live agent). */
export interface SubagentViewerTarget {
  /** The durable direct-parent session id authorizing the child. */
  readonly parentSessionId: string
  /** The durable child session id (stable across activations). */
  readonly childSessionId: string
  /** The child's durable creation label (display). */
  readonly label: string
  /** Catalog classification: `continuable` opens an interactive viewer,
   * `one-shot` stays read-only. NEVER derived from activity. */
  readonly mode: 'one-shot' | 'continuable'
  /** Store snapshot activity (running = live record, inactive = persisted
   * only). Display-only; it is NOT the success/failure of anything. */
  readonly activity: 'running' | 'inactive'
  /** The viewer's interaction authority (plan §6.10): mode is the durable
   * semantic, access is what THIS surface may do. `interactive-direct-child`
   * enables the follow-up editor; `readonly-one-shot` and `readonly-nested`
   * lock it (the mode is still displayed truthfully — a nested continuable
   * child is never relabeled one-shot). Absent = derived from the mode
   * (continuable → interactive-direct-child, one-shot → readonly-one-shot);
   * a nested row's caller must pass `readonly-nested` explicitly. */
  readonly access?: ViewerAccess
}

/** The active side conversation identity carried by the TuiApp side surface. */
export interface SideSurfaceTarget {
  readonly parentSessionId: string
  readonly sideSessionId: string
  readonly title?: string
  readonly parentTitle?: string
}

/** One semantic Workflow card action (PR2 plan §12.5/§14.2): the TUI emits
 * the intent, the HOST resolves it — member authority against the real
 * Task Center / Subagent catalog, and the scoped Task Viewer opening. The
 * app never queries a session service itself. The scoped-agent actions
 * carry the display context (run name / readable phase label) so the host
 * can title the scoped Task Viewer without re-deriving the model. */
export type WorkflowAction =
  | { readonly kind: 'open-member'; readonly runId: string; readonly seq: number; readonly childId: string }
  | {
    readonly kind: 'open-phase-agents'
    readonly runId: string
    readonly name: string
    readonly phaseLabel: string
    readonly childIds: readonly string[]
  }
  | { readonly kind: 'open-run-agents'; readonly runId: string; readonly name: string; readonly childIds: readonly string[] }

/** The display-subject PRESENTATION projection (M3-5 PR1): the
 * Session-owned presentation facts that are otherwise durable MAIN state,
 * re-projected from the resolved child `SessionStatus` while the child viewer
 * is the display subject. It is a DISPOSABLE projection of the committed
 * StatusSnapshot, never an independent authority: clearing it restores the
 * untouched main state with its latest values. */
export interface DisplaySubjectPresentation {
  /** The display subject's session id (the child session identity). */
  readonly sessionId: string
  /** The display subject's workspace root. */
  readonly workspaceRoot: string
  /** The display subject's durable session title ('' = unknown). */
  readonly title: string
  /** The display subject's todo list ([] = nothing known here — the main
   *  durable list is never a stand-in). */
  readonly todos: readonly TodoItem[]
  /** The display subject's rendered goal-badge text (undefined = no badge). */
  readonly goal: string | undefined
}

/** One todo entry as logged by todo/write; statuses and text verbatim. */
export interface TodoItem {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

/** One question in a user-questions ask (dsh shape mirrored for testability). */
export interface TuiQuestion {
  /** Stable caller-provided id, echoed in the answer. */
  id: string
  /** The question to display. */
  question: string
  /** Optional short heading/group label. */
  header?: string
  /** Optional detail block rendered dimmed above the options (Web parity). */
  detail?: string
  /** Optional choices rendered as a numbered menu. */
  options?: readonly { label: string; description?: string }[]
  /** Whether more than one option may be selected. */
  multiSelect?: boolean
  /** Presentation intent: approve names the recommended option label; the
 * official plan-review intent also carries the reviewed tool call identity
 * (presentation-only — the answer encoding is identical either way). */
  intent?: { kind: string; approve?: string; callId?: string }
  /** Mask the free-text row's rendered content (an authorization secret
   *  prompt). The real value stays in the input's memory and is returned
   *  in the answer; only the DISPLAY is bullets, and nothing is logged,
   *  put in history, or shown anywhere else. */
  masked?: boolean
}

/** One answered question, keyed by id. */
export interface TuiQuestionAnswer {
  /** The answered question id. */
  id: string
  /** Selected option labels. */
  selected: string[]
  /** Free-text answer for questions without options. */
  custom?: string
}

/** Caller-owned presentation status of one live Question flow (M3-3B timed
 * lifecycle): a mutable status line plus the real-answer-mutation hook the
 * countdown freeze observes. The flow never derives either from a guess. */
export interface TuiQuestionStatus {
  /** Status line rendered above the tabs; `undefined` renders none. */
  text?: string
  /**
   * Split-Client only: the flow is a LIVE forwarded interaction the Agent is
   * blocked on (never a continued late-answer form). The modal-safe
   * navigation hint paints only when this is true and the navigation control
   * is installed.
   */
  navigationEligible?: boolean
  /** Fired on the FIRST real answer mutation (selection / text / skip). */
  onAnswerMutation?: () => void
  /**
   * Fired on EVERY real answer mutation with the flow's current local
   * progress, so an owner that parks the flow (M3-3B continued Question) can
   * keep the user's answers, free text and current question across reopen.
   */
  onDraftChange?: (draft: QuestionFlowDraft) => void
  /** Local progress to seed the flow with (reopening the SAME parked call). */
  initialDraft?: QuestionFlowDraft
  /**
   * SB-3: the LIVE invocation's human-commit admission. Called in the SAME
   * synchronous stack as this flow's `settled` latch, BEFORE any reentrant
   * presentation callback. `false` refuses the human decision: the flow stays
   * unsettled and the invocation ends through its own official lifetime —
   * never a fabricated answer, never a Deny/answer on its behalf.
   */
  commit?: () => boolean
  /**
   * The OFFICIAL Question's owning Session identity (presentation-only). A
   * plan-review inspection compares it with the CURRENT display subject before
   * locating a tool card, so a question of another Session can never navigate
   * this one. It never reaches the wire or the answer.
   */
  reviewSessionId?: string
}

/** Live state of one user-questions flow (the QuestionFlow seat). */
export interface QuestionState {
  flow: QuestionFlow
  /**
   * Whether the CURRENT main Agent is blocked on this flow's input. Supplied by
   * the caller that owns the interaction lifecycle: the Agent question channel's
   * LIVE foreground wait (`true`), a CONTINUED late-answer form whose Agent has
   * already continued (`false`), or a Client-local dialog (`false`). Only `true`
   * may become the pane's `waiting_input` — "this form came from the Agent
   * channel" is NOT the same fact as "the Agent is blocked on it".
   */
  agentInputWait: boolean
  /** The mounted QuestionFrame, while this flow owns the editor seat. */
  frame?: QuestionFrame
  /**
   * Overlay handles suspended (hidden) while this flow owns the seat; they
   * are restored when the LAST queued flow settles, or transferred to the
   * next flow. The frontmost suspended handle may own further hidden
   * overlays through overlayDependents (reverse modal order).
   */
  suspendedOverlays: Set<OverlayHandle>
  resolve: (answers: TuiQuestionAnswer[]) => void
  reject: (error: unknown) => void
  signal?: AbortSignal
  onAbort?: () => void
  /** Caller-owned status line for this flow (timed claim / remaining time). */
  status?: TuiQuestionStatus
  /** Latched by settle/cancel: every askQuestions promise settles exactly once. */
  settled?: boolean
}

/** Live state of one Save Location prompt (the editor-seat directory
 * chooser). One prompt on screen at a time; a second request while one is
 * active is refused (the caller notifies — the prompt is a narrow
 * Client-local interaction, not a queueable flow). */
export interface SaveLocationState {
  prompt: SaveLocationPrompt
  /** The mounted SaveLocationFrame, while the prompt owns the editor seat. */
  frame?: SaveLocationFrame
  /** Overlay handles suspended (hidden) while the prompt owns the seat. */
  suspendedOverlays: Set<OverlayHandle>
  resolve: (result: SaveLocationResult) => void
  reject: (error: unknown) => void
  signal?: AbortSignal
  onAbort?: () => void
  /** Latched by settle/cancel: every askSaveLocation promise settles exactly once. */
  settled?: boolean
}

/**
 * Phase 3A / PR-B: the ONE optional editor-seat tenant a private Client-local
 * caller may project into the editor seat while no BLOCKING owner (Question /
 * Approval / Save Location) is live. The component and its lifecycle stay
 * CALLER-owned — the record only holds the cleanup lease (the seat mount is
 * non-owning, and `EditorSeatHolder` stays the sole owner of the
 * host/plugin editor it manages).
 */
export interface OptionalSeatSpec {
  readonly component: Component & Focusable
  /** The caller's subject/currentness guard (session/generation identity):
   * re-read on open, before every restore, before input and before any
   * re-projection. */
  readonly isCurrent: () => boolean
  /** The caller's ONE real cleanup path. */
  readonly close: () => void
}

/** Live state of the single optional seat tenant (0 or 1 valid records). */
export interface OptionalSeatRecord extends OptionalSeatSpec {
  /** Per-open identity: a late lease may only ever retire its OWN record. */
  readonly token: object
  /**
   * `active` = the current seat projection/input occupant; `parked` = a
   * blocking owner took the seat (the tenant keeps its own state and receives
   * no input until the LAST blocker settles). This is NOT a physical focus
   * flag — physical focus is always read from the live screen.
   */
  phase: 'active' | 'parked'
  /** Latched BEFORE `close()` runs: the caller's cleanup happens once. */
  finalized: boolean
}

/** One picker row; `group` renders a workspace-style header before the group. */
export interface PickerItem {
  value: string
  label: string
  description?: string
  group?: string
}

/** One category tab of a categorized picker (e.g. /sessions: Main / All /
 * Subagents). Tab cycles the open categories; the active category's header
 * titles the picker. The `items` factory runs on every activation (open,
 * Tab cycle, setItems/refresh), so a caller may read live state (e.g. a
 * title map filled in the background). */
export interface PickerCategory {
  /** Stable id (setCategory target). */
  id: string
  /** Short tab label. */
  label: string
  /** Picker title while this category is active. */
  header: string
  /** Rows for this category, rebuilt on every activation. */
  items: () => readonly PickerItem[]
  /** Whether Tab cycles through this category (default true). A
   * non-cyclable category (e.g. the Session Browser's search projection)
   * is entered ONLY programmatically: Tab skips it in browse mode, and
   * never leaves it while the search query is non-empty. */
  cyclable?: boolean
  /** When true, this category's rows are EXTERNALLY filtered by the
   * caller: the picker renders WITHOUT its internal substring filter
   * (enableSearch: false), and a separate search Input is shown whose
   * changes feed `onFilterChange` — the caller re-filters the items. The
   * caller's items are the membership authority; the picker only
   * renders/cursors/selects. Used by the Session Browser's search
   * projection (a Host-authoritative hit must never be dropped by a
   * substring re-filter). */
  externalFilter?: boolean
}

/** Host-internal live state of the open categorized picker (Tab cycling). */
export interface CategorizedPickerState {
  /** The category tabs, in cycle order. */
  readonly categories: readonly PickerCategory[]
  /** Index of the active category. */
  index: number
  /** Close the CURRENT overlay (select/cancel/close/abort all funnel here). */
  close(): void
  /** Advance to the next category (Tab), carrying the search query. */
  cycle(): void
}

/** Options for {@link TuiApp.openPicker}. */
export interface PickerOptions {
  /** Show a search input; typing filters rows by id/label/description. */
  enableSearch?: boolean
  /** Title line above the rows (carries `filtered/total` when search is on). */
  header?: string
  /** Text shown when no row matches the filter. */
  noMatchText?: string
  /** Pre-fill the search input (e.g. `/sessions <query>`). */
  initialQuery?: string
  /** Overlay width in cells (default 64). */
  width?: number
  /** Overlay max height in rows (default 24). */
  maxHeight?: number
  /** Render the key-hint footer line. */
  showHint?: boolean
  /** Phase 4: abort the picker (closes it and fires onCancel). */
  signal?: AbortSignal
  /**
   * Called whenever the live search filter changes — typed edits AND
   * programmatic `setFilter` — with the new query value. Not called when
   * the query value is unchanged, and never after the picker closed. A
   * pure Client/TUI capability: the caller (e.g. the Session Browser's
   * debounced content search) observes the filter without touching the
   * picker component.
   */
  onFilterChange?: (query: string) => void
  /** Optional category tabs: Tab cycles them while the picker is open. The
   * picker opens on `categories[0]`; the caller's `items` argument is only
   * the initial rows (the first category's factory wins on activation). */
  categories?: readonly PickerCategory[]
  /**
   * Marquee the SELECTED row's primary label when it overflows (plan §7):
   * the label scrolls horizontally cell by cell while selected; every
   * other region (tree connector, current marker, description) stays
   * fixed. Only the selected row animates, at most one timer per picker,
   * disposed on close. `labelPartsOf` splits the presentation prefix
   * (tree connector + current marker) from the marqueeable title so the
   * prefix never scrolls (plan §7.7); `now` injects the clock (tests).
   */
  marquee?: {
    labelPartsOf?: (label: string) => { prefix: string; title: string }
    now?: () => number
  }
}

/**
 * Why an open Task Browser was retired. (B4-B retired `'promote'` with the
 * modal Quick; the remaining reasons cover every live close path — this is
 * the owner-notification signal, not a product action.)
 */
export type TaskBrowserCloseReason = 'cancel' | 'select' | 'external'

export interface SessionHubOverlayRecord {
  readonly component: SessionHubOverlay
  frame: ResponsiveOverlayFrame
  frameToken: { active: boolean }
  readonly handle: OverlayHandle
  readonly screen: TuiMainScreen | TuiAltScreen
  readonly options: SessionHubOpenOptions
  geometryKey: string
  readonly retireOnce: (reason: TaskBrowserCloseReason) => void
}

/** Options for {@link TuiApp.openTaskBrowser}. */
export interface TaskBrowserOptions {
  /** Show explicit `/` search mode when true. */
  enableSearch?: boolean
  /** Title line above the rows (carries live counts). */
  header?: string
  /** Text shown when no row matches the filter. */
  noMatchText?: string
  /** Overlay width in cells, or a terminal-width percentage. */
  width?: number | `${number}%`
  /** Overlay max height in rows, or a terminal-height percentage. */
  maxHeight?: number | `${number}%`
  /** Rows visible before the list scrolls (default 10). */
  maxVisible?: number
  /** Full (management) presentation — the modal Quick mode is retired (B4-B). */
  mode: 'full'
  openedFrom?: 'command'
  scope?: 'active' | 'all'
  typeFilter?: string | null
  expandedIds?: readonly string[]
  collapsedIds?: readonly string[]
  selectedId?: string
  preferredValue?: string
  /** Initial loading state while the runtime catalog is being fetched. */
  loading?: boolean
  /** Cached rows remain visible with this refresh failure. */
  refreshError?: string
  /** Use `Subagents / transcripts` and `Jobs / executions` group labels. */
  groupLabels?: boolean
  /** Re-list task data. */
  onRefresh?: () => void
  /** Confirmed Stop: emitted only after the S → Y confirmation chord. */
  onStop?: (value: string) => void
  /** Per-row companion split capability for the selected Work Job row. */
  canSplitRow?: (value: string) => boolean
  /** First-time viewport exposure of attention rows (the ack signal). */
  onViewportExpose?: (ids: readonly string[]) => void
  /**
   * The browser reached its terminal closure, whatever removed it: an explicit
   * user/Esc/selection/promotion close or a PHYSICAL disposal that never went
   * through the returned closer (`TuiApp.dispose`, a fullscreen screen swap, a
   * broker detach). Fired EXACTLY once per open, and NEVER for a mere
   * suppression (`setHidden`/a Job detail hiding its parent) — the parent
   * instance survives those. The owner uses it to release the child Job
   * observer that lives under this browser.
   */
  onRetired?: (reason: TaskBrowserCloseReason) => void
  /** FR2: the READ-ONLY Team page DTO. Absent = Work-only (no Team tab). */
  team?: TeamBrowserPresentation
  /** FR2: physical pointer final admission (captured subject / browser token /
   *  non-cleanup), read by the tab/filter/Team hit paths. */
  interactionCurrent?: () => boolean
  /** Workflow-scoped browser: render only the Work tab and lock Tab. */
  readonly singleTabWork?: boolean
}

/** Live control of an open picker. */
export interface PickerHandle {
  /** Close the picker without a selection. */
  close(): void
  /** Replace the rows while the picker is open; the active query re-applies.
   * On a CATEGORIZED picker this re-runs the ACTIVE category's items
   * factory instead (the argument is ignored — the factory reads live
   * state); prefer {@link refresh} there. */
  setItems(items: readonly PickerItem[]): void
  /** Categorized pickers only: re-run the ACTIVE category's items factory
   * (e.g. after background data the factory reads landed). No-op on a
   * plain picker. */
  refresh?(): void
  /** Categorized pickers only: switch to a category by id (re-running its
   * items factory). No-op on a plain picker. */
  setCategory?(id: string): void
  /** Categorized pickers only: the ACTIVE category id (the caller tracks
   * browse state across a programmatic category switch). */
  getCategory?(): string
  /** The live search filter (the query the user sees/edits). */
  getFilter?(): string
  /** Set the live search filter programmatically (applies to the current
   * rows; the search input follows). Callers deferring an initial query
   * until real rows land use this so pre-row STATUS rows (loading,
   * refusal) are never hidden behind a prefilled filter. */
  setFilter?(filter: string): void
  /** Host-internal: drop the abort listener (the imperative select
   * broker's settle path — a settled promise must not retain the
   * listener on the caller's signal). */
  _removeAbortListener?(): void
}

/**
 * The opening options of ONE Job workspace (Phase 3B / B1-A). The opener (the
 * Task Runtime Job viewer) owns the observation; the app owns only the
 * temporary physical screen lease over it.
 */
export interface JobInspectorOpenOptions {
  /** The ONE captured Job state of this workspace instance (the opening row
   *  before the first observed snapshot). */
  readonly initial: JobInspectorState
  /** The live Stop capability (instance/subject/status fenced by the opener). */
  readonly canStop: () => boolean
  /** The opener's Stop intent (the existing `jobObservation.stop` call). */
  readonly onStop: () => void
  /** The ONE re-entrant closure notification: the opener releases its
   *  observation and retires its viewer token here, and may synchronously open
   *  a newer Job. */
  readonly onClose: () => void
}

/** The returned control of an open Job workspace. Both methods are fenced by
 *  THIS workspace instance: a stale handle can neither repaint nor close a
 *  newer one. */
export interface JobInspectorHandle {
  /** Replace the presented Job state (presentation only; never a source write). */
  update(state: JobInspectorState): void
  /** Leave the Job workspace and restore the surface that opened it. */
  close(): void
}

/**
 * The ONE short-lived Job workspace screen lease. The Job renders in its own
 * temporary alt screen while the screen that opened it — the regular surface or
 * the transcript alt screen, TOGETHER with its object tree, focus and live
 * state — is only STOPPED. `TuiApp.fullscreen` stays the user's transcript
 * display mode throughout.
 */
export interface JobWorkspaceRecord {
  readonly token: object
  readonly screen: TuiAltScreen
  readonly panel: JobInspectorPanel
  readonly returnScreen: TuiMainScreen | TuiAltScreen
  readonly returnFocus: Component | null
  /** Latch + release this instance's screen and panel exactly once. */
  readonly finalizeOnce: () => void
  /** The ONE close path: finalize, restore the return surface, then notify. */
  readonly close: () => void
}

/**
 * How one Settings workspace lease really ended (C2-R2). The reason is the ONE
 * distinction a post-close action may base a decision on: a `verified` field
 * whose physical effect must wait for the user to LEAVE the workspace is
 * applied only on `user-exit`.
 */
export type SettingsWorkspaceCloseReason = 'user-exit' | 'forced'

/**
 * The opening options of ONE Settings workspace (Phase 3B / B2-A). The
 * `/settings` command owns the readonly read projection; the app owns only the
 * temporary physical screen lease over it.
 */
export interface SettingsWorkspaceOpenOptions {
  /**
   * The two version facts the `About` page shows, read once per open on the
   * Client side: the bundle's own version and the installed Harness version
   * (undefined = unreadable). The panel never reads a version itself.
   */
  readonly aboutVersionFacts: {
    readonly tui: string
    readonly dsh: string | undefined
  }
  /**
   * C3: the lazily built per-open About status owner (the command layer
   * constructs it once per workspace open). The panel reads its immutable
   * snapshot and subscribes for repaints; the app never inspects it.
   */
  readonly aboutStatusSource?: () => import('../../app/command/about-status.ts').AboutStatusController
  /** C3: one semantic About entry (exactly one scoped snapshot refresh). */
  readonly onAboutEnter?: () => void
  /** C3: the About page left (pending About updates become no-ops). */
  readonly onAboutLeave?: () => void
  /**
   * The ONE host-write channel of a writable row (Phase 3B / B2-B). The command
   * owns the Host semantics (apply + persist + authoritative re-read) and
   * resolves with the REAL outcome; the workspace runs it through its owned task
   * entry and fences the settlement against THIS screen lease. Absent = the
   * workspace is read-only and its edit verbs report that no writer exists.
   */
  readonly onCommit?: (request: SettingsWorkspaceCommitRequest) => Promise<SettingsWorkspaceCommitOutcome>
  readonly daemonSetup?: DaemonSetupCapability
  readonly onDaemonSetupStatus?: DaemonSetupReadStatus
  readonly onDaemonSetupConfirm?: DaemonSetupConfirm
  /**
   * The lazy factory of the ONE embedded Plugin Manager page hosted INSIDE this
   * Settings workspace (`Settings → Plugins`). The app owner supplies it from
   * the shared surface Plugin Manager runtime; it is invoked only when the
   * Plugins content column is first really painted. `onYieldNavigation` is THIS
   * root's navigation yield: the page reports the intent and the root commits
   * the focus change.
   */
  readonly onOpenPlugins?: (
    onYieldNavigation: () => void,
    onManageComputerUse: () => string | undefined,
  ) => import('../plugin-manager/workspace.ts').EmbeddedPluginPage | undefined
  /** Fired once when the workspace is torn down by ANY path, with the reason
   *  the lease really closed. `user-exit` is the panel's own L0 Esc/Close
   *  gesture and everything else (forced teardown, an interrupting modal, a
   *  replacement screen) is `forced`. A callback that ignores the argument
   *  stays compatible (C2-R2). */
  readonly onClose?: (reason: SettingsWorkspaceCloseReason) => void
  /** The row this open selects first (the Web Settings return path,
   *  S2/PR-B §B3.4): a re-entry restores the SAME row instead of the default. */
  readonly initialRowId?: import('../panels/settings-workspace-panel.ts').SettingsWorkspaceRowId
  /** C2-R5: the typed professional page to mount on the first real body grant
   *  (a bare `/footer` or `/keybindings` deeplink). It is valid ONLY with the
   *  exact `initialRowId`; the command layer validates the pair before leasing. */
  readonly initialSpecialist?: import('../panels/settings-workspace-panel.ts').SettingsWorkspaceSpecialistRoute
  /** The category this open lands on (`/login` / `/logout` deeplinks). */
  readonly initialCategory?: SettingsWorkspaceCategoryId
  /** The Models page a deeplink opens (only with `initialCategory: 'models'`). */
  readonly initialModelsView?: ModelsInitialView
  /** The Account page a deeplink opens (only with `initialCategory: 'account'`). */
  readonly initialAccountView?: AccountInitialView
  /** The Models page factory (the screen lease stays with the workspace). */
  readonly createModelsPage?: (
    initial: ModelsInitialView,
    openAccount: () => void,
  ) => SettingsAuthPage | undefined
  /** The Account page factory. */
  readonly createAccountPage?: (initial: AccountInitialView) => SettingsAuthPage | undefined
  /** FR5-A: the one staged Subagent settings page in the SAME Settings lease. */
  readonly createSubagentSettingsPage?: (
    done: () => void,
    onAuthoritativeChange: () => void,
  ) => import('../panels/settings-workspace-panel.ts').EmbeddedSpecialistPage | undefined
  /** The auxiliary-model shared default and task override Detail tenant. */
  readonly createAuxiliaryModelsPage?: (
    done: () => void,
    onAuthoritativeChange: () => void,
  ) => import('../panels/settings-workspace-panel.ts').EmbeddedSpecialistPage | undefined
  /** FR5-B: the one numeric page shared by the Agent-loop and Shell-execution
   *  Settings rows, in the SAME Settings lease. SUX-01: the Agent-loop route is
   *  the inline Detail tenant and consumes the Root's explicit entry intent. */
  readonly createHostNumericSettingsPage?: (
    kind: 'agent-loop' | 'shell-execution',
    done: () => void,
    onAuthoritativeChange: () => void,
    entry?: 'change' | 'details',
  ) => import('../panels/settings-workspace-panel.ts').EmbeddedSpecialistPage | undefined
  /**
   * C2-R4: the ONE embedded Web Search / Fetch settings page factory. It is
   * mounted in the SAME Settings lease/body when the user activates the Tools
   * row that carries `specialist: 'web-settings'`; `done` returns to that row
   * and `navigateToModels` is the root's narrow page-switch intent (the page's
   * credential row opens the EXISTING Models page on the typed initial view in
   * the same lease — never `/login` text and never a secret).
   */
  readonly createWebSettingsPage?: (
    done: () => void,
    navigateToModels: (initial: ModelsInitialView) => void,
  ) => import('../panels/settings-workspace-panel.ts').EmbeddedSpecialistPage | undefined
  /**
   * C2-R5: the ONE same-lease Footer layout page factory (the EXISTING
   * `FooterConfiguratorPanel` over its model/composer/save transaction).
   */
  readonly createFooterConfiguratorPage?: (
    done: () => void,
    onAuthoritativeChange: () => void,
  ) => import('../panels/settings-workspace-panel.ts').EmbeddedSpecialistPage | undefined
  /**
   * C2-R5: the ONE same-lease Keyboard shortcuts page factory (the EXISTING
   * `KeybindingEditorPanel` over the ONE `KeybindingEditorController`).
   */
  readonly createKeybindingsPage?: (
    done: () => void,
    onAuthoritativeChange: () => void,
  ) => import('../panels/settings-workspace-panel.ts').EmbeddedSpecialistPage | undefined
  /**
   * FR3: the ONE same-lease MCP servers page factory. The page's controller
   * starts its single watch only after this factory runs on the live lease.
   */
  readonly createMcpServersPage?: (
    done: () => void,
  ) => import('../panels/settings-workspace-panel.ts').EmbeddedSpecialistPage | undefined
  /** PR-5/MAC-09 v2: the ONE same-lease Computer Use page factory. */
  readonly createComputerUsePage?: (
    done: () => void,
    openPlugins: () => void,
  ) => import('../panels/settings-workspace-panel.ts').EmbeddedSpecialistPage | undefined
  /**
   * PR-A: the ONE same-lease `Host · Web UI` page factory. The page paints the
   * running Split Host's Web state and the persisted next-start preference in
   * this ONE lease and writes each through its own existing owner.
   */
  readonly createWebUiPage?: (
    done: () => void,
  ) => import('../panels/settings-workspace-panel.ts').EmbeddedSpecialistPage | undefined
  /**
   * PR-B: the ONE same-lease `Host · ACP access` page factory. The page paints
   * the running Split Host's local ACP listener state and the persisted
   * next-start preference in this ONE lease and writes each through its own
   * existing owner.
   */
  readonly createAcpAccessPage?: (
    done: () => void,
  ) => import('../panels/settings-workspace-panel.ts').EmbeddedSpecialistPage | undefined
  /**
   * PR-3A: the ONE same-lease `General · Remote access` page factory. The page
   * paints the running Host network state, edits the next-start network
   * preference and copies a remote TUI login link in this ONE lease.
   */
  readonly createRemoteAccessPage?: (
    done: () => void,
  ) => import('../panels/settings-workspace-panel.ts').EmbeddedSpecialistPage | undefined
  /** The companion pane detail tenant factory (same Settings lease). */
  readonly createCompanionPanePage?: (
    done: () => void,
    onAuthoritativeChange: () => void,
  ) => import('../panels/settings-workspace-panel.ts').EmbeddedSpecialistPage | undefined
}

/** The returned control of an open Settings workspace, fenced by THIS instance:
 *  a stale handle can never close a newer workspace. */
export interface SettingsWorkspaceHandle {
  /** Leave the Settings workspace and restore the surface that opened it. */
  close(): void
  /** Repaint ONE row with facts another authority changed, WITHOUT re-reading
   *  the TUI settings document (S2/PR-B §B3.4 — a workspace surface keeps its
   *  ONE guarded document read). A superseded/closed lease is inert. */
  refreshRow(rowId: SettingsWorkspaceRowId, facts: SettingsWorkspaceRowFacts): void
  /**
   * Invalidate an OPEN candidate choice for ONE writable field whose authority
   * changed (e.g. a Connection generation change). The stale selection exits
   * `choosing` before any new Confirm can dispatch it to a different Host.
   */
  invalidateChoice(field: import('../panels/settings-workspace-panel.ts').SettingsWorkspaceWritableField): void
  /**
   * C2-R5: settles when the typed deeplink page really mounted on the leased
   * first frame, failed, or the workspace was torn down. Commands await this to
   * return a REAL error instead of leaving a silently empty row. Resolves
   * `{ok:true}` immediately for opens without a typed deeplink.
   */
  whenInitialSpecialistSettled(): Promise<import('../panels/settings-workspace-panel.ts').SettingsInitialSpecialistSettlement>
}

/** The ONE per-open capture and callback set the PiTUI Session Workspace
 *  command layer supplies. `subject` is the only currentness this open may
 *  use: the panel never re-reads the live Session. */
export interface SessionWorkspaceOpenOptions {
  readonly subject: SessionBrowserSubject
  readonly onQueryChange: (raw: string) => void
  readonly onLoadMoreSearch?: SessionWorkspacePanelHost['onLoadMoreSearch']
  readonly onResume: (sessionId: string) => void
  /** Session Workspace PR2: the renderer's committed-frame typed selection
   *  report, with Browse/Search provenance. The shared read owner owns the
   *  debounced exact read; this lease only forwards it while THIS record owns
   *  the physical screen. */
  readonly onInspectorSelection?: (selection: SessionInspectorSelection | undefined) => void
  /** Session Workspace PR2: ONE explicit full Session-id Markdown read for the
   *  local Reader. The command bridge composes the open, reader and runner
   *  cancellation signals; this lease only forwards it while THIS record owns
   *  the physical screen. */
  readonly readMarkdown: (sessionId: string, signal: AbortSignal) => Promise<SessionMarkdownReadResult>
  readonly onUseDirectory?: (workspaceId: string, canonicalPath: string) => void
  readonly onNewSession?: (workspaceId: string, settle?: (outcome: import('../../app/command/session-browser-presentation.ts').SessionBrowserNewSessionSettlement) => void) => void
  readonly onAddDirectory?: (
    path: string,
    settle: (outcome: import('../../app/command/session-browser-presentation.ts').SessionBrowserDirectorySettlement) => void,
    options?: import('../../app/command/session-browser-presentation.ts').SessionBrowserAddDirectoryOptions,
  ) => void
  /** Session Workspace PR3: the ONE optional read-only Host directory browse
   *  seam. Installed on the panel ONLY when this open really carries it. */
  readonly onListDirectory?: SessionWorkspacePanelHost['onListDirectory']
  /** SB-3: the ONE archive action owner behind the same-lease Actions page. */
  readonly onArchiveSession?: SessionWorkspacePanelHost['onArchiveSession']
  /** SB-3: the explicitly confirmed Stop-and-Archive follow-up. */
  readonly archiveCurrentSupported?: SessionWorkspacePanelHost['archiveCurrentSupported']
  readonly onConfirmArchiveStop?: SessionWorkspacePanelHost['onConfirmArchiveStop']
  /** SB-3: restore one proven archived Session. */
  readonly onUnarchiveSession?: SessionWorkspacePanelHost['onUnarchiveSession']
  /** SB-4A: pin/unpin the exact painted Session through the ONE root owner. */
  readonly onPinSession?: SessionWorkspacePanelHost['onPinSession']
  readonly onUnpinSession?: SessionWorkspacePanelHost['onUnpinSession']
  /** SB-4B: the ONE selected Rename owner behind the same-lease editor. */
  readonly onRenameSession?: SessionWorkspacePanelHost['onRenameSession']
  readonly onRenameAdmission?: SessionWorkspacePanelHost['onRenameAdmission']
  /** SB-4C: the ONE publication-only selected Fork owner. */
  readonly onForkSession?: SessionWorkspacePanelHost['onForkSession']
  /** SB-3: copy the complete canonical Session id through the shared policy. */
  readonly onCopySessionId?: SessionWorkspacePanelHost['onCopySessionId']
  /** SB-5: the registered-Folder verbs behind the same-lease Folder Actions. */
  readonly onRenameWorkspace?: SessionWorkspacePanelHost['onRenameWorkspace']
  readonly onMoveWorkspace?: SessionWorkspacePanelHost['onMoveWorkspace']
  readonly onRemoveWorkspace?: SessionWorkspacePanelHost['onRemoveWorkspace']
  readonly onArchiveAllWorkspaceSessions?: SessionWorkspacePanelHost['onArchiveAllWorkspaceSessions']
  readonly workspaceMoveAnchor?: SessionWorkspacePanelHost['workspaceMoveAnchor']
  readonly workspaceOrderPosition?: SessionWorkspacePanelHost['workspaceOrderPosition']
  /** SB-5 follow-up: the same-lease Workspace folders editor and read probe. */
  readonly onUpdateWorkspaceEnvironment?: SessionWorkspacePanelHost['onUpdateWorkspaceEnvironment']
  readonly onCheckWorkspaceEnvironmentResources?: SessionWorkspacePanelHost['onCheckWorkspaceEnvironmentResources']
  /** SB-3/SB-6: apply ONE Client-local view option (F4 View Options page). */
  readonly onSetViewOption?: SessionWorkspacePanelHost['onSetViewOption']
  /** The physical lease's ONE close notification (user Esc, blocking-owner
   *  pre-emption or surface teardown). An owner-origin `close()` suppresses it. */
  readonly onClose: () => void
  readonly initialMode: 'browse' | 'search'
  readonly initialBrowseScope: 'current' | 'all'
  readonly initialDirectoryChooser?: boolean
  readonly currentWorkspaceId?: string
  readonly initialDirectoryEntry?: boolean
  readonly initialDirectoryPath?: string
}

/** The returned control of ONE open Session Workspace, fenced by THIS lease
 *  record: a stale handle can never repaint or close a newer screen. */
export interface SessionWorkspaceHandle {
  setSnapshot(
    snapshot: SessionBrowserReadSnapshot,
    options?: string | { readonly initialQuery?: string; readonly inspectorOnly?: boolean },
  ): void
  workspaceUnavailable(message: string): void
  /** M5-U-D: ONE accepted official Activity sample for the accepted roster
   *  revision it belongs to, plus the Client-root forwarded-answer eligibility
   *  read view. A stale/closed lease is inert. */
  setActivityFacts(facts: SessionWorkspaceActivityFacts): void
  /** M5-U-D: ONE failed Activity sample. Nonfatal: the roster, search and Reader
   *  stay usable and every activity fact becomes Unknown. */
  activityUnavailable(message: string): void
  close(): void
  isDisposed(): boolean
}

/** The controller-backed bindings of ONE Schedule workspace open. */
export interface ScheduleWorkspaceBindings {
  /** The CURRENT controller snapshot (the panel reads it on every frame). */
  readonly snapshot: () => ScheduleWorkspaceSnapshot
  /** The ONE intent entry; the controller owns every semantic. */
  readonly dispatch: (intent: ScheduleIntent) => void
  /** Teardown notification of THIS lease (the controller is disposed here). */
  readonly onClose?: () => void
  /** Use one empty-state recommendation: the app closes the lease first. */
  readonly onUseRecommendation?: (prompt: string) => void
}

/** The instance-fenced handle of ONE Schedule workspace open. */
export interface ScheduleWorkspaceHandle {
  /** Leave the Schedule workspace and restore the surface that opened it. */
  close(): void
  /** Publish a newer controller snapshot and repaint; inert once superseded. */
  update(snapshot: ScheduleWorkspaceSnapshot): void
}

/**
 * Split-Client only: the ONE modal-safe no-answer navigation control Alt+W
 * uses while a forwarded Question/Approval owns the editor seat.
 *
 * `begin()` commits the Client-root presentation-only hold and withdraws the
 * local modal seat, returning the one-shot release; the official request stays
 * live and keeps its Host lifetime. `open()` exercises the EXISTING registered
 * `/sessions` entry (never a second listing or a private fallback). The
 * composition root installs this only after the command registration settled.
 */
export interface NoAnswerNavigationControl {
  /** Whether the registered `/sessions` entry can present its Browser here. */
  available(): boolean
  /** Commit the root hold and withdraw the local modal seat. */
  begin(): () => void
  /** Open the EXISTING registered Session Workspace. */
  open(): void
}

/**
 * The ONE PiTUI Host Editor `←←` composition control (M5-U-E).
 *
 * It is deliberately NARROW: the composition root installs the already
 * registered `/sessions` entry's availability, the A3 scope authority's
 * synchronous capture and the SAME command body opened with the All initial
 * browse scope. The gesture itself (two unclaimed physical Left presses, the
 * transient latch, its invalidation) stays inside this TuiApp instance; this
 * control never owns a listing, a Session identity, a Screen or a Host read.
 */
export interface EditorWorkspaceEntryControl {
  /** Whether the registered `/sessions` entry can present its Browser here. */
  available(): boolean
  /** Capture the app's ONE current Session/generation (sessionless included). */
  captureIsCurrent(): () => boolean
  /** Invoke the registered `/sessions` UI body with the All initial scope. */
  openAll(): void
}

/**
 * The ONE transient first-Press latch of the Host Editor `←←` gesture. Purely
 * discardable surface state: it pins the monotonic first-press clock, the
 * editor edit epoch, the installed control identity and the captured Session
 * scope currentness. Nothing durable (SessionId, Screen, Reader) is stored.
 */
export interface LeftWorkspaceArm {
  readonly at: number
  readonly editEpoch: number
  readonly control: EditorWorkspaceEntryControl
  readonly current: () => boolean
}

/**
 * The ONE short-lived workspace screen lease (Settings, the Session Workspace
 * and the Image UX screens). Like the Job workspace it renders in a temporary
 * alt screen while the surface that opened it — object tree, focus, draft and
 * scroll state — is only STOPPED, and it is MUTUALLY EXCLUSIVE with the Job
 * lease: at most one workspace owns the terminal at any time.
 */
/** The layout-root panel a workspace lease hosts (the Settings workspace). */
export type WorkspaceLeasePanel = Component & {
  dispose?(): void
  onCellPress?(x: number, y: number): void
  onCellClick?(x: number, y: number): void
  handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined
}

/** The ONE temporary fullscreen workspace lease (the Settings workspace, the
 *  Session Workspace or the Image UX PR2 picker/Viewer screen). The Plugin
 *  Manager is a CHILD of the Settings lease and never takes a workspace screen
 *  of its own. */
export interface WorkspaceLeaseRecord {
  readonly kind: 'settings' | 'image' | 'sessions' | 'schedule'
  readonly token: object
  readonly screen: TuiAltScreen
  readonly panel: WorkspaceLeasePanel
  readonly returnScreen: TuiMainScreen | TuiAltScreen
  readonly returnFocus: Component | null
  /** Latch + release this instance's screen and panel exactly once. */
  readonly finalizeOnce: () => void
  /** The ONE close path: finalize, restore the return surface, then notify. */
  readonly close: () => void
}

/** Live control of an open task browser (rows carry status/startedAt). */
export interface TaskBrowserHandle {
  /** Close the browser without a selection. */
  close(): void
  /** Replace the rows while the browser is open; the active query
   * re-applies. `preferredValue` is the row the cursor should land on when
   * the user has NOT moved it yet (plan §6.6 — the first running subagent,
   * else the first active job; the tree itself never re-sorts for the
   * cursor). */
  setItems(items: readonly TaskPanelItem[], preferredValue?: string): void
  /** Update loading/ready/stale state without replacing cached rows. */
  setRefreshState?(state: 'loading' | 'ready' | 'stale', error?: string): void
  /** FR2: replace (or, with `undefined`, REVOKE) the READ-ONLY Team page DTO. */
  setTeamPage?(value: TeamBrowserPresentation | undefined): void
  /** Read the presentation state for tests/embedders (the full projection
   *  snapshot; the Quick→Full restore consumer retired with the modal
   *  Quick, B4-B). */
  getViewState?(): TaskBrowserViewState
  /** Read projected rows for tests/embedders (the full projection). */
  visibleItems?(): readonly TaskPanelItem[]
  /** Read ONLY the rows the open viewport renders (the acknowledge scope). */
  viewportItems?(): readonly TaskPanelItem[]
}

/** Footer status data supplied by the runner. */
export interface StatusData {
  /** Provider/model label, e.g. `opencode-go/deepseek-v4-flash`. */
  model: string
  /** The working directory, shortened for display. */
  cwd: string
  /** Git branch name, empty when not a git checkout. */
  branch: string
  /** Active goal badge text (e.g. `goal ● objective`), when a goal is live. */
  goal?: string
  /** Completed turns and steps so far. */
  turns: number
  /** Steps (model requests) so far. */
  steps: number
  /** Current permission preset (read-only/workspace-write/danger-full-access/custom). */
  permission?: string
  /** Current context pressure in tokens, when measured. */
  contextTokens?: number
  /** Context window in tokens, when known. */
  contextWindow?: number
  /** M1: the structured usage facts (the footer's stats source). The
   * runner passes them through the status store; tests may supply them
   * directly. Absent = the footer renders the zeroed usage. */
  usage?: UsageStatus
}

/**
 * Phase 3B / B3-B: the narrow History currentness pair the TUI receives. It is
 * produced by ONE `SessionScopeAuthority.capture()` at Ctrl+R open time; the
 * `sessionId` names the scope the search filters by and `isCurrent` re-reads the
 * SAME captured scope (exact owner + generation, sessionless included) on every
 * acting entry. The pinned scope itself never crosses into the TUI.
 *
 * Declared HERE (not in `app/surface/runtime.ts`) because `scripts/bench.mts`
 * imports `src/tui-app.ts` directly under a DOM-less tsconfig: a type-only
 * import from the TUI into the surface runtime would pull that whole graph —
 * extension service included — into the bench program. `app/surface/runtime.ts`
 * reuses this exact declaration with a type-only import in the opposite
 * direction (it already imports `TuiAppOptions` from this module).
 */
export interface HistoryOpenScope {
  readonly sessionId: string | undefined
  readonly isCurrent: () => boolean
  /** The official Host scope face captured for the Remote History seat. */
  readonly remote?: import('../../client/history/remote-scope.ts').RemoteHistoryOpenScope
}

/** Injectable TuiApp options; every field is optional. */
export interface TuiAppOptions {
  /** How long a notify line stays before it auto-clears, in ms. */
  notifyDurationMs?: number
  /** Session workspace root; workspace-rooted path summaries display relative to it. */
  workspaceRoot?: string
  /** Tool presentation bridge (web-parity cards via the live tool registry). */
  present?: ToolPresenter
  /**
   * The durable-image loader + thumbnail theme (plan M8/M9). When wired,
   * user/assistant/tool-result image blocks render as inline thumbnails
   * (Kitty/iTerm2) with text fallbacks; absent, image blocks render as
   * their flat text only (the surface still works without the pipeline).
   */
  imageLoader?: import('../../client/media/image/loader.ts').ImageLoader
  /** Headless-test seam (M3-4 PR3 image L6): the runner's live image draft
   * store, exposed so a mounted test can stage REAL draft bytes through the
   * production intake surface. Never read by production code paths. */
  draftImageStoreForTest?: import('../../client/media/image/draft-store.ts').DraftImageStore
  /** Headless-test seam: the runner's live generic-file draft store, exposed
   * so a mounted test can stage REAL file drafts through the production
   * submission surface. Never read by production code paths. */
  draftFileStoreForTest?: import('../../client/media/attachment/file-draft.ts').DraftFileStore
  /**
   * The READ-ONLY composer draft-image projection (image UX plan PR1). The
   * runner supplies the live store's staged values; the preview never
   * stages, removes by id or changes submission order. Absent: the preview
   * band renders nothing (headless fixtures).
   */
  draftImagePreviewSource?: import('../../client/media/image/types.ts').DraftImagePreviewSource
  /**
   * Register the LIVE composer draft reader with the store, so an image that
   * Undo restored into the draft counts as ACTIVE again rather than as a
   * retention-only entry.
   */
  draftImagePreviewLiveDraft?: (read: () => string) => void
  /**
   * Reserve the submitted text's images for the SYNCHRONOUS submit bridge.
   * Acquired BEFORE the draft clear and released in the fork's `finally`
   * (Enter) or this app's `finally` (`submitDraft`), so the clear's undo
   * retirement can never evict an image the business owner is about to take
   * over. The narrow `DraftImageStore.pinReferenced` is the production
   * implementation.
   */
  draftImagePreviewReserve?: (text: string) => (() => void) | undefined
  /**
   * The Client-local undo-lease capability: the Store owns the bounded
   * retention budget, the host editor's real Undo history owns whether an
   * image can still come back. `TuiApp` only bridges actual editor
   * mutations and real history retirement — it keeps no mirror of either.
   */
  draftImagePreviewUndo?: import('../../client/media/image/draft-store.ts').DraftImageUndoLeasePort
  /**
   * The ONE application intake owner of a terminal bracketed pasted image
   * file path. The host editor forwards each proven paste receipt here and
   * consults its read-only delivery predicate BEFORE any submit/steer clear;
   * absent keeps the pasted path ordinary text (headless fixtures).
   */
  terminalPastedPath?: PastedImageIntakePort
  imageTheme?: import('../components/media/image-thumbnail.ts').ImageThumbnailTheme
  /**
   * PR-D: the Client-local SVG raster cache. Wired by the mount composition
   * (the same place the durable image loader is created); absent, an admitted
   * SVG still shows its description and source path, with no inline raster.
   */
  svgRasterLoader?: SvgRasterLoader
  /**
   * The presentation scope the transcript being built belongs to (M3-5 PR2
   * review, P1). The SURFACE supplies it; the renderer samples it ONCE per
   * `ImageThumbnail` construction and the component keeps that value for its whole
   * life, so a read always carries the OWNING presentation's authorization instead
   * of whichever subject is displayed when the (possibly deferred) read runs.
   */
  imageScope?: () => unknown
  /** Working-indicator frame interval in ms; injectable so tests stay fast. */
  workingIntervalMs?: number
  /**
   * Whether the injected terminal is Tern (`TERM_PROGRAM=tern`). A terminal
   * IDENTITY FACT read once by the process entry point
   * ({@link createProcessTui}) — `src/tui/terminal/tern.ts` owns the single
   * detection rule. Tern is the only terminal that receives the OSC 7 cwd
   * projection and the OSC 9;4 paused (`waiting_input`) refinement; every
   * other terminal — and every direct `new TuiApp(...)` construction — keeps
   * the plain boolean progress behavior. Defaults to false so headless
   * surfaces stay deterministic regardless of the developer's own terminal.
   */
  ternTerminal?: boolean
  /**
   * The authoritative main-Agent running truth already known BEFORE the mount
   * (the surface's pre-mount `agent/status` latch). It initializes the desired
   * progress state so the FIRST terminal acquisition asserts the FINAL state
   * directly: without it a fresh TuiApp starts idle, writes `clear` at the
   * mount and only then receives the latched `running` — a sub-frame
   * idle -> working flash on the pane (plan addendum §25). This latch holds
   * the main-Agent running truth only; compaction and Task Center active work
   * enter through their own setters after the mount. Defaults to false.
   */
  initialTerminalProgress?: boolean
  /**
   * The persisted "Terminal progress" presentation preference already known
   * before the mount (default {@link DEFAULT_TERMINAL_PROGRESS_MODE}). The mode
   * selects which protocols are physically reported; a protocol the mode does
   * NOT select is retired with one cleanup clear so a previous owner's residue
   * cannot survive into this surface.
   */
  terminalProgressMode?: TerminalProgressMode
  /**
   * READ-ONLY observation of the main-Agent LOGICAL status this app already
   * derives for itself
   * ({@link TerminalPresentationController.effectiveProgramStatus}). It is called
   * after the authoritative fact commit — never from the physical OSC writer —
   * so an external sink keeps reporting even when the terminal progress mode
   * is off or the PTY is temporarily owned by `$EDITOR`. The observer must be
   * synchronous and must not re-enter the app's status inputs.
   */
  onProgramStatus?: (status: ProgramStatus) => void
  /**
   * Synchronous, READ-ONLY terminal-ownership observation. `true` fires after
   * the app has really (re)acquired the physical screen at start/resume;
   * `false` fires before it releases the screen at stop/external-editor
   * suspend. The observer must not write through the app's status inputs and
   * must tolerate being called before it is armed. Absent keeps every
   * existing composition unchanged.
   */
  onTerminalOwnership?: (owned: boolean) => void
  /** Re-assert the surface's OSC 0 title after an exclusive terminal handoff. */
  restoreTerminalTitle?: () => void
  /**
   * The structural icon palette (emoji | symbols | minimal), read once at
   * startup from the persisted settings. Runtime switches go through
   * {@link TuiApp.setIconStyle} — renderers NEVER deep-read a settings
   * service per frame.
   */
  iconStyle?: IconStyle
  /**
   * The extension surface host (M2). When attached, the header/dock/footer
   * renders merge the extension outlets' content (header badges, dock
   * items, footer segments) into the host chrome. Optional — the surface
   * works identically without extensions.
   */
  extensionHost?: SurfaceHost
  /**
   * M0: the unified status projection store. When wired, the app's state
   * setters project their facts into the store (interaction/activity/
   * surface/plan); the runner derives the DSH-owned sections. Optional —
   * the surface works identically without it.
   */
  statusStore?: StatusStore
  /** The shared canonical display authority. Standalone surfaces default to Full. */
  displayState?: DisplayState
  /** Query coverage authority supplied by the mounted Direct/Remote composition. */
  initialSearchCoverage?: TranscriptSearchCoverage
  /** M5: fired when the terminal WIDTH materially changed (the command
   * surface refreshes on width changes — the runner coalesces to its
   * interval). */
  onTerminalResize?: () => void
  /**
   * PR2: the semantic Workflow card action sink (plan §14.2). The app
   * emits member-open / scoped-agent-browse intents; the HOST resolves
   * them (member authority against the real Task Center / Subagent
   * catalog, scoped Task Viewer opening). Optional — absent leaves the
   * Workflow card display-only.
   */
  onWorkflowAction?: (action: WorkflowAction) => void
  /**
   * Phase 3B/B4-B: the typed Task Quick selection route. The app calls it
   * AFTER the accessory has left Quick, with the CURRENT projected row's
   * stable `TaskPanelItem.value`; the surface Task Runtime resolves the
   * existing typed detail (Job view / subagent enterView / Question
   * reopen). Returning `false` means the route refused (stale row, session
   * fence, cleanup) — the app reports nothing further and the editor stays
   * where it is. A first-party internal option, NOT a Stable Extension API
   * member: a renderer without a Task Center never triggers it.
   */
  onQuickTaskSelect?: (value: string) => boolean
  /** Post-B4-B: opens the existing Full Task Center from Quick's separate
   *  navigation action. Optional; absence omits that action entirely. This is
   *  first-party internal wiring, not an extension API. */
  onQuickTaskOpenFull?: () => void
  /**
   * PR6: the Session Hub's on-demand single `TerminalPort.list()` probe,
   * temporary-row cleanup and probe capability. First-party internal options,
   * never a Stable Extension API member.
   */
  onQuickTaskProbe?: (mode: 'active' | 'probe', onSettled?: (found: boolean) => void) => void
  onQuickTaskLeave?: () => void
  canProbeQuickTerminals?: () => boolean
  /**
   * PR3: the Fullscreen footer's two FIRST-PARTY navigation entries. Both
   * are the existing business owners — the registered `/model` command body
   * and the Full Task Center — never a second picker/browser and never a
   * capability shadow. Absent means the footer placement stays inert
   * (standalone TuiApp fixtures keep no local fallback).
   */
  onFooterModelOpen?: () => void
  footerModelAvailable?: () => boolean
  onFooterTasksOpen?: () => void
  footerTasksAvailable?: () => boolean
  /**
   * M6: the plugin keybinding resolver (wired by the runner from the M5
   * KeybindingRegistry). Maps a NORMALIZED key (the InputRouter has
   * already decoded raw terminal input) → a plugin SEMANTIC action —
   * plugins never see raw terminal data. Optional — the surface works
   * identically without it.
   */
  pluginActionFor?: (key: import('../../extension/public-types.ts').NormalizedKey) => import('../../extension/public-types.ts').TuiAction | undefined
  /** M6: resolves the contribution id for keybinding health diagnostics. */
  pluginActionIdFor?: (key: import('../../extension/public-types.ts').NormalizedKey) => string | undefined
  /**
   * M7: the transcript/tool renderer registry (wired by the runner).
   * When present, tool cards and (optionally) messages may be rendered by
   * plugins; the host fallback stays when no renderer produces a view or
   * a renderer throws. Optional — the surface works identically without
   * it.
   */
  renderers?: RendererRegistry
  /**
   * M9: the editor registry (single-winner). When present, a plugin
   * editor may occupy the editor seat through the atomic handoff; the
   * host default editor is the fallback. Optional — the surface works
   * identically without it.
   */
  editorRegistry?: EditorRegistry
  /**
   * Client-local clipboard delivery for fullscreen drag-selection copy
   * (issue #7). When wired, the alt screen's selection copy routes through
   * this callback (the shared policy in src/client/clipboard/copy.ts: an independent
   * terminal-client OSC 52 leg plus an independent native/platform
   * compatibility leg) instead of the vendor's raw OSC 52 write; the
   * returned boolean drives the `Copied!` / `Copy failed` flash. Optional —
   * absent keeps the vendor's OSC 52 fallback.
   */
  copySelection?: (text: string) => Promise<boolean>
  /**
   * Host-owned link activation for fullscreen OSC 8 clicks: the alt
   * screen's mouse capture swallows the terminal's native click-to-open,
   * so the host opens http/https URLs itself (src/client/url/open.ts). Optional
   * — absent leaves fullscreen link clicks inert.
   */
  openExternalUrl?: (url: string) => void
  /**
   * Host-owned clipboard READ for the fullscreen right-click paste
   * (native Windows terminals lose their right-click paste under mouse
   * capture). Returns the clipboard text, or undefined when no backend
   * exists. Optional — absent keeps right-click inert.
   */
  readClipboardText?: () => Promise<string | undefined>
  /**
   * Delivered files (Delivered files PR1): the narrow read capability behind
   * the transcript tail and the `/deliverables` browser. `snapshot()` derives
   * the CURRENT display subject's delivered Turns on demand; `isCurrent()`
   * re-checks an already-captured snapshot against the live subject/projection.
   *
   * Optional: a headless/foreign renderer without it has NO operable owner for
   * the capped tail, so the tail fails open (every file visible) instead of
   * hiding files behind an entry nothing can execute.
   */
  deliveredFiles?: DeliveredFilesCapability
  /** Official Action Cards port (Split Remote); absent disables remote reads
   * and actions while the read-only projection can still be presented. */
  actionCards?: ActionCardsPort
  /**
   * Delivered files PR2: the Host READ capability for the Details preview,
   * already bound to one display subject. The app passes it through to the ONE
   * browser panel; absent, the preview paints the definite unavailable state.
   */
  deliveredFilePreview?: (snapshot: DeliveredFilesSnapshot) => DeliveredFilePreviewCapability | undefined
  /**
   * Delivered files PR2: the surface diagnostic sink for an UNCLASSIFIED preview
   * failure (the panel still paints the generic readable state). Absent leaves
   * the failure unlogged — the app never invents a log route of its own.
   */
  onDeliveredFileDiagnostic?: (message: string, error: unknown) => void
  /**
   * The keyboard exit-confirmation window in ms (issue #8);
   * injectable so headless tests never wait the real 1.5s. The footer
   * hint's lifetime is EXACTLY this window — the two share one timer.
   */
  exitConfirmWindowMs?: number
  /**
   * Phase 2: the ADVANCED normalized input capture route (wired by the
   * runner from the service's advanced registry). Consulted by the host
   * input path AFTER its own capturing flows (questions, approvals,
   * overlays) and reserved lifecycle keys, and BEFORE the editor and the
   * Stable keybindings — an advanced plugin can preempt ordinary
   * editor/panel input, never a Host question/approval/overlay or a
   * fatal-recovery shortcut. Optional — the surface works identically
   * without it.
   */
  advancedInputRoute?: (data: string) => 'consumed' | 'passed'
  /**
   * Phase 3: the UNSTABLE raw input route (wired by the runner from the
   * service's unstable registry). Consulted by the host input path BEFORE
   * terminal protocol decoding — a raw capture can see, consume or rewrite
   * ANY chunk. The returned outcome is applied exactly once (a rewrite
   * goes straight to the host decoder, never re-entering the chain).
   * Optional — the surface works identically without it.
   */
  unstableInputRoute?: (data: string, surfaceId: string) => import('../../extension/internal/unstable-input.ts').UnstableRawRouteResult
  /**
   * Phase 3: whether any raw capture is live (the host arms the emergency
   * fail-safe only while captures exist, so the fail-safe never changes
   * ordinary Esc behavior). Optional.
   */
  unstableInputsLive?: () => boolean
  /**
   * Phase 3: the raw capture registry revision (the fail-safe tracker
   * stamps each Esc press with it — a release/re-register bumps the
   * revision, so presses from a previous capture session never count
   * toward a new session's triple-Esc). Optional.
   */
  unstableInputsRevision?: () => number
  /**
   * Phase 3: the Host emergency fail-safe release (wired by the runner to
   * the service's `_unstableEmergencyRelease`). Triggered by the
   * host-owned triple-Esc pattern BEFORE the captures are consulted — it
   * cannot be rewritten or consumed by a capture. Optional.
   */
  unstableFailSafeRelease?: () => void
  /** The private Host accepted-history read.
   *  Kept opaque in the public options surface: the concrete port and its
   *  private wire contract must not enter the published declaration graph.
   *  Absent (no official Remote seat capability), Ctrl+R is a refused no-op. */
  historySearchRead?: unknown
  /** The composition diagnostics channel for the Remote seat's detached reads. */
  historySearchDiag?: Diag
  /** The composition-owned concrete Remote seat factory; opaque here so the
   *  private wire contract never enters the published declaration graph. */
  historySeatFactory?: unknown
  /**
   * The Client root's process-lifetime input-recall memory, injected by the
   * composition root. The editor stack is its disposable mirror, and the
   * recall projection survives the renderer's own HMR replacement. A mount
   * without it owns no recall authority.
   */
  inputRecall?: InputMemoryRecall
  /**
   * Phase 3B / B3-B: the ONE History currentness bridge. Called exactly once per
   * Ctrl+R open; the returned pair pins the Session owner + generation and the
   * official Remote scope face captured at that instant. Every acting entry
   * re-reads `isCurrent`, so a same-id reopen, an A→B→A switch, a same-owner
   * generation bump or a dead Remote scope all refuse stale History work.
   * Absent (or without its Remote capture), Ctrl+R never opens the seat (no
   * string-identity fallback and no second local search source exist).
   */
  captureHistoryScope?: () => HistoryOpenScope
}

/** The fold-hint owner of one collapsible card (the thinking-disclosure
 * redesign, plan §12): `click` — fullscreen mouse-owned secondary cards
 * (Thinking included); `ctrl+o` — the ordinary keyboard master
 * (tool/system/compaction); `alt+t` — the Thinking bulk owner (regular);
 * `undefined` — a card that is ALWAYS expanded (regular Focus
 * non-Thinking secondaries, no hint needed). Each disclosure has exactly
 * one bulk owner: Ctrl+O never touches Thinking. */
export type ExpandHint = 'click' | 'click-fold' | 'fold' | 'thinking' | undefined

/** The outer-to-inner container nodes the temporary search reveal must open so
 * the matched row becomes visible. Every node is a container that actually
 * HIDES the row on the current surface; a flat/fail-open container mints no
 * node. The Focus root is represented by its own `searchTargetTurn()` reveal
 * and is not repeated here. */
export type SearchRevealPath = TranscriptContainerPath

/**
 * The CURRENT Focus projection's derived row ownership, published once from the
 * final blocks. It answers presentation questions only; canonical structure
 * remains the sole Work segmentation authority.
 */
export interface FocusProjectionFacts {
  /** Every row the projection emitted as a message block. */
  readonly messages: ReadonlySet<TranscriptMessage>
  /** Rows emitted outside a Focus root / Work container (raw card authority). */
  readonly independent: ReadonlySet<TranscriptMessage>
  /** Rows emitted with a Focus-root ancestry but no Work container. */
  readonly rootOwned: ReadonlySet<TranscriptMessage>
  /** Rows emitted inside an actually materialized Work header. */
  readonly workOwnerByMessage: ReadonlyMap<TranscriptMessage, TranscriptMessage>
  /** The Focus root turn from each row's emitted ancestry. */
  readonly rootTurnByMessage: ReadonlyMap<TranscriptMessage, number>
  /** Work owners whose header block the projection actually emitted. */
  readonly workOwners: ReadonlySet<TranscriptMessage>
}

/**
 * One bounded resolution of the two INDEPENDENT temporary reveal requests for
 * the current projection/publication. It is derived from the current root
 * scope and actual Work headers, then reused by every row/container lookup.
 */
export interface RevealResolution {
  readonly messages: readonly TranscriptMessage[]
  readonly publication: number
  readonly preset: DisplayPreset
  readonly fullscreen: boolean
  readonly disclosureAvailable: boolean
  readonly openWorkOwners: ReadonlySet<TranscriptMessage>
  readonly searchTarget: TranscriptMessage | undefined
  readonly planTarget: TranscriptMessage | undefined
  readonly materializedWorkOwners: ReadonlySet<TranscriptMessage> | undefined
  readonly searchPath: SearchRevealPath | undefined
  readonly planPath: SearchRevealPath | undefined
  readonly unionPath: SearchRevealPath | undefined
}

/** The Work a live Preparing call belongs to: the turn's still-open trailing
 * Process run, or a NEW (ephemeral) pending run when that run was closed. */
export type WorkPreparingOwner =
  | { readonly kind: 'trailing-run'; readonly span: TranscriptWorkSpan }
  | { readonly kind: 'pending-run' }

/** One live-only transcript block containing preparing tool rows. It is
 * kept outside FocusProjectedBlock so no ephemeral row can enter the Focus
 * activity projection or durable transcript model. Focus-expanded blocks carry
 * their owner turn only for visual placement and blank-row hit testing. The
 * Compact Work/Context-cluster blocks are presentation-only projections: their
 * owners are the stable first-member TranscriptMessages. */
export type TranscriptWorkBlock = {
  kind: 'work'
  span: TranscriptWorkSpan
  /** The live Preparing summary of the NEWEST Work span of its turn (the
   * only span whose Tool slot may claim the streaming call). */
  preparingSummary?: string
  /** The outer-to-inner semantic container ancestry of the Work header
   * (Focus nests it under its Thought root). */
  containerPath?: TranscriptContainerPath
}

export type TranscriptClusterBlock = { kind: 'context-cluster'; cluster: ContextCluster; expanded: boolean; containerPath?: TranscriptContainerPath }

export type TranscriptRenderBlock = FocusProjectedBlock | TranscriptWorkBlock | TranscriptClusterBlock | {
  kind: 'streaming-tool-previews'
  previews: readonly StreamingToolPreview[]
  turn?: number
  /** The semantic container ancestry of a live preview inserted into an open
   * Work/Thought tail (never the globally appended pending-run block). */
  containerPath?: TranscriptContainerPath
} | {
  kind: 'pending-tail'
  item: PendingTailRow
} | {
  kind: 'inherited-history-fold'
  sideSessionId: string
  folded: boolean
  inheritedCount: number
  hasUnloadedOlder: boolean
  parentTitle?: string
}

export type LocalShellPlacement = Omit<UserShellPresentationPlacement, 'acceptedOrder'>

export interface LocalShellEntry {
  message: TranscriptMessage
  placement: LocalShellPlacement
  acceptedOrder: number
  /** Client-local Session-submission outcome; absent while pending/succeeded. */
  submission?: UserShellSubmissionState
}

/** Canonical Work/cluster membership for one `messages` window, memoized on
 * the array identity (one linear projection per window). The Work lifetimes are
 * derived in the SAME bounded scan so no card re-walks the transcript at render
 * time; their turn-boundary input is the sibling `turnActivities` snapshot. */
export interface CanonicalTranscriptIndex {
  readonly messages: readonly TranscriptMessage[]
  readonly turnActivities: ReadonlyMap<number, TurnActivity>
  readonly structure: readonly TranscriptStructureBlock[]
  readonly workSpans: readonly TranscriptWorkSpan[]
  readonly workByMember: ReadonlyMap<TranscriptMessage, TranscriptWorkSpan>
  readonly clusterByMember: ReadonlyMap<TranscriptMessage, ContextCluster>
  readonly workLifetimes: ReadonlyMap<TranscriptMessage, WorkLifetime>
}

/** One cached component for a transcript message (stage J render cache). */
export interface MessageComponentEntry {
  component: Component
  /** Monotonic presentation version of the live component: an in-place
   * setText update and a full rebuild both bump it so a content refresh can
   * distinguish a changed same-instance component from an unchanged one. */
  contentVersion?: number
  /** Lazily-owned rendered-search corpus/results cache. It follows this
   * message's live component entry and is pruned with it. */
  renderedSearchIndex?: AltScreenSearchIndex
  /** The fold boundary the component was built at (Ctrl+O / windowing). */
  boundary: number
  /** The long-user fold boundary the component was built at. It is derived
   * from USER turns only, so a change in the user turn set that does not move
   * the process boundary (e.g. a newer user prompt arriving) must still
   * rebuild the affected user bubbles — hence its own cache-identity slot. */
  userBoundary: number
  /** The transcript content width a width-BAKING build truncated its
   * folded rows at — set ONLY when the host build bakes width into the
   * component (folded system/compaction/tool cards; see
   * {@link TuiApp.bakesFoldedWidth}). Undefined for render-time
   * width-aware builds (markdown, bubbles, Thinking compact, plugin
   * views), which re-derive every frame and must NOT invalidate the
   * renderer cache on a resize. A stale bake would wrap at the new paint
   * width (the right-gutter resize matrix). */
  builtWidth?: number
  /** The theme revision at build time (colors are baked into the ANSI). */
  themeRev: number
  /** The icon style at build time (glyphs are baked into the header). An
   * icon-style switch must rebuild the entry — the cache never serves a
   * frame painted in the old palette (plan §34.9). */
  iconStyle: IconStyle
  /** Whether the entry renders expanded (boundary + click override). */
  expanded: boolean
  /** The full-reveal flag (tool bodies / large diffs): per-card override
   * OR any REGULAR expanded root. Part of the cache identity — a
   * Focus toggle must rebuild the diff presentation. */
  fullReveal: boolean
/** The fold-hint owner: click (fullscreen mouse-owned), ctrl+o (the
   * keyboard master), alt+t (the Thinking bulk owner) or undefined
   * (regular Focus secondaries are always full). Part of the cache
   * identity — a surface switch must not reuse the old hint. The RENDERED
   * hint resolves the EFFECTIVE key through the keymap (a remap updates
   * the copy; the identity field stays semantic). */
  expandHint: ExpandHint
  /** The delivered-files SURFACE signature the tail was painted for
   *  (`pointer`/`plain` × `command`/`none`). A regular→fullscreen switch (or a
   *  preset switch, or a mount without the browser capability) changes which
   *  actions the tail really paints, so the cache must rebuild even though the
   *  message and the fold boundary are unchanged. */
  deliverableSurface: string
  /** Action Cards surface/capability signature for this build. */
  actionCardSurface?: string
  /** Action Cards state revision this component was built at. */
  actionCardRevision?: number
  /** Whether this build mounted the Action Card tail. */
  actionCardTail?: boolean
  /** The keymap revision the fold-hint string was rendered at: the
   * RENDERED hint bakes the EFFECTIVE key, so a keymap rebuild (user
   * remap, safe-mode flip, plugin sync) must invalidate every cached
   * fold hint — the semantic owner alone cannot detect a remap (review
   * finding). */
  keymapRev: number
  /** The search presentation revision at build time: a Workflow search-only
   * context row or a PTC search reveal changes the rendered rows without
   * changing the semantic expansion, so the search revision must invalidate
   * the cached component. */
  searchPresentationRev?: number
  /** The values the component was built from, for O(1) staleness checks:
   * text-bearing kinds compare the CURRENT text object — an unchanged
   * message keeps the same string instance, so the check is O(1) and
   * streaming chunks (which create a new string) reliably miss. */
  text?: string
  /** The full content blocks (user/assistant) the component was built
   * from — an immutable array identity, so a settled image block landing
   * on a text-only component marks it stale (round-1 finding 2). */
  content?: unknown
  /** The ordered Assistant display-only projection; its array identity plus
   * presentation revision ensures live opaque rows invalidate the cache. */
  displayBlocks?: unknown
  /** Live indexed Assistant mutations can retain the projection array in
   * place; this revision remains part of the cache identity. */
  presentationRevision?: number
  /** The committed visual-projection revision of an Assistant row. A new
   * published figure (or a cleared sidecar) must rebuild the one Assistant
   * body at its existing row, never mint a second transcript row. */
  visualPresentationRevision?: number
  /** Durable assistant interruption metadata; the marker is rendered outside
   * the assistant body so searchable/model-facing text stays unchanged. */
  interrupted?: boolean
  /** The tool card's result content blocks identity (review finding 7): a
   * resultBlocks transition to image-bearing content must rebuild the
   * card even when the flattened result text barely changed. */
  resultBlocks?: unknown
  running?: boolean
  label?: string
  summary?: string
  status?: string
  args?: string
  result?: string
  meta?: unknown
  members?: unknown
  /** The Workflow disclosure revision the card was built at (PR2 plan
   * §16.8): Run/Phase toggles and one-shot transitions rebuild the card. */
  workflowDisclosureRev?: number
  /** PTC nested sub-calls (the parent card's `subCalls` tree). */
  subCalls?: unknown
  /** The sub-call disclosure revision at build time (cache key). */
  subCallExpandedRev?: number
  /** The PTC subtree mutation revision at build time (cache key). */
  subtreeRevision?: number
  /** The historical Timeline receipt cache revision at build time. */
  timelineReceiptRevision?: number
  error?: { name: string; code: string }
  /** Compaction card facts (kind 'compaction'). */
  items?: number
  tokens?: number
  errorText?: string
  /** Command card facts (kind 'command'): the settled outcome object —
   * replaced (never mutated) on settlement, so identity is the cache key.
   * The compaction card reuses it for its fused command's outcome. */
  commandOutcome?: unknown
  /** The fused manual-compaction command (kind 'compaction'): the combined
   * owner appears when the correlation is established — a later fuse or
   * settlement must rebuild the card. */
  compactionSourceCommand?: unknown
  /** M7: the renderer that produced this component, when one did (the
   * cache identity — plan §12.1: a renderer HMR/unload must rebuild). */
  rendererId?: string
  /** M7: the renderer registry revision at build time. */
  rendererRevision?: number
  /** The Agent Context sender display name the component was built with
   * (kind 'system'): a title/catalog label landing must rebuild exactly the
   * affected relay/settled cards, never the whole transcript. */
  senderDisplayName?: string
}

export interface ExitConfirmationTrigger {
  /** Canonical identity, including the leader prefix when applicable. */
  readonly identity: string
  /** The direct or completing effective key. */
  readonly key: KeyId
  /** The user-facing effective trigger label. */
  readonly label: string
  /** Set for a leader sequence so its prefix can span confirmation presses. */
  readonly leaderKey?: KeyId
  /** A Ctrl+C completion keeps the clear-draft behavior on first press. */
  readonly clearsDraft: boolean
}

/** The semantic press/release fence for one fullscreen transcript cell. */
export type TranscriptCellGesture = {
  ownerId: string
  row: number
  hitId: string
  columns: number
  termRows: number
  /** Image UX PR2: the resolved column span of an image hit (the info
   * control range or the body row's full span). Press and release must
   * resolve the SAME span; rows outside the image area leave it unset so the
   * original row-only hit map/route is unchanged. */
  imageSpan?: { startCol: number; endCol: number }
  /** PR2.5: the resolved column span of a published-visual hit (an action
   * verb's painted cells or the thumbnail pixel body's placement width).
   * Press and release must resolve the SAME span. */
  visualSpan?: { startCol: number; endCol: number }
  /** Delivered files PR1: the resolved column span of a delivered-files
   * action cell (a per-file `Details` verb or the list `Browse all` verb).
   * Press and release must resolve the SAME span. */
  deliverableSpan?: { startCol: number; endCol: number }
  /** Action Cards: the resolved action cell columns. */
  actionCardSpan?: { startCol: number; endCol: number }
}

/** PR3: one press on a PAINTED first-party root-Footer placement. The
 * release may only act on the EXACT painted frame revision, placement,
 * cell and terminal geometry the user pressed — never on a same-id target
 * that repainted onto the cell. */
export type FooterPressGesture = {
  readonly screen: TuiAltScreen
  readonly compositionRevision: number
  readonly subjectKind: 'main' | 'subagent' | 'side'
  readonly viewerGeneration?: number
  readonly id: FooterClickId
  readonly placement: string
  /** Absolute screen cell (0-based; half-open columns). */
  readonly row: number
  readonly startCol: number
  readonly endCol: number
  /** The exact pressed cell inside the hit span: a release at any OTHER cell
   * never synthesizes a click, so the gesture retires and the fork's armed
   * multi-click history is consumed. */
  readonly pressX: number
  readonly pressY: number
  readonly columns: number
  readonly termRows: number
  /* Painted-frame geometry fencing (plan §9.1): the footer is bottom-anchored
   * pinned chrome with `shrink: 0`, so its painted box is a pure function of
   * the terminal geometry (columns/termRows, both fenced) and the composed
   * line count (fenced by the projection revision, whose key carries the
   * full text). Any reachable box change therefore necessarily moves one of
   * the fenced values — the absolute hit cell + revision + screen identity
   * below ARE the complete box fence, and storing the box separately would
   * add a redundant latch for an unreachable state. */
}

/** One footer hit translated to ABSOLUTE screen cells of the painted
 * frame. */
export type PaintedFooterHit = {
  readonly id: FooterClickId
  readonly placement: string
  readonly row: number
  readonly startCol: number
  readonly endCol: number
}

/** PR3: the footer composition that belongs to the last PAINTED fullscreen
 * frame, with its painted box and absolute hit cells. A value never
 * outlives the frame it describes: every consumer checks the live screen,
 * terminal geometry and projection revision before acting. */
export type PaintedFooterProjection = {
  readonly screen: TuiAltScreen
  readonly revision: number
  readonly subjectKind: 'main' | 'subagent' | 'side'
  readonly columns: number
  readonly termRows: number
  readonly top: number
  readonly left: number
  readonly width: number
  readonly height: number
  readonly hits: ReadonlyArray<PaintedFooterHit>
}

/** PR3: one transient composition awaiting its paint commit. */
export type PendingFooterProjection = {
  readonly revision: number
  readonly subjectKind: 'main' | 'subagent' | 'side'
  readonly projection: FooterPaintProjection
}

/** One blocking-owner inspection gesture: the owner identity is part of the
 * fence so a press cannot survive that owner's settle or transfer to the
 * normal fullscreen click path. */
export type ModalTranscriptGesture<T extends object> = TranscriptCellGesture & {
  owner: T
  target: 'transcript' | 'todo'
}

export type ModalPeekState =
  | { readonly kind: 'question'; readonly owner: QuestionState }
  | { readonly kind: 'approval'; readonly owner: ApprovalSheetFrame }

export interface ModalPeekPressGesture {
  readonly owner: QuestionState | ApprovalSheetFrame
  readonly columns: number
  readonly termRows: number
  readonly row: number
}

/** Fullscreen pointer gesture payloads; kinds are mutually exclusive in one slot. */
export type DraftPreviewGesture = {
  remove: DraftPreviewRemoveHit
  columns: number
  termRows: number
  viewerGeneration: number
}

export type WorktreeDockPressGesture = {
  readonly version: number
  readonly geometryRevision: number
  readonly action: DockWorktreeAction
  readonly columns: number
  readonly termRows: number
}

export type ApprovalPressGesture = {
  readonly frame: ApprovalSheetFrame
  readonly gesture: ApprovalMouseGesture
}

export type PointerGesture =
  | { readonly kind: 'fullscreen-cell'; readonly gesture: TranscriptCellGesture }
  | { readonly kind: 'modal-peek'; readonly gesture: ModalPeekPressGesture }
  | { readonly kind: 'question-press'; readonly gesture: QuestionMouseGesture }
  | { readonly kind: 'question-transcript'; readonly gesture: ModalTranscriptGesture<QuestionState> }
  | { readonly kind: 'approval-press'; readonly gesture: ApprovalPressGesture }
  | { readonly kind: 'approval-transcript'; readonly gesture: ModalTranscriptGesture<ApprovalSheetFrame> }
  | { readonly kind: 'draft-preview'; readonly gesture: DraftPreviewGesture }
  | { readonly kind: 'footer'; readonly gesture: FooterPressGesture }
  | { readonly kind: 'worktree-dock'; readonly gesture: WorktreeDockPressGesture }

export type PointerGesturePayload<K extends PointerGesture['kind']> =
  Extract<PointerGesture, { readonly kind: K }> extends { readonly gesture: infer G } ? G : never

/** One mounted transcript image OCCURRENCE (Image UX PR2): the source
 * ContentBlock position (message OBJECT + image ordinal) and the immutable
 * read source the thumbnail captured at construction. `imageIndex` is the
 * image block's rank among ALL image blocks of its message (an open opaque
 * assistant image block reserves a rank too), never the durable
 * attachmentId — the same attachment shown in two messages, or twice in one
 * message, is two independent occurrences. */
export type TranscriptImageOccurrence = {
  readonly message: TranscriptMessage
  readonly imageIndex: number
  readonly ref: ImageAttachmentRefLike
  /** The presentation scope captured at thumbnail construction; the viewer
   * reads through exactly this value, never a fresh current subject. */
  readonly scope: unknown
  /** The mounted thumbnail component when the host rendered pixels for this
   * occurrence (a loader-less host keeps a metadata-only occurrence). */
  readonly thumbnail?: ImageThumbnail
}

/** One rendered image occurrence's painted hit geometry inside its message:
 * message-relative rows plus the info row's right-edge control columns. The
 * info row is always the thumbnail's FIRST rendered row. */
export type TranscriptImageHit = {
  readonly occurrence: TranscriptImageOccurrence
  readonly infoRow: number
  /** First body row (inclusive); equal to bodyEnd when no body is painted. */
  readonly bodyStart: number
  /** One past the last body row (exclusive). */
  readonly bodyEnd: number
  /** The cells the painted PIXEL body can occupy: `[0, bodyEndCol)`. A click
   * beyond it is inside the row but outside the image, so it is NOT a viewer
   * target (the thumbnail never paints wider than this ceiling). */
  readonly bodyEndCol: number
  /** The info row's painted control span [startCol, endCol); zero width when
   * no control was painted (regular surface / narrow). */
  readonly controlStartCol: number
  readonly controlEndCol: number
}

/** One column-ranged image hit identity of a painted fullscreen row
 * (Image UX PR2): the info row's right-edge control (`collapse`) or any
 * visible body row (`view`). A row listed here resolves through this
 * descriptor — an info row outside its control span resolves `inert` and
 * must never fall through to the card/container ladder. */
export type FullscreenImageRowHit = {
  readonly row: number
  readonly kind: 'info' | 'body'
  /** The `[startCol, endCol)` control span for an info descriptor. */
  readonly controlStartCol: number
  readonly controlEndCol: number
  readonly hitId: string
}

/** One column-ranged published-visual cell of a painted fullscreen row: the
 * figure's real action verb (`copy`/`view`) or its painted thumbnail pixel body
 * (`body`). A row listed here resolves through this descriptor — any other cell
 * of the figure is `inert` and must never fall through to the card disclosure. */
export type FullscreenVisualRowHit = {
  readonly row: number
  readonly kind: 'action' | 'body' | 'inert'
  /** The first painted cell of this row (the body's placement start; 0 for
   * action/inert rows, whose segments carry their own ranges). */
  readonly startCol: number
  /** The widest painted cell of this row (body placement width / action row). */
  readonly endCol: number
  /** Body rows only: the viewer hit identity. */
  readonly hitId?: string
  /** Action rows only: every painted verb's exact cell range. */
  readonly segments?: ReadonlyArray<{
    readonly startCol: number
    readonly endCol: number
    readonly hitId: string
  }>
}

/**
 * The painted delivered-files action cells of one row (Delivered files PR1).
 * A row listed here resolves through this descriptor: a cell outside every
 * segment is `inert`, so the card's tail rows can never fall through to the
 * Assistant disclosure ladder.
 */
export type FullscreenDeliverableRowHit = {
  readonly row: number
  readonly segments: ReadonlyArray<{
    readonly startCol: number
    readonly endCol: number
    readonly hitId: string
  }>
}

/** One column-ranged Action Card action cell of a painted fullscreen row. */
export type FullscreenActionCardRowHit = {
  readonly row: number
  readonly segments: ReadonlyArray<{
    readonly startCol: number
    readonly endCol: number
    readonly hitId: string
  }>
}

/** The exact published-visual occurrence one mounted figure paints: the
 * Assistant row object, its ref and the EXACT publication object the sidecar
 * committed when the figure was built. */
export type TranscriptVisualHandle = {
  readonly message: TranscriptMessage
  readonly ref: string
  readonly publication: PublishedVisual
  /** The session-display epoch this handle was minted in: an A→B→A subject
   * change bumps it, so no press/selection/copy receipt/viewer survives. */
  readonly generation: number
}

/** One figure's painted geometry in one transcript row map entry. */
export type TranscriptVisualHit = {
  readonly handle: TranscriptVisualHandle
  readonly top: number
  readonly height: number
  readonly actions: ReadonlyArray<{
    readonly action: 'copy' | 'view'
    readonly row: number
    readonly startCol: number
    readonly endCol: number
  }>
  readonly thumbnailBody?: {
    /** FIGURE-relative half-open row range of the REAL pixels: the entry row of
     *  `startRow` is `top + startRow`. Never compare these against an entry row
     *  directly — that mix made a figure's own title/description rows the pixel
     *  band and left the painted pixels inert. */
    readonly startRow: number
    readonly endRow: number
    /** Entry-relative first/last+1 column of the REAL pixels. Kitty placements
     *  begin under the Assistant bullet indent; a Direct SIXEL DCS is
     *  positioned by the Screen at column 1, so the figure reports startCol 0
     *  and the host must not add the indent. */
    readonly startCol: number
    readonly endCol: number
  }
}

/**
 * One painted delivered-files action cell of an Assistant card (Delivered
 * files PR1): the message-relative row plus the EXACT painted columns of a
 * per-file `Details` verb or of the list `Browse all` verb, with the stable
 * hit identity the press/release fence compares. Only cells the component
 * really painted exist here — the card never invents a target.
 */
export type TranscriptDeliverableHit = {
  readonly row: number
  readonly startCol: number
  readonly endCol: number
  readonly action: 'browse' | 'details'
  /** Index into the message's `deliverables` (details only). */
  readonly fileIndex?: number
  readonly hitId: string
}

/** One painted Action Card action cell, in message-relative row/columns. */
export type TranscriptActionCardHit = {
  readonly row: number
  readonly startCol: number
  readonly endCol: number
  readonly cardId: ActionCardId
  readonly actionId: string
  readonly hitId: string
}

/** One PAINTED transcript row of the committed fullscreen frame snapshot
 * (Image UX PR2 / PR2.5): the owner/height plus the row-level semantic
 * identities, the column-ranged image descriptors and the published-visual
 * cells painted in that row. Values only — the snapshot never references a
 * live row entry. */
export type FullscreenPaintedRow = {
  readonly ownerId: string
  readonly height: number
  readonly hits: ReadonlyArray<string>
  readonly imageHits?: ReadonlyArray<FullscreenImageRowHit>
  readonly visualHits?: ReadonlyArray<FullscreenVisualRowHit>
  readonly deliverableHits?: ReadonlyArray<FullscreenDeliverableRowHit>
  readonly actionCardHits?: ReadonlyArray<FullscreenActionCardRowHit>
}

/** One rendered transcript block in the fullscreen row map (mouse
 * hit-testing): the message/activity owner, the painted height, the
 * image occurrence hits, the PTC sub-call header spans, the Workflow card hit
 * spans, and the Focus owner mark. The per-row SEMANTIC hit identity
 * (fullscreenRowHitIdentity) is derived from these spans. */
export type FullscreenRowEntry = {
  message?: TranscriptMessage
  activity?: TurnActivity
  /** The stable disclosure identity of an ephemeral pending-user block. */
  pendingKey?: string
  /** The stable disclosure identity of a Compact Work span (its owner). */
  workOwner?: TranscriptMessage
  /** The stable disclosure identity of an ambient Context cluster (its owner). */
  clusterOwner?: TranscriptMessage
  /** The active Side identity of the inherited-history fold banner. */
  inheritedFoldSideId?: string
  inheritedFolded?: boolean
  height: number
  /** Image UX PR2: every mounted image occurrence's painted geometry. */
  attachments: ReadonlyArray<TranscriptImageHit>
  /** PR2.5: every mounted published-visual figure's painted geometry. */
  visuals: ReadonlyArray<TranscriptVisualHit>
  /** The outer-to-inner semantic container ancestry of this row (projected, not
   * geometry-guessed). `undefined` means the row is owned by no container. */
  containerPath?: TranscriptContainerPath
  subCallHits?: ReadonlyArray<{ top: number; height: number; subCallId: string }>
  workflowHits?: ReadonlyArray<{ top: number; height: number; hit: WorkflowHit }>
  /** The visible long-user disclosure hit range (entry-relative): the WHOLE
   * user-text bubble in either state (expand while collapsed, collapse while
   * expanded). Rows matching no hit stay inert so chrome like the pending
   * status line never becomes an implicit button. */
  userDisclosureHits?: ReadonlyArray<UserDisclosureHit>
  /** Delivered files PR1: the painted action cells of the card's tail. */
  deliverables: ReadonlyArray<TranscriptDeliverableHit>
  /** Action Cards: the painted action cells of the card's tail. */
  actionCards: ReadonlyArray<TranscriptActionCardHit>
  hasTrailingSpacer: boolean
}

/** The direction one visible long-user disclosure control performs. */
export type UserDisclosureAction = 'expand' | 'collapse'

/** What one long-user disclosure control acts on: a durable transcript
 * message or an ephemeral pending-user row (identified by its stable key). */
export type UserDisclosureTarget =
  | { readonly kind: 'durable'; readonly message: TranscriptMessage }
  | { readonly kind: 'pending'; readonly key: string }

/** One bidirectional long-user disclosure hit: the entry-relative row range
 * [startRow, endRow) of the user-text BODY, the direction, and the target.
 * The action is explicit so a stale press/release fence can never confuse an
 * expand target with a collapse target that repainted onto the same cell. */
export type UserDisclosureHit = {
  readonly startRow: number
  readonly endRow: number
  readonly action: UserDisclosureAction
  readonly target: UserDisclosureTarget
}

export type RenderedViewSearchHit = {
  readonly component: Component
  readonly blockIndex: number
  readonly localMatchIndex: number
  readonly matchKey: string
  readonly firstTranscriptRow: number
  readonly lastTranscriptRow: number
}

export type RenderedViewSearchBlockSnapshot = {
  readonly component: Component
  readonly lines: readonly string[]
}

export type RenderedViewSearchState = {
  readonly query: string
  readonly hits: readonly RenderedViewSearchHit[]
  readonly blocks: readonly RenderedViewSearchBlockSnapshot[]
  readonly currentIndex: number
  readonly width: number
}

/** The single-call outcome of the current Assistant Markdown source proof:
 * proven cells, or the honest reason they are absent. */
export type AssistantMarkdownSourceProof =
  | { readonly kind: 'proven'; readonly segments: readonly AltScreenSearchSegment[] }
  | { readonly kind: 'not-painted' | 'unproven' }

/** One-shot eligibility for the post-paint occlusion correction: the frame
 * that just painted is the one whose REAL boxes decide the target's
 * readability. Every field identifies the current search epoch; any mismatch
 * retires the eligibility without scrolling. */
export type SearchOcclusionCorrection = {
  readonly screen: TuiAltScreen
  readonly overlay: OverlayHandle
  readonly scope: TranscriptSearchScope
  readonly query: string
  readonly presentationRevision: number
  readonly viewIndex: number
  readonly columns: number
  readonly termRows: number
}

/** One transcript block rendered once for the current Focus projection. The
 * shared result keeps the painted component tree and the fullscreen hit map
 * on the same measured rows without a second live render. */
export type RenderedTranscriptBlock = {
  block: TranscriptRenderBlock
  component: Component
  /** The MessageComponentEntry.contentVersion rendered for this block. */
  componentVersion?: number
  /** The component mounted into `messagesView`: the raw component, or the
   * search-decorated wrapper while this block owns the current search target.
   * Geometry/hit maps always use `component` (the raw render). */
  mountedComponent?: Component
  rendered: readonly string[]
  /** The current search selection for this block (block-relative rows). */
  searchSelection?: RenderedSearchSelection
  /** The selector matching {@link searchSelection} for the CURRENT render
   * epoch: remeasure uses it to re-sync the mounted highlight wrapper. */
  searchSelector?: SearchHighlightPaintSelector
  /** Rendered-view matcher/results owned by this mounted block only. */
  renderedViewIndex?: AltScreenSearchIndex
  renderedViewMatches?: readonly AltScreenSearchMatch[]
  /** Physical non-owning gutter mount; absent for zero-height blocks. */
  mount?: TranscriptGutterComponent
  truncatedMarker: boolean
  attachments: ReadonlyArray<TranscriptImageHit>
  /** PR2.5: every mounted published-visual figure's painted geometry. */
  visuals: ReadonlyArray<TranscriptVisualHit>
  /** The outer-to-inner semantic container ancestry of this rendered block. */
  containerPath?: TranscriptContainerPath
  subCallHits?: ReadonlyArray<{ top: number; height: number; subCallId: string }>
  workflowHits?: ReadonlyArray<{ top: number; height: number; hit: WorkflowHit }>
  userDisclosureHits?: ReadonlyArray<UserDisclosureHit>
  /** Delivered files PR1: the card's really-painted action cells. */
  deliverables: ReadonlyArray<TranscriptDeliverableHit>
  /** Action Cards: the card tail's really-painted action cells. */
  actionCards: ReadonlyArray<TranscriptActionCardHit>
}

/** Presentation-only high-water for one running Focus turn. The activity
 * object and render identity delimit the lifecycle; no durable/session state
 * is involved. */
export type FocusLiveHeightState = {
  activity: TurnActivity
  expanded: boolean
  width: number
  height: number
}
