/**
 * SurfaceRuntime (A4): the ONE application owner of the mounted TUI surface.
 *
 * TS3 split the independent surface lifetimes into explicit application-level
 * owners NEXT TO this aggregate (each constructed exactly once by
 * `createSurfaceRuntime()`, each owning its own state and disposal hook):
 *
 * ```text
 * notification-runtime.ts     completion notification + terminal focus (§31)
 * extension-runtime.ts        extension host/hook/keybinding/attachment seams (§32)
 * plugin-manager-runtime.ts   the ONE PluginManagerController + both entries (§33)
 * task-runtime.ts             Task Center + Job viewer state machine (§34)
 * interaction-runtime.ts      approval/question attachment + attention (§35)
 * event-routing.ts            application-level presentation event routing (§36)
 * ```
 *
 * The aggregate keeps the cross-sub-owner wiring and the ordered teardown, and it
 * stays the mounted-app owner.
 *
 * Ownership kept here (plan §7/§11/§12/§37):
 *
 * - the mounted `TuiApp` is CREATED here (`createProcessTui`) and disposed here;
 * - the opening-session journal instance and the status projection store are
 *   surface-owned concrete state;
 * - the surface-local TuiApp OPTION wiring lives here (image loader, history
 *   search binding, clipboard/link capabilities, extension registries and
 *   input routes, resize/workflow hooks);
 * - the status COMMIT coordination (`commitStatus`: `status.update` then the
 *   legacy `setStatus`) and the pending-input presentation (the semantic read +
 *   submission-echo join, the own-input viewport policy and the atomic
 *   publication) live here (A4-4, plan §13). The runner keeps the semantic
 *   status derivation and injects only the pending subject/snapshot, the
 *   submission echoes and the text projection;
 * - the active presentation TARGET selection (main vs viewed child), the
 *   repaint SCHEDULING (the coalescing flush timer and the projection glue) and
 *   the transcript-navigation / Ctrl+R search presentation callback wiring live
 *   here (A4-8, plan §17). The runner keeps the transcript/search/viewport
 *   ALGORITHMS (`domain/transcript/**`, `search-overlay.ts`)
 *   and the state INSTANCES, injected through the routing source; moving that
 *   view ownership to `tui/**` is TS6;
 * - the Task Center / Job viewer state machine is delegated to `task-runtime.ts`
 *   (§34) and the presentation event ROUTING to `event-routing.ts` (§36): the
 *   aggregate forwards the attach/acquire calls and the routing entries, and
 *   wires each sub-owner's cross-owner callbacks. The runner still keeps the
 *   Cordis registrations as thin delegations, the Direct assistant-stream
 *   INSTALL, the Direct/domain bookkeeping and the presentation-target
 *   instances, injected through the narrow `SurfaceEventRoutingSource` bundle;
 * - the runner still owns the application input contract: it hands the
 *   `TuiAppEvents` table in at `start()`, because that table is the
 *   session/submission/command owners' contract with the surface (A5 moves the
 *   composition into `app/bootstrap.ts`).
 *
 * The mount is TWO-PHASE by lifecycle necessity: the status store, the opening
 * journal and the notification presentation exist long before the surface
 * mounts (startup derives status, the first transition opens a journal and the
 * resume commit resets the completion owner), while the mount needs
 * capabilities that only resolve later in startup. `createSurfaceRuntime`
 * therefore owns the early state, the `attach*`/`bind*` methods acquire the
 * surface resources at their ORIGINAL startup positions (startup order is
 * behavior), and `start()` performs the mount once the capabilities exist.
 *
 * Resource lifetime (plan §12.2/§38/§40) — one acquire point and one release
 * owner per resource; the runner only ORCHESTRATES the release order, and the
 * aggregate coordinates the cross-sub-owner disposal:
 *
 * | Resource | Acquired by | Released by |
 * |---|---|---|
 * | status store, journal, notification presentation | `createSurfaceRuntime` | process end (no release step) |
 * | extension host + theme-unload hook | `attachExtensionHost()` | `extension.dispose()` |
 * | Plugin Manager controller + subscription | `attachPluginManager()` | `disposePluginManager()` (early position) |
 * | plugin keybinding sync | `bindPluginKeybinds()` | `extension.dispose()` |
 * | question controller + attention subscription | `attachInteraction()` | `interaction.dispose()` |
 * | mounted `TuiApp` | `start()` | `dispose()` |
 * | jobs-event subscription | `attachTasks()` | `task.disposeJobEvents()` |
 * | Job observer + viewer | `openJobView()`/`openJobStatusViewer()` | `task.disposeJobObservation()` |
 * | task browser handle/token/rows/scope | `openTasksBrowser()` | `task.disposeTaskBrowser()` |
 *
 * `disposePluginManager()` and `dispose()` are idempotent, and every release
 * hook is safe before its acquire ran (the slots are optional). Teardown order
 * is behavior too: `dispose()` runs `interaction.dispose()` → the mounted app →
 * `extension.dispose()` (question attachment and answer lookup, app, plugin
 * keybinding sync, theme-unload hook, extension surface detach — the runner's
 * original order) while `disposePluginManager()` releases the Plugin Manager
 * subscription at its original EARLY position, and the Task Center hooks run in
 * the original `jobsEvents -> jobObservation -> taskBrowser` order (each one
 * releasing only its own slot). The remaining interleaved runner-owned steps stay
 * with their owners and the runner orchestrates them around these hooks. There is
 * deliberately NO partial-acquire rollback beyond that: `start()` is the last
 * acquire and a throwing mount leaves the process on the runner's fatal path,
 * which runs the same ordered cleanup.
 *
 * Host coupling: this module reads NO Host business service and imports NO
 * Direct wiring (plan §4.3). Everything it needs arrives as a narrow injected
 * capability or a semantic port.
 *
 * @module app/surface/runtime
 */

import {
  createProcessTui,
  type ComposerSubmitRequest,
  type DisplaySubjectPresentation,
  type HistoryOpenScope,
  type StatusData,
  type TranscriptSearchCloseReason,
  type TranscriptSearchCoverage,
  type TranscriptSearchScope,
  type TranscriptSearchPresentation,
  type TranscriptSearchPresentationTarget,
  type TuiApp,
  type TuiAppEvents,
  type TuiAppOptions,
  type WorkflowAction,
  type NoAnswerNavigationControl,
  type EditorWorkspaceEntryControl,
} from '../../tui-app.ts'
import type { ProgramStatus } from '../../domain/terminal-progress/program-status.ts'
import { runSyncDisposalSteps } from '../../runtime/process/disposal.ts'
import type { CompactionPhase } from './compaction-presentation.ts'
import type { SubmissionComposerPort } from '../submission/composer-port.ts'
import type { RemoteCompanionPanelCapability } from '../application-runtime.ts'
import {
  PASTE_PENDING_NOTICE,
  type PastedImageIntakePort,
  type PastedPathReceipt,
} from './pasted-image-intake.ts'
import type { ModelPresentation } from '../command/model-presentation.ts'
import type { WebAccessPresentation } from '../command/web-access-presentation.ts'
import type { AcpAccessPresentation } from '../command/acp-access-presentation.ts'
import type { PresetPresentation } from '../command/preset-presentation.ts'
import type { SessionBrowserPresentation } from '../command/session-browser-presentation.ts'
import { pituiSurfaceInteractionPresenter, type SurfaceInteractionPresenter } from './interaction-presenter.ts'
import type { TaskBrowserDatasetScope } from './task-browser-runtime.ts'
import type { QuestionAttentionRow } from './question-controller.ts'
import type { InteractionPort } from '../../runtime/interaction-port.ts'
import type { AssistantLiveInput } from '../../runtime/assistant-stream-port.ts'
import { ImageLoader } from '../../client/media/image/loader.ts'
import { selectDraftImageOccurrences } from '../../client/media/image/placeholder.ts'
import type { DraftImage } from '../../client/media/image/types.ts'
import { SvgRasterLoader } from '../../client/media/svg/raster-loader.ts'
import { isolatedSvgRasterSupported, rasterizeSvg } from '../../client/media/svg/rasterize.ts'
import type { ImageAttachmentRefLike } from '../../domain/media/types.ts'
import { StatusStore } from '../../domain/status/store.ts'
import type { ActivityStatus, StatusPatch, StatusSnapshot, StatusSnapshotReader } from '../../domain/status/types.ts'
import { initialStatusSnapshot } from '../../domain/status/snapshot.ts'
import { deriveActivityStatus, type ActivityFacts } from '../../domain/status/derive-activity.ts'
import { plainSectionEqual } from '../../domain/status/equal.ts'
import { assistantPresentationRevision, assistantStepOf, type TranscriptFolder } from '../../domain/transcript/folder.ts'
import { transcriptTurnOf } from '../../domain/transcript/semantics.ts'
import { transcriptSearchMatchKey } from '../../domain/transcript/search.ts'
import type { TranscriptMessage, TurnActivity } from '../../domain/transcript/types.ts'
import { eligibleFinalAssistant } from '../../domain/transcript/final-assistant.ts'
import { deliveredTurnsOf, type DeliveredFilesCapability, type DeliveredFilesSnapshot } from '../../domain/deliverables/catalog.ts'
import type { ActionCardsPort } from '../../runtime/action-cards-port.ts'
import type { QueueManagerController, QueueManagerPresentation } from '../queue/manager.ts'
import type { WorktreeController } from '../worktree/controller.ts'
import type { TimelineController } from '../timeline/controller.ts'
import type { DeliveredFilePreviewCapability } from '../../runtime/deliverables-port.ts'
import { collectPublishedVisuals, type PublishedVisual } from '../../domain/visual/publication.ts'
import {
  clearAssistantVisualPresentation,
  setAssistantVisualPresentation,
  type VisualEventSnapshot,
  type VisualPresentationKey,
} from '../../domain/visual/presentation.ts'
import type { TranscriptSearchMatch } from '../../domain/transcript/search.ts'
import type { TranscriptWindowController } from '../../domain/transcript/window.ts'
import { streamingToolPreviewSnapshot, type StreamingToolPreview } from './streaming-tool-preparing.ts'
import { buildPendingPresentation } from './pending-presentation.ts'
import {
  projectFullFindNavigationTargets,
  recoverFullNavigationTargetIndex,
  refreshedSearchState,
  steppedFullNavigationTarget,
  type FullFindNavigationQualification,
  type FullFindNavigationTarget,
} from './search-overlay.ts'
import { createSearchProfiler, searchProfilingEnabled, type SearchProfile } from './search-profile.ts'
import { createOpeningJournal, type OpeningJournal } from './opening-journal.ts'
import { parseTerminalProgressMode, type TerminalProgressOutcome } from '../../domain/terminal-progress/settings.ts'
import { createTerminalProgressInterval, type IntervalProgress } from '../../domain/terminal-progress/interval.ts'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import type { SessionReader } from '../../runtime/session-reader-port.ts'
// TS3 §31-§36: the surface's independent application-level owners. Each is
// constructed exactly once here; none of them imports this aggregate's value
// implementation (only its cross-owner facade types).
import { createNotificationRuntime, type AgentLifecycleStatus, type TerminalNotificationPresentation } from './notification-runtime.ts'
import type { NotificationMethod, NotificationMode } from '../../domain/notification/settings.ts'
import {
  createExtensionRuntime,
  type OptionCapability,
  type SurfaceExtensionService,
  type SurfaceSeamDeps,
} from './extension-runtime.ts'
import { createPluginManagerRuntime, type PluginManagerAttachDeps, type PluginManagerPanelFactory, type SurfacePluginManager } from './plugin-manager-runtime.ts'
import { createInteractionRuntime, type SurfaceInteractionDeps } from './interaction-runtime.ts'
import {
  createTaskRuntime,
  type TaskSurfaceDeps,
  type TaskSurfaceRead,
  type TaskSurfaceSource,
} from './task-runtime.ts'
import type { CompanionOpenRouter } from '../companion/open-router.ts'
import {
  createAgentContextIdentity,
  type AgentContextIdentity,
  type AgentContextIdentitySubject,
} from './agent-context-identity.ts'
import {
  createEventRouting,
  type MainProgressAuthority,
  type RoutedSessionEvent,
  type SurfaceEventRoutingSource,
} from './event-routing.ts'
import type { DisplayStatusFacts, SurfaceDisplaySeam, DisplayActivityFacts, DisplayWelcomeEligibility, TranscriptInheritedHistoryFacts } from './display-seam.ts'
import { pituiDisplaySeam } from './display-seam-pitui.ts'
import type { SurfaceExitChoiceSeam } from './exit-choice.ts'
import type { ExitSessionActivity } from '../../domain/command/policy.ts'
import { pituiExitChoiceSeam } from './exit-choice-pitui.ts'
import { pituiTaskCenterPresentation } from './task-presentation-pitui.ts'
import type { TaskCenterPresentationPort } from './task-presentation-port.ts'
import { pituiSessionHubPresentation } from './session-hub-presentation-pitui.ts'
import {
  createSessionHubCoordinator,
  type SessionHubCoordinator,
  type SessionHubCoordinatorDeps,
  type SessionHubSideSurface,
} from './session-hub-coordinator.ts'
import type { SidechatPort } from '../../runtime/sidechat-port.ts'
import type { JobObservationPort } from '../../runtime/job-observation-port.ts'
import type { TerminalPort } from '../../runtime/terminal-port.ts'
import type { WorkspaceArchiveObservation } from '../session/workspace-archive-observation.ts'
import type { SessionArchiveActionOwner } from '../command/session-archive-action.ts'
import type { SessionOwnershipCore } from '../session/ownership-core.ts'
import type { CommandResult } from '@deepseek-ai/dsh-commands'

/** PiTui Session Hub wiring supplied by the composition root. */
export interface SurfaceSessionHubDeps {
  readonly sidechat: SidechatPort
  readonly sideSurface: () => SessionHubSideSurface | undefined
  readonly sessionArchiveAction: SessionArchiveActionOwner
  readonly workspaceArchive: WorkspaceArchiveObservation
  readonly jobObservation: JobObservationPort
  readonly ownership: SessionOwnershipCore
  readonly diag: Diag
  readonly terminal?: TerminalPort
  readonly canSplitRight?: () => boolean
  readonly attachTerminal?: SessionHubCoordinatorDeps['attachTerminal']
}

// The moved public/internal surface types stay importable from this exact path
// (the aggregate remains the stable entry for its consumers).
export { jobStopNotice } from './task-runtime.ts'
export type { AgentLifecycleStatus } from './notification-runtime.ts'
export type { OptionCapability, SurfaceExtensionService, SurfaceSeamDeps } from './extension-runtime.ts'
export type { PluginManagerAttachDeps, SurfacePluginManager } from './plugin-manager-runtime.ts'
export type { SurfaceInteractionDeps } from './interaction-runtime.ts'
export type { TaskBrowserViewState, TaskSurfaceDeps, TaskSurfaceJobs, TaskSurfaceRead, TaskSurfaceSource } from './task-runtime.ts'
export type {
  RoutedSessionEvent,
  SurfaceEventRoutingSource,
  SurfaceEventSink,
  SurfaceMainEventObservation,
  SurfaceMainPresentation,
  SurfaceViewedChildPresentation,
} from './event-routing.ts'

/** Coalesced repaint interval for streaming events, in ms (A4-8, plan §17). */
const REPAINT_FLUSH_MS = 50

/**
 * TSP I-C: ONE slash candidate row, published by the command layer. It is
 * declared STRUCTURAL on purpose — the same three display facts
 * `setCommandCompletions` already builds from a `SurfaceCommandSummary` —
 * because the application mount contract must not name a renderer-package
 * type, and a row is a display fact only: never a claim, never an execution
 * right, never a provenance tag the renderer has to re-derive.
 */
export interface TspCommandCompletionCandidate {
  readonly name: string
  readonly description: string
  readonly argumentHint?: string
}

/** The plugin autocomplete chain's query/result shape, declared structurally
 *  for the same reason: the identical fields, no renderer-package type name. */
export type TspCommandCompletionExtensionSuggest = (query: {
  lines: readonly string[]
  cursorLine: number
  cursorCol: number
  signal: AbortSignal
  force?: boolean
}) => Promise<{ items: { value: string; label: string; description?: string }[]; prefix: string } | null>

/**
 * TSP I-C: what the ONE catalog commit publishes to a renderer that has no
 * PiTui editor. The member set is EXACTLY the batch of inputs
 * `TuiApp.setCommandCompletions` receives, so a mounted renderer composes the
 * SAME installed provider over the SAME effective catalog — no second
 * catalog, no second resolver, no second claims map. `commands` is already
 * this renderer's displayable set, screened by REAL source provenance at the
 * single commit point (`src/commands.ts`): a row it does not carry was never
 * admitted for this renderer.
 *
 * The mount owns the provider lifecycle: every new installation REPLACES the
 * previous source (a withdrawn command leaves the menu), and disposal removes
 * the source before the renderer is released. The surface stores none of it.
 */
export interface TspCommandCompletionInstallation {
  readonly commands: readonly TspCommandCompletionCandidate[]
  readonly cwd: string
  /** The Host-file port that owns `@`-mention discovery (migration M1.10).
   *  I-C never opens a file seat, so it stays an unread input here. */
  readonly fileReferences: import('../../runtime/host-file-port.ts').HostFilePort | null
  readonly extensionSuggest?: TspCommandCompletionExtensionSuggest
  /** Resolved at SUGGESTION time, so a session switch never needs a reinstall. */
  readonly scope: () => import('../../runtime/host-file-port.ts').HostFileScope
  /** The Client-local base, kept independent from the Host session cwd. */
  readonly localCwd: () => string
  readonly skillReferences: readonly import('../../domain/catalog/skill.ts').HumanSkillSummary[]
  readonly hostShellCompletion: import('../../runtime/host-shell-completion-port.ts').HostShellCompletionPort | undefined
  /**
   * The command source FAILED (a contribution/host name collision withdrew every
   * displayed candidate while the Host claims stayed live). A renderer's
   * completion seat must then offer NOTHING — including from a plugin fallback —
   * until a later, successful commit replaces it. Absent means a normal commit.
   */
  readonly sourceFailed?: boolean
}

/**
 * TSP I-D: the structural projection of ONE inline-attachment intake STAKE —
 * the immutable description of a file the user just accepted at an inline
 * attachment seat, plus the editor-side fences the command plane consumes
 * through it. The AUTHORITY for this contract stays
 * `InlineAttachmentStake` in `src/tui/interaction/autocomplete/inline-attachment.ts`;
 * this mirror exists for the same reason `TspCommandCompletionInstallation`
 * above does — the application layer never imports the concrete TUI layer
 * (`scripts/application-architecture-gate.mjs`, `app-imports-tui`), so the
 * forwarding seam is declared by its owning layer and consumed structurally.
 */
export interface TspInlineAttachmentStake {
  /** The declared attachment command (`image` / `attach`). */
  readonly command: string
  /** The chosen path exactly as the user selected it (quotes removed). */
  readonly path: string
  /** The raw draft the acceptance installed. */
  readonly rawDraft: string
  /** The raw fragment the canonical placeholder replaces (inline half-open). */
  readonly span: { readonly line: number; readonly start: number; readonly end: number }
  /** Whether the seat this stake was taken for is still the live one. */
  current(): boolean
  /** The live raw draft, or undefined when the seat moved away. */
  draft(): string | undefined
  /** Commit the canonical placeholder as ONE atomic editor edit. */
  commit(placeholder: string): boolean
  /** One transient notice (the intake's success/refusal feedback). */
  notify(message: string, kind?: 'info' | 'error'): void
}

/**
 * TSP I-D: the command plane's inline-attachment entry the mounted TSP renderer
 * installs — the SAME `runAttachmentIntake` authority the leading `/image`
 * `/attach` commands use. It is a FUNCTION, not a service: the surface stores
 * only the mount's installer reference, never a stager instance, a stake or any
 * attachment state.
 */
export type TspInlineAttachmentStager = (stake: TspInlineAttachmentStake) => void

/**
 * PR3-B §3.3 (the B1 slice): the renderer-facing input binding — a NARROW
 * structural projection of the existing `TuiAppEvents` (the lifecycle/user
 * activity members), constructed at the `SurfaceRuntime.start` composition
 * site from the exact already-built callbacks. B2 widens this with the
 * submission members (`submit`/`steer`/`cancel`); B1 binds editor-local +
 * lifecycle only, so no pre-bind key can act as an application gesture.
 */
export interface SurfaceInputBinding {
  /** The keyboard exit intent (the SAME orchestration as `/exit`). */
  exit(): void
  /**
   * The interrupt/cancel intent (the SAME orchestration as PiTui's
   * Ctrl+C/Esc: abort a running local shell and interrupt the live Agent —
   * never an unconditional exit; PR3-B §3.4 fixed keymap row 3).
   */
  cancel(): void
  /**
   * M6 UX PR1: the LIVE authoritative activity fact for the raw exit keys
   * (Ctrl+C while working cancels once; an unknown state refuses to arm the
   * double-press exit). Optional: a mount without it keeps the historical
   * immediate/double-press behavior.
   */
  sessionActivity?(): ExitSessionActivity
  /**
   * The submission entry (PR3-B B2): the EXISTING application submit path
   * (`ApplicationEvents.events.onSubmit`), so a TSP Enter rides the ONE
   * `SubmissionController` — never a renderer-owned writer. The renderer
   * clears the composer BEFORE this call (§3.4 ordering).
   */
  submit(text: string, request: ComposerSubmitRequest): void
  /** PR2: the synchronous submit admission (see `TuiAppEventsBase`). */
  beginComposerSubmission?(text: string, request: ComposerSubmitRequest | 'steer'): 'held' | 'legacy' | 'refused'
  /** The draft-steer entry (B2): `ApplicationEvents.events.onSteer`. */
  steer(text: string): void
  /**
   * PR4: the paste-media intent — `ApplicationEvents.events.onClipboardPaste`,
   * the ONE application entry that owns the OS clipboard FIFO, the image
   * limits and the draft write. A TSP Ctrl+V forwards here exactly once; the
   * renderer never probes the clipboard itself.
   */
  pasteMedia(): void
  /**
   * ONE real bracketed paste (`Key{name:'paste'}`) was inserted into the main
   * composer as text. A DIFFERENT source from {@link pasteMedia}: the
   * terminal sent the text, the OS clipboard was never read. The application
   * intake owner applies the image-file-path grammar, reads/stages the file
   * and replaces the exact tracked span; a non-candidate paste is inert.
   */
  pastedPath(receipt: PastedPathReceipt): void
  /**
   * The pasted-image delivery admission, consulted BEFORE the composer draft
   * is cleared. false = a pasted path in `text` is still being attached (the
   * retry notice was shown); the draft/caret/Undo stay untouched.
   */
  admitPastedPathDelivery(text: string): boolean
  /**
   * TSP I-A: the HISTORY-eligibility predicate for one admitted draft — the
   * SAME `ApplicationEvents.shouldRememberInput` policy PiTui's
   * `TuiApp.rememberInput` consults (staged attachments, a pasted path whose
   * read is still in flight). It answers ONLY whether this input may enter the
   * plain-text recall; it is NOT the business submit admission (the submission
   * controller owns that, and still receives the submission either way).
   */
  shouldRememberInput(text: string): boolean
  /** Real user input on the editor seat (editable/submit keys). */
  noteUserInput(): void
  /**
   * PR3-B B3 (§3.8): the FRESH authoritative continued-Question rows. A
   * PRESENTATION projection of the ONE `QuestionSurfaceController` — the
   * renderer filters `presentation === 'parked'` itself and never keeps a
   * second registry. An absent controller reads `[]`.
   */
  listContinuedQuestions(): readonly QuestionAttentionRow[]
  /**
   * PR3-B B3 (§3.8): reopen one continued Question through the ORIGINAL
   * controller (its own authoritative recheck decides). `false` means the
   * entry is no longer answerable; the renderer mounts nothing by itself and
   * never writes to a Host/port answer path.
   */
  reopenContinuedQuestion(sessionId: string, callId: string): boolean
  /**
   * PR-C (TSP-7): open the SAME registered `/model` picker the typed command
   * runs, from the composer's high-frequency Model/Effort controls. The
   * composition root late-binds this to the command surface's registered
   * entry BEFORE the renderer input is bound, so a click before the binding
   * (or on a mount whose registration failed) reaches a refused entry — never
   * a fabricated picker request. PiTui supplies no consumer.
   */
  openModelPicker(entry: 'models' | 'effort'): void
  /**
   * TSP-7 PR-G: open the composer's combined Model/Effort control's QUICK
   * selector. The same late-bound route as `openModelPicker` over the SAME
   * registered `/model` command; the command (not the renderer) decides
   * whether the current subject gets the quick panel or the full one.
   */
  openModelQuick(): void
  /** Whether the native `/model` picker UI entry is actually installed
   *  (registered, not Host-owned) — the real business-entry fact. */
  modelPickerAvailable(): boolean
  /**
   * TSP-7 PR-E: the live standard-permission catalog for the Quiet Composer
   * menu. A read-only projection of the SAME StatusRuntime authority the
   * Shift+Tab cycle uses; the renderer builds labels/selection from it.
   */
  permissionOptions(): readonly string[]
  /**
   * TSP-7 PR-E: apply one explicitly chosen standard preset through the ONE
   * StatusRuntime selection writer. The renderer never writes a permission
   * itself and never keeps optimistic state.
   */
  selectPermission(id: string): void
  /**
   * TSP-7 Welcome D: open the SAME registered `/sessions` Session Browser the
   * typed command runs, from the Welcome's single Resume action. The
   * composition root late-binds this to the command surface's registered entry
   * BEFORE the renderer input is bound, so a click before the binding (or on a
   * mount whose registration degraded) reaches a refused entry — never a
   * renderer-side listing, session id or switch of its own. PiTui supplies no
   * consumer.
   */
  openSessionBrowser(request?: { readonly addDirectory?: boolean }): void
  /** Whether that `/sessions` UI entry is actually installed (registered, not
   *  Host-owned) — the business-entry fact the Welcome button paints. */
  sessionBrowserAvailable(): boolean
  /**
   * Mouse PR4: open the SAME registered `/tasks` (`/subagents`) browser the
   * typed command runs, from the TSP native Tasks status segment. The
   * composition root late-binds this to the command surface's registered
   * entry BEFORE the renderer input is bound, so an action before the binding
   * (or on a mount whose registration degraded) reaches a refused entry —
   * never a renderer-side Task read, Session admission or browser of its own.
   * PiTui supplies no consumer.
   */
  openTasksBrowserUi(): void
  /** Whether that `/tasks` UI entry is really usable (registration fact AND
   *  the live mounted Task Center capability) — the fact the TSP status
   *  segment paints its action from. */
  tasksBrowserUiAvailable(): boolean
  /**
   * Open the existing read-only Work Hub scoped to one Workflow Phase or Run.
   * The ONE TaskRuntime resolves the action from its current authoritative row.
   */
  openWorkflowScopedAgents?(action: Extract<WorkflowAction, { kind: 'open-phase-agents' | 'open-run-agents' }>): void
  /** Whether that scoped entry and its Work Hub are live on this mount. */
  workflowScopedAgentsAvailable?(): boolean
}

/**
 * PR-C: the ONE Client-local image binding a mounted renderer receives.
 *
 * It is a PRESENTATION assembly contract, never a Host capability: the two
 * facts a renderer needs to present a durable image attachment are the loader
 * (the single read authority and the single cache) and the scope sampler (the
 * immutable display-subject identity the read is authorized under). The PiTui
 * branch consumes the SAME loader instance, so a mount has exactly ONE loader
 * and no application-wide image state.
 */
export interface SurfaceImageBinding {
  /** The ONE image loader of this mount. */
  readonly imageLoader: ImageLoader
  /**
   * The presentation-scope sampler. A renderer samples it ONCE per display
   * subject and keeps the returned identity object immutably: an async settle
   * must never re-resolve the subject, or a retired presentation could read
   * under a successor's authorization.
   */
  readonly imageScope: () => unknown
  /**
   * PR4: the READ-ONLY live draft projection the dock presents. It is a
   * DIFFERENT capability from the durable `imageLoader`/`imageScope` pair — a
   * staged draft is Client-local editor state, not a durable attachment — and
   * it exposes no mutation (`add`/`remove`/`clear`/`submit`/path read): the
   * draft lifecycle stays with the ONE `DraftImageStore` the application owner
   * writes. Each call re-reads the LIVE composer text, so the projection can
   * never serve a stale occurrence list.
   */
  readonly draftImages: SurfaceDraftImageProjection
}

/**
 * T3-B1: the ONE read-only semantic-search binding a mounted TSP renderer
 * receives.
 *
 * It is a PRESENTATION-side projection of the application's already-selected
 * transcript source: the surface picks the active main/viewed-child
 * `TranscriptFolder` (the SAME fold the repaint uses), hands the renderer an
 * OPAQUE source token (never the mutable fold), and answers three questions
 * through that ONE token:
 *
 * - `snapshot(query)` — run the Folder's OWN `search()` for the current
 *   source and return the current matches plus the officially committed
 *   coverage label;
 * - `resolve(source, match)` — the current representative message of one
 *   match, read from the SAME live Folder;
 * - `current(source)` — whether that token still names the selected, committed
 *   subject.
 *
 * The binding owns NO corpus, NO index, NO cache and NO Host read: the Folder
 * stays the single search authority (`TranscriptFolder.search()`), and the
 * renderer keeps only transient navigation state. A `snapshot` taken against a
 * released, hydrating or replaced surface answers `undefined` — never a stale
 * result.
 */
export interface TspTranscriptSemanticSearchBinding {
  /** Run the Folder's own search for the CURRENT source. `refinement` is the
   *  previous round's identity; the Folder validates it internally and falls
   *  back to a full scan when it no longer applies. */
  snapshot(query: string, refinement?: {
    readonly previousQuery: string
    readonly previousMatches: readonly TranscriptSearchMatch[]
    readonly revision: number
    readonly source: object
  }): TspTranscriptSemanticSearchSnapshot | undefined
  /** The current representative message of one match, from the SAME live
   *  Folder, or `undefined` when the source moved on. */
  resolve(source: object, match: TranscriptSearchMatch): TranscriptMessage | undefined
  /** Whether this token still names the selected, committed subject. */
  current(source: object): boolean
  /**
   * The Folder's own `searchRevision()` for this token's CURRENT subject, or
   * `undefined` when the source moved on. A CHEAP read (one counter): the seat's
   * refresh probes it so an unchanged revision never re-scans history.
   */
  revision(source: object): number | undefined
}

/** One immutable semantic-search snapshot: matches plus the coverage fact. */
export interface TspTranscriptSemanticSearchSnapshot {
  /** The opaque source token this snapshot belongs to. */
  readonly source: object
  readonly subjectKind: 'main' | 'viewed-child'
  readonly subjectId: string | undefined
  /** The Folder's own projection revision the matches were computed on. */
  readonly revision: number
  readonly matches: readonly TranscriptSearchMatch[]
  /**
   * The officially committed coverage of this subject. Direct boots complete;
   * Remote starts at loaded history and only an acknowledged official
   * hydrate/refold may widen it. It is NEVER inferred from a match count.
   */
  readonly coverage: TranscriptSearchCoverage
}

/** One ordered staged-image occurrence of the LIVE composer draft. */
export interface SurfaceDraftImageOccurrence {
  /** The staged draft entry (its own bytes, media type and identity). */
  readonly image: DraftImage
  /** The occurrence's 0-based rank among ALL canonical occurrences. */
  readonly ordinal: number
  /** The exact `[image #N (W×H)]` token text this occurrence matched. */
  readonly placeholder: string
}

/**
 * PR4: the narrow read-only draft projection a mounted renderer receives.
 *
 * It answers exactly one question — "which staged images does the CURRENT
 * composer draft reference, in text order?" — through the ONE canonical
 * parser (`selectDraftImageOccurrences`), so the dock's preview and the
 * submission expansion can never disagree about WHICH images a draft holds.
 * It reads live state on every call and owns no cache, no list and no
 * subscription.
 */
export interface SurfaceDraftImageProjection {
  occurrences(): readonly SurfaceDraftImageOccurrence[]
}

/**
 * PR4: the ONE construction of the read-only draft projection the dock
 * consumes. It reads the LIVE composer text and the ONE preview source on
 * every call, through the canonical `selectDraftImageOccurrences` parser — so
 * the dock's previews and the submission expansion can never disagree about
 * which staged images a draft references, and no caller has to re-implement
 * that scan.
 *
 * An absent composer (before the mount returns) or an absent preview source
 * answers `[]`: the truthful "no live composer yet" state, never a fabricated
 * occurrence.
 */
export function createSurfaceDraftImageProjection(
  composer: () => SubmissionComposerPort | undefined,
  preview: import('../../client/media/image/types.ts').DraftImagePreviewSource | undefined,
): SurfaceDraftImageProjection {
  return {
    occurrences: () => {
      const live = composer()
      if (live === undefined || preview === undefined) return []
      return selectDraftImageOccurrences(live.getDraft(), preview).map(occurrence => ({
        image: occurrence.image,
        ordinal: occurrence.ordinal,
        placeholder: occurrence.image.placeholder,
      }))
    },
  }
}

/**
 * TSP I-E: the ONE read-only History-search capability bundle a mounted renderer
 * receives at the mount. It forwards the SAME official Remote accepted-history
 * inputs the PiTui branch gets through {@link buildOptions}: the atomic
 * `captureHistoryScope()` bridge, the private Host read, the composition-owned
 * seat factory and its diagnostics channel. No renderer constructs a second
 * history authority or re-derives Session identity/currentness.
 *
 * Like {@link TspInlineAttachmentStake}, this mirror is declared by its OWNING
 * layer and consumed structurally, because the application layer never imports
 * the concrete TUI layer (`scripts/application-architecture-gate.mjs`,
 * `app-imports-tui`).
 */
export interface TspHistorySearchBinding {
  /** The ONE atomic History currentness capture (exact owner + generation + Remote scope face). */
  readonly captureScope: () => HistoryOpenScope
  /** The private Host accepted-history read port. */
  readonly read?: unknown
  /** The composition-owned concrete Remote seat factory; opaque here. */
  readonly createRemoteSeat?: unknown
  /** The composition diagnostics channel for the Remote seat's detached reads. */
  readonly diag?: Diag
}

/**
 * PR3-A: one already-connected renderer mount the composition root hands to
 * {@link SurfaceRuntime.start} instead of the default PiTui process mount.
 * The mount owns its own terminal (the TSP SDK session); the surface never
 * constructs a `TuiApp` on this branch, and the returned disposer is invoked
 * ONCE inside the surface's own ordered disposal.
 */
export interface SurfaceRendererMount {
  /**
   * Mount the renderer at the original process-TUI mount position
   * (`createProcessTui` + the caller-owned `start()`);
   * a throw is the runner's fatal path (never a silent PiTui fallback).
   *
   * PR-C: the mount receives the ONE image binding of this surface BEFORE the
   * renderer's first projection, so the renderer can present a durable image
   * attachment through the SAME loader and scope authority the PiTui branch
   * uses. A renderer that ignores the binding has no image capability.
   *
   * TSP-7 PR-A: `statusReader` is the read-only projection of the ONE store
   * this surface created at `createSurfaceRuntime` — never the store itself, so
   * no renderer gains an update/subscribe capability of its own.
   */
  mount(
    binding: SurfaceImageBinding,
    statusReader: StatusSnapshotReader,
    /**
     * TSP I-E: the ONE read-only History-search capability bundle. REQUIRED: a
     * connected TSP renderer always carries the seat, and a scripted mount that
     * wants to express "no History plane" passes a binding whose SOURCE fails
     * closed — never an empty `search()` that pretends success.
     */
    historySearch: TspHistorySearchBinding,
    /**
     * T3-B1: the ONE read-only semantic-search binding. REQUIRED for the same
     * reason the History bundle is: a connected TSP renderer always carries the
     * seat, and a scripted mount that wants to express "no semantic search"
     * passes a binding whose every answer fails closed — never an empty
     * `snapshot()` that pretends a zero-match result.
     */
    semanticSearch: TspTranscriptSemanticSearchBinding,
    /** The application-level Queue manager controller, or `undefined` when this
     *  mount has none. EXPLICIT `| undefined` (not optional): the semantic
     *  binding above is required, and an optional parameter may not precede a
     *  required one. */
    queueManager: QueueManagerController | undefined,
  ): {
    /** The renderer-facing display seam implementation. */
    readonly display: SurfaceDisplaySeam
    /**
     * M6 UX PR1: the renderer's ONE Client-local Exit Choice seat. The exit
     * intent coordinator presents through this seam; every mount supplies it
     * (its own degradation is the reachability truth), and no business
     * decision lives here.
     */
    readonly exitChoice: SurfaceExitChoiceSeam
    /**
     * B3-A1: the renderer's Task Center presentation sink. The ONE Task
     * Runtime keeps every business fact; this port only carries the rows and
     * chrome it already decided. A renderer without a Task Center still
     * supplies the port (its capability flag is the reachability truth).
     */
    readonly taskPresentation: TaskCenterPresentationPort
    /**
     * PR3-B §3.1: the renderer's composer projection (B1: the TSP
     * renderer's ONE program-owned composer; the PiTui branch is the live
     * `TuiApp` itself).
     */
    readonly composer: SubmissionComposerPort
    readonly modelPresentation?: ModelPresentation | undefined
    /** The native `/preset` presenter, beside the Model one. */
    readonly presetPresentation?: PresetPresentation | undefined
    /** M5-W PR-C: the native `/web` presenter, beside the other two. */
    readonly webPresentation?: WebAccessPresentation | undefined
    /** PO-5E: the native `/acp` presenter, beside `/web`. */
    readonly acpPresentation?: AcpAccessPresentation | undefined
    /** Internal read-only Session Browser presenter; no production command opens it in B1-A. */
    readonly sessionBrowserPresentation?: SessionBrowserPresentation | undefined
    /** PR-Q: the native Queue manager sheet presentation. OPTIONAL: a pane
     *  without the negotiated kinds mounts nothing and `/queue` is refused by
     *  the TSP builtin capability gate. */
    readonly queuePresentation?: QueueManagerPresentation | undefined
    /**
     * PR3-B §3.2: the renderer's modal presenter. B1 keeps the INERT
     * implementation (no TSP form exists; every ask rejects — fail-closed,
     * consistent with `supportsModals === false`); B3 replaces it with the
     * real TSP interaction presenter.
     */
    readonly interaction: SurfaceInteractionPresenter
    /**
     * PR3-B §3.3 (the B1 review F4 contract): bind the application input
     * handlers ONCE. The renderer holds pre-bind keys in a bounded
     * renderer-local queue and consumes them exactly once here; a dispose
     * before the bind discards the queue unconsumed. B1 binds the
     * editor-local/lifecycle projection; B2 widens it with submissions.
     */
    readonly bindInput: (handlers: SurfaceInputBinding) => void
    /**
     * TSP I-C: publish ONE effective slash-command catalog commit onto the
     * mounted renderer. OPTIONAL: a renderer with no command-completion seat
     * (and the PiTui branch, which keeps its own `setCommandCompletions`
     * route) supplies nothing, and the command layer says so in a diagnostic.
     * Every call REPLACES the previous source; it is synchronous and carries
     * no command execution right.
     */
    readonly installCommandCompletions?: (installation: TspCommandCompletionInstallation) => void
    /**
     * TSP I-D: install the ONE inline-attachment stager onto the mounted
     * renderer. OPTIONAL for the same reason the installer above is: the PiTui
     * branch installs it on the mounted `TuiApp`, and a renderer without an
     * inline attachment plane supplies nothing. It is synchronous, carries no
     * read/store authority of its own, and the surface keeps NO copy — only the
     * mount's installer reference (cleared with the mount).
     */
    readonly installInlineAttachmentStager?: (stager: TspInlineAttachmentStager) => void
    /**
     * Stop the renderer and release its terminal ONCE (the TSP branch closes
     * the SDK surface then the session). May be async; the surface disposal
     * awaits it inside its ordered batch after the interaction owner dies.
     */
    readonly dispose: () => Promise<void>
  }
  /**
   * PR3-A ownership handshake: release a renderer that was CONNECTED but
   * NEVER mounted — the surface was already disposed, or the mount was
   * rejected (a handshake that outlived its HMR'd runner, a startup abort).
   * Without it the connected SDK session would keep owning raw-mode stdin
   * with no registered disposer. Idempotent, and a no-op once {@link mount}
   * transferred ownership to the surface's own disposal.
   */
  releaseUnmounted(): Promise<void>
}
/**
 * Phase 3B / B3-B: `SurfaceMountDeps.captureHistoryScope` reuses the ONE
 * `HistoryOpenScope` declaration owned by `src/tui-app.ts` (type-only import in
 * the same direction as `TuiAppOptions`). Keeping the declaration on the TUI
 * side is what stops the DOM-less bench program (`scripts/bench.mts` imports
 * `src/tui-app.ts`) from pulling this whole surface/extension graph in.
 */

/** The capabilities the mount needs; each is resolved by the runner/bootstrap. */
export interface SurfaceMountDeps {
  /** The application input contract (session/submission/command owners). */
  readonly events: TuiAppEvents
  /** Read-only physical terminal ownership observation (see TuiAppOptions). */
  readonly onTerminalOwnership?: (owned: boolean) => void
  /** Re-assert the terminal title after an exclusive terminal handoff. */
  readonly restoreTerminalTitle?: () => void
  /**
   * The ONE application intake owner of a terminal bracketed pasted image
   * file path. The PiTui branch injects it into `TuiApp` directly; the TSP
   * branch routes real paste receipts and the delivery admission through the
   * renderer input binding. Absent keeps pasted paths ordinary text.
   */
  readonly terminalPastedPath?: PastedImageIntakePort
  /**
   * PR3-A (experimental): an already-connected renderer mount that owns the
   * terminal instead of the default PiTui process mount. When present, no
   * `TuiApp` is constructed (`surface.app` throws); the surface commits
   * through the mount's display seam and disposes it in its ordered teardown.
   */
  readonly renderer?: SurfaceRendererMount
  /** The surface workspace root (path summaries display relative to it). */
  readonly workspaceRoot: OptionCapability<'workspaceRoot'>
  /** The structural icon palette, read once from the persisted settings. */
  readonly iconStyle: OptionCapability<'iconStyle'>
  /** The shared canonical display authority. */
  readonly displayState: OptionCapability<'displayState'>
  /** The private Host accepted-history read; absent means no Remote seat
   *  capability, so Ctrl+R is refused as an optional-seat no-op. */
  readonly historySearchRead?: unknown
  /** The composition diagnostics channel for the Remote seat's detached reads. */
  readonly historySearchDiag?: Diag
  /** The composition-owned concrete seat factory, forwarded opaquely. */
  readonly historySeatFactory?: unknown
  /**
   * Feature History PR2-A: the Split Client root's process-lifetime input
   * recall memory, forwarded verbatim to the PiTui mount. Absent on Direct,
   * whose renderer owns the scoped kernel instead.
   */
  readonly inputRecall?: OptionCapability<'inputRecall'>
  /** Durable-attachment read for the image loader (the runner owns Host access).
   *  The `context` is the OWNING presentation's scope, captured by the renderer
   *  ONCE when it constructs the thumbnail and kept immutably by that component —
   *  the loader merely forwards it — so the deferred read can never be re-routed to
   *  another Session by a viewer exit/switch (or a same-id reopen) in between. */
  readonly readImage: (
    ref: ImageAttachmentRefLike,
    context?: unknown,
  ) => Promise<{ ref: unknown; data: Uint8Array }>
  /** The presentation scope the image loader must key reads by. The renderer
   *  samples it ONCE when it constructs an `ImageThumbnail` (from the presentation
   *  being built) and the component keeps it immutably; the loader never resolves a
   *  subject itself. REQUIRED by this mount contract — a mount that cannot answer it
   *  could send a child ref to the parent Session. It may legitimately return
   *  `undefined` when no presentation owns the transcript yet. */
  readonly imageScope: () => unknown
  /** Tool-card presentation bridge (the runner resolves the live tool registry). */
  readonly present: OptionCapability<'present'>
  /** The ONE atomic History currentness capture (Phase 3B / B3-B): the
   *  application composition reads the runtime's single `SessionScopeAuthority`
   *  ONCE per Ctrl+R open and hands the TUI a `{ sessionId, isCurrent }` pair.
   *  The UI never sees an owner subject or re-derives an identity from separate
   *  reads; `isCurrent` answers the exact-owner/generation question the whole
   *  surface already uses. */
  readonly captureHistoryScope: () => HistoryOpenScope
  /** Material terminal-width change (the command surface coalesces its refresh). */
  readonly onTerminalResize: OptionCapability<'onTerminalResize'>
  /** Fullscreen drag-selection copy (the runner owns the clipboard policy). */
  readonly copySelection: OptionCapability<'copySelection'>
  /**
   * Delivered files (PR1): the narrow read capability the transcript tail and
   * the browser consume. The composition root binds it to THIS surface's own
   * display-subject decision ({@link SurfaceRuntime.deliveredFilesSnapshot}),
   * so the mounted renderer can never re-derive "the current session" itself.
   */
  readonly deliveredFiles: DeliveredFilesCapability
  /** Official Action Cards user actions and plugin catalog reads. */
  readonly actionCards?: ActionCardsPort
  /**
   * Delivered files PR2: the Host READ capability resolver, called once per
   * browser open. It returns a capability already BOUND to the snapshot's
   * display subject, or `undefined` when this assembly has no Host read.
   */
  readonly deliveredFilePreview?: (
    snapshot: DeliveredFilesSnapshot,
  ) => DeliveredFilePreviewCapability | undefined
  /** Report one UNCLASSIFIED preview failure to the runner diagnostics. */
  readonly reportDeliveredFileFailure?: (message: string, error: unknown) => void
  /** Headless-test seam (M3-4 PR3 image L6): the runner's live image draft
   * store, forwarded to TuiAppOptions.draftImageStoreForTest. Production
   * paths never read it. */
  readonly draftImageStoreForTest?: import('../../client/media/image/draft-store.ts').DraftImageStore
  /** Headless-test seam: the runner's live generic-file draft store,
   * forwarded to TuiAppOptions.draftFileStoreForTest. Production paths never
   * read it. */
  readonly draftFileStoreForTest?: import('../../client/media/attachment/file-draft.ts').DraftFileStore
  /** The READ-ONLY composer preview projection (image UX PR1): the live
   *  draft store's staged values. The TUI never stages or reorders through
   *  it; absent means no preview band. */
  readonly draftImagePreviewSource?: import('../../client/media/image/types.ts').DraftImagePreviewSource
  /** Register the LIVE composer draft reader (expanded text) so the store can
   *  tell an active attachment from an undo-retention-only entry. */
  readonly draftImagePreviewLiveDraft?: (read: () => string) => void
  /** Reserve the submitted text's images for the SCOPED synchronous submit
   *  bridge (acquired before the draft clear, released after the synchronous
   *  dispatch). */
  readonly draftImagePreviewReserve?: (text: string) => (() => void) | undefined
  /** The Client-local undo-lease capability: the Store owns the bytes and the
   *  bounded retention budget, the host Editor owns the real Undo history. */
  readonly draftImagePreviewUndo?: import('../../client/media/image/draft-store.ts').DraftImageUndoLeasePort
  /** OSC 8 link activation (the runner owns the platform opener). */
  readonly openExternalUrl: OptionCapability<'openExternalUrl'>
  /** Right-click clipboard read (the runner owns the platform policy). */
  readonly readClipboardText: OptionCapability<'readClipboardText'>
  /** The dim fallback colour for the transcript image theme (TS8-E): the
   * composition zone supplies it from `tui/theme/runtime.ts`, so no
   * application owner imports a `tui/**` path. */
  readonly imageFallbackColor: (text: string) => string
}

/** The composition's existing semantic Session read for the Agent Context
 * identity enrichment (official titles + projection-batch lookups). The
 * surface consumes this EXISTING port; no new Host/Direct coupling and no
 * second read authority is introduced. */
export interface AgentContextIdentitySource {
  readonly sessionReader: SessionReader
}

/** The creation options: the early surface state + the Client-local sinks. */
export interface SurfaceRuntimeOptions {
  /** The TUI package version rendered in the initial status snapshot. */
  readonly tuiVersion: string
  /** SB-3: the Client-root archive fact for the continued late answer. */
  readonly archiveEligibility?: (sessionId: string) => import('../../runtime/session-workspace-facts-port.ts').SessionArchiveEligibility
  /**
   * The concrete terminal notification presentation (TS5 §14.3): the
   * composition zone selects the TUI implementation and injects it here, so no
   * application owner imports a `tui/**` path.
   */
  readonly notificationPresentation: TerminalNotificationPresentation
  /** The persisted notification settings at startup (parsed by the owner). */
  readonly notificationMode: string | undefined
  readonly notificationMethod: string | undefined
  /** The persisted native-terminal-progress preference at startup (dual
   *  protocol by default), parsed through the shared terminal-progress parser. */
  readonly terminalProgress: string | undefined
  /**
   * H1: a READ-ONLY observer of the main-Agent logical program status the
   * mounted PiTui surface derives for itself. It is a Client-local notification
   * (the external Pane reporter), never a Backend port, and is forwarded into
   * the existing PiTui mount unchanged. The TSP renderer branch has
   * no `TuiApp` and therefore never calls it.
   */
  readonly onProgramStatus?: (status: ProgramStatus) => void
  /**
   * Which adapter OWNS the main-Agent terminal outcome (R1 §5.3): the Direct
   * local durable events, or the Remote Host evidence stream. Decided once by
   * the composition root from the selected backend — the durable `session/event`
   * ingress feeds the transcript on both branches, but on the Remote branch it
   * must NEVER feed the local interval, because the Host evidence owns it
   * (STOP-DOUBLE).
   */
  readonly mainProgressAuthority: MainProgressAuthority
  /** Direct owns a complete log; Remote starts conservatively at loaded history. */
  readonly initialSearchCoverage?: TranscriptSearchCoverage
  /**
   * Split-Client only: the application's ONE committed-Session authority. When
   * supplied, the PiTUI branch's forwarded Question/Approval admission is
   * narrowed from "every request" to exactly this committed subject (plus a
   * legal opening target), so a request that belongs to another Session is
   * never presented on the current editor. Direct keeps `undefined`, preserving
   * its original unconditional delegation.
   */
  readonly committedSessionId?: (() => string | undefined) | null
  /** The runner's diagnostics channel: the terminal-progress evidence fold
   *  reports an UNKNOWN upstream `turn/end.reason.kind` here instead of
   *  guessing an outcome. Optional for headless fixtures. */
  readonly diag?: Diag
  /**
   * The concrete Plugin Manager terminal panel factory (TS4 §8/§10): the
   * composition zone selects the TUI implementation and injects it here, so no
   * application owner imports a `tui/**` path.
   */
  readonly createPluginManagerPanel: PluginManagerPanelFactory
  /**
   * Read-only observer of ONE successfully committed official Plugin Manager
   * inventory snapshot. The composition root binds it to the CURRENT Client's
   * external-extension mount owner; it never fires on invalidation or failure
   * and is never a second inventory.
   */
  readonly onPluginInventoryCommitted?: (snapshot: import('../../runtime/plugin-manager-port.ts').PluginManagerSnapshot) => void
  /**
   * R8-E PR-4: the CURRENT Client's real per-package Loader observation source.
   * The Plugin Manager page reads it late-bound for its independent
   * `This Client ./tui` facts; it is never part of the Host snapshot.
   */
  readonly clientExtensionObservation?: () => import('../client-extensions/mount-owner.ts').ClientExtensionObservationSource | undefined
  /**
   * The ONE read-only visual-event supply the transcript projection consults.
   *
   * The composition root implements it from the exact live Direct Session
   * (`agentNow()` / the mounted viewed child's Agent): it returns the complete
   * committed log plus the exact Session instance and its current `seq`, or
   * `undefined` when no trustworthy same-Session read exists (Remote, no
   * session, a stale subject). This surface neither creates a Host service nor
   * keeps a second publication index: every changed identity re-runs PR1's
   * `collectPublishedVisuals` over the official events.
   */
  readonly visualEventSnapshotFor?: (subject: {
    readonly subjectKind: 'main' | 'viewed-child'
    readonly subjectId: string | undefined
  }) => VisualEventSnapshot | undefined
  /**
   * PR-C (TSP-7): the LATE-BOUND `/model` UI entry the composer's high-
   * frequency controls call. The composition root assigns the real callback
   * (the command surface's registered handler) AFTER `createSurfaceRuntime`
   * returns and BEFORE the renderer input is bound; a click that outruns the
   * assignment reaches the throwing placeholder, which the renderer reports
   * through its own notice path. The promise the callback returns is owned by
   * the command's own `runOwned` wiring — this seam never creates a second
   * async owner.
   */
  readonly openModelPicker?: (entry: 'models' | 'effort') => void
  /**
   * TSP-7 PR-G: the LATE-BOUND quick `/model` UI entry the composer's combined
   * Model/Effort control calls. Same assignment window, same loud placeholder
   * contract and same owned-promise rule as {@link openModelPicker}.
   */
  readonly openModelQuick?: () => void
  /** PR-C/PR-F: whether the native `/model` picker UI entry is actually
   *  installed. The footer's model/reasoning fallback reads this fact, not
   *  the presence of a painted composer button. */
  readonly modelPickerAvailable?: () => boolean
  /** The viewer's current child subject, read live for footer model-click
   *  admission (only an interactive continuable direct child may switch). */
  readonly viewerTarget?: () => {
    readonly mode: 'one-shot' | 'continuable'
    readonly access: import('../../domain/task/browser.ts').ViewerAccess
  } | undefined
  /** The active side conversation, read live for footer model-click admission
   *  (the Side is interactive while its archive state is current). */
  readonly sideTarget?: () => {
    readonly sessionId: string
    readonly current: boolean
    readonly hasMore: boolean
    readonly parentTitle?: string
  } | undefined
  /**
   * TSP-7 PR-E: the LATE-BOUND narrow Permission UI seam (TSP only). The
   * composition root assigns the real StatusRuntime owner AFTER
   * `createSurfaceRuntime` returns and BEFORE the renderer input is bound.
   * `options()` is a read-only catalog read; `select()` is the SAME shared
   * apply primitive the Shift+Tab cycle uses. PiTui supplies no consumer.
   */
  readonly permissionUi?: {
    options(): readonly string[]
    select(id: string): void
  }
  /**
   * TSP-7 Welcome D: the ONE READ-ONLY Host blank-session authority the Welcome
   * eligibility consumes (`backend.sessionReader.blank`). Injected by the
   * composition root like the Model entries and consulted ONLY for the live
   * MAIN subject of a renderer mount that presents the Welcome — the PiTui
   * branch performs no read here. `undefined` from the authority means the
   * Host fact is unknown, which is NEVER treated as blank.
   */
  readonly welcomeSessionBlank?: (sessionId: string) => boolean | undefined
  /**
   * TSP-7 Welcome D: the LATE-BOUND UI entry into the registered `/sessions`
   * command (the Welcome's only action). Same assignment window, same loud
   * placeholder contract and same owned-promise rule as
   * {@link openModelQuick}; the command owns every read, switch and notice.
   */
  readonly openSessionBrowser?: (request?: { readonly addDirectory?: boolean }) => void
  /** TSP-7 Welcome D: whether that `/sessions` UI entry is actually installed
   *  (registered, not Host-owned) — the real business-entry fact the Welcome
   *  button paints, never the presence of a painted button. */
  readonly sessionBrowserAvailable?: () => boolean
  /** Split-Client companion-pane router (absent/default = fullscreen-only). */
  readonly companionRouter?: CompanionOpenRouter
  /** Split-Client companion-panel relay capability (absent for companions/TSP). */
  readonly companionPanel?: RemoteCompanionPanelCapability
  /** Current surface theme family used as the companion Job's tone hint. */
  readonly currentTheme?: () => 'dark' | 'light' | undefined
  /**
   * Mouse PR4: the LATE-BOUND UI entry into the registered `/tasks` command
   * (the TSP native Tasks status segment's only pointer entry). Same
   * assignment window, same loud-placeholder contract and same owned-promise
   * rule as {@link openSessionBrowser}; the command owns the Session
   * admission, the capability refusal and the ONE Task Runtime opener.
   */
  readonly openTasksBrowserUi?: () => void
  /** Mouse PR4: whether that `/tasks` UI entry is really usable now (the
   *  registration fact AND the live mounted Task Center capability) — the
   *  business-entry fact the TSP status segment paints its action from. */
  readonly tasksBrowserUiAvailable?: () => boolean
  /** Late-bound `/schedule` workspace entry for a schedule-only tasks badge. */
  readonly openScheduleWorkspace?: () => void
  /** Whether that `/schedule` workspace entry is currently installed. */
  readonly openScheduleWorkspaceAvailable?: () => boolean
}

/**
 * PR2: one captured ACTIVE projection target: the subject identity AND the
 * exact source instances, sampled together before the commit.
 */
interface ProjectionTarget {
  readonly folder: TranscriptFolder
  readonly controller: TranscriptWindowController
  readonly subjectKind: 'main' | 'viewed-child'
  readonly subjectId: string | undefined
}

/** The surface owner the runner/bootstrap consumes. */
export interface SurfaceRuntime<Event extends RoutedSessionEvent> {
  /**
   * The mounted TuiApp (the PiTui renderer). Throws if read before
   * {@link SurfaceRuntime.start} — and on the TSP renderer branch, where no
   * TuiApp exists; application owners that are renderer-neutral read
   * {@link display} instead.
   */
  readonly app: TuiApp
  /**
   * PR3-B §3.1: the live composer projection. On the PiTui branch this is the
   * mounted `TuiApp` (structurally compatible); on a TSP renderer branch it
   * is the renderer's own composer port. Throws if read before
   * {@link SurfaceRuntime.start}.
   */
  readonly composer: SubmissionComposerPort
  /** Native /model presentation, absent until a supported renderer mounts. */
  readonly modelPresentation?: ModelPresentation | undefined
  /** Native /preset presentation, absent until a supported renderer mounts. */
  readonly presetPresentation?: PresetPresentation | undefined
  /** M5-W PR-C: native /web presentation, absent on PiTui and unsupported TSP panes. */
  readonly webPresentation?: WebAccessPresentation | undefined
  /** PO-5E: native /acp presentation, absent on PiTui and unsupported TSP panes. */
  readonly acpPresentation?: AcpAccessPresentation | undefined
  /** Internal read-only Session Browser seam; absent on PiTui and unsupported TSP panes. */
  readonly sessionBrowserPresentation?: SessionBrowserPresentation | undefined
  /**
   * PR3-A: the renderer-facing display seam (PiTui adapter or the TSP
   * renderer). Throws if read before {@link SurfaceRuntime.start}.
   */
  readonly display: SurfaceDisplaySeam
  /**
   * M6 UX PR1: the mounted renderer's ONE Exit Choice seat, or undefined
   * before a mount. The exit-intent coordinator presents the Client-local
   * choice through it; no other owner writes this surface.
   */
  readonly exitChoice: SurfaceExitChoiceSeam | undefined
  /**
   * PR3-A: the ONE renderer-release promise. Resolves immediately on the
   * PiTui branch (the app disposal is synchronous); on the TSP branch it
   * settles only after the SDK restored the tty (its input drain included).
   * The exit/fatal/fiber orchestrations AWAIT it before writing the resume
   * hint, starting the next renderer or finishing the unload — a rejection is
   * the renderer's own cleanup failure and is recorded by those callers
   * (never swallowed here).
   */
  whenRendererReleased(): Promise<void>
  /** The unified status projection store (surface-owned instance). */
  readonly status: StatusStore
  /** The opening-session journal (surface-owned instance). */
  readonly openingJournal: OpeningJournal<Event>
  /**
   * The completion-owner fence (A2 seam): the notification controller fences by
   * the EXACT Direct `Agent.id` — a late `agent/status` from a retired agent
   * must never notify. `undefined` on the teardown path.
   *
   * This is the REBIND operation (session switch, resume, fork adoption, first
   * session): the interval evidence is reset and the terminal root is retired
   * to `idle`, because a newly committed owner must prove its own result and
   * never inherit the previous owner's retained `done`/`error`.
   */
  setCompletionOwner(identity: string | undefined): void
  /** Publish the current Main Session's active scheduled-task count. */
  setScheduledTaskCount(count: number): void
  /**
   * The FINAL-TEARDOWN operation: withdraw the completion-notification owner
   * (a late `agent/status` must never notify into a dying surface) WITHOUT
   * discarding the proven terminal outcome. A still-live interval retires to
   * `idle`; an already-settled `done`/`error` is kept so the mounted app's own
   * disposal can retain it across process exit (plan §4.4). Distinct from
   * {@link setCompletionOwner}, which is a rebind and always clears.
   */
  retireCompletionOwner(): void
  /** The ONLY completion-controller status feed (the `agent/status` handler). */
  onAgentStatus(agentId: string, status: AgentLifecycleStatus): void
  /**
   * The ONE Remote Host terminal-progress feed (plan R2 §7.2/§7.3). On the
   * Remote branch the Host evidence stream owns the main outcome, so this is
   * the only entry that writes the interval there — with the SAME single
   * `(active, outcome)` commit the Direct path uses, never a second writer.
   *
   * `fact.kind` is the wire frame kind: `snapshot` is the opening authoritative
   * read (display truth only — it NEVER feeds the completion controller, so a
   * reconnect can neither notify nor revive a historical result), while
   * `update` is a real Host edge and feeds the controller exactly like a Direct
   * `agent/status` transition. `fact.restart` (a new interval lineage: Host
   * remount / Agent replacement / no provable continuity) re-baselines the
   * controller instead of feeding it, so an earlier running edge can never pair
   * with this frame's idle into a false completion. `identity` is the committed
   * main-session identity the controller must recognize.
   */
  applyRemoteMainProgress(
    fact: {
      readonly kind: 'snapshot' | 'update'
      readonly restart: boolean
      readonly running: boolean
      readonly outcome: TerminalProgressOutcome
    },
    identity: string,
  ): void
  /**
   * Remote connection-loss / progress-stream failure fail-closed: adopt the
   * conservative `(false, 'idle')` interval and atomically retire the mounted
   * app's main progress while suspending stale Task/Compaction truths. The
   * next authoritative task summary / compaction commit re-opens those facts.
   */
  failClosedRemoteProgress(identity: string): void
  /**
   * A4-4 status COMMIT coordination (plan §13.1): the runner keeps the
   * semantic derivation; the surface commits the derived patch, the legacy
   * footer facts and the display-subject presentation projection of the SAME
   * subject in ONE atomic TuiApp commit (M3-5 PR1 §9.7).
   */
  commitStatus(
    patch: StatusPatch,
    /** The LIVE session's legacy display fields (see `StatusRuntimeDeps`). */
    legacyFacts: Partial<StatusData>,
    presentation: DisplaySubjectPresentation | undefined,
  ): void
  /**
   * Delivered files (Delivered files PR1 / M2): derive the CURRENT display
   * subject's delivered Turns from its selected Folder's FULL grouped
   * projection.
   *
   * This is the business owner of "which session, which Fold" — the caller
   * never guesses a current session id or re-projects a bounded display
   * window. The derivation runs on demand (one explicit open of the browsing
   * surface), never per repaint. Returns `undefined` when no display subject is
   * selected, the surface is torn down, or the projection carries no delivery.
   */
  deliveredFilesSnapshot(): DeliveredFilesSnapshot | undefined
  /** Publish the current root-Session official Action Cards projection to
   * the mounted TuiApp (or clear it with `undefined`). */
  setActionCardView(view: import('@deepseek-ai/dsh-action-cards/types').ActionCardView | undefined, sessionId: string): void
  /** Drop all local Action Card projection/lookup state at a Host generation
   * or disconnect boundary. */
  resetActionCards(): void
  /**
   * Whether a snapshot captured earlier still describes the CURRENT display
   * subject: the same subject kind/id AND the same projection source
   * (`sourceIdentity`), so a replaced Folder under the same session id is
   * stale. Never compares session ids alone.
   */
  isDeliveredFilesSnapshotCurrent(snapshot: DeliveredFilesSnapshot): boolean
  /** The notification settings write path (`/notify`, `agent/status` policy). */
  setNotificationMode(mode: string): void
  setNotificationMethod(method: string): void
  /** The mode the ONE completion controller currently applies (read-only). */
  currentNotificationMode(): NotificationMode
  /** The delivery method the ONE completion controller currently applies. */
  currentNotificationMethod(): NotificationMethod
  /** The native-terminal-progress preference write path (`/settings` row):
   *  parse the raw mode through the shared parser and gate the mounted app's
   *  physical OSC 9;4 projection. Never a persistence authority. */
  setTerminalProgressMode(mode: string): void
  /** A terminal focus report (CSI ? 1004): the tracker only records state. */
  handleTerminalFocus(focused: boolean): void
  /** Any REAL input proves the user is operating the terminal (restores
   *  'focused' so a missed FOCUS_IN never falsely notifies). */
  noteUserInput(): void
  /** Enable focus reporting at mount (CSI ? 1004). */
  enableFocusReporting(): void
  /** Disable focus reporting on every exit path (idempotent). */
  disableFocusReporting(): void
  /**
   * Acquire the extension surface host + theme-unload hook (M3 wiring). The
   * runner resolves the service (never this module) and calls this at the
   * original wiring position, before {@link SurfaceRuntime.start}.
   */
  attachExtensionHost(extensionService: SurfaceExtensionService): void
  /**
   * Acquire the Plugin Manager controller/panel owner (P1-A). Called at the
   * original controller-creation position, before the mount.
   */
  attachPluginManager(deps: PluginManagerAttachDeps): SurfacePluginManager
  /** Sync + subscribe the plugin keybindings from the attached service (M2). */
  bindPluginKeybinds(): void
  /** Attach the extension host to the mounted surface chrome (M3/F-1). */
  attachSurfaceSeams(deps: SurfaceSeamDeps): void
  /**
   * Acquire the Task Browser + Job viewer wiring (A4-6, plan §15). Called at
   * the original jobs/subagents wiring position: the surface constructs the
   * `TaskBrowserRuntime` from the injected {@link TaskSurfaceSource} and owns
   * the browser handle, the row-identity source, the jobs-event subscription
   * and the selected-Job observation lifetime.
   */
  attachTasks(source: TaskSurfaceSource, deps: TaskSurfaceDeps): void
  /**
   * PiTui Session Hub wiring (PR4): constructs the coordinator, injects the
   * Side toggle key hint from the mounted app and upgrades the Task Center
   * presentation in place. TSP renderer mounts never call this.
   */
  attachSessionHub(deps: SurfaceSessionHubDeps): void
  /** `/side list` and `/terminals` entries exposed to the command surface. */
  openSessionHub(initialTab: 'side' | 'terminals'): CommandResult
  /**
   * Acquire the Agent Context identity enrichment: the ONE short-lived owner
   * of the CURRENT display subject's readable relay/settled sender names. It
   * reads the existing `SessionReader` port and the Task Center's GLOBAL
   * descendant rows; it never fetches during a paint, never polls and never
   * writes a Session. A headless composition without a diagnostics channel
   * attaches nothing (the cards keep their short-id fallback).
   */
  attachAgentContextIdentity(source: AgentContextIdentitySource): void
  /** The dock/roster feed (the original `refreshTasks`). */
  refreshTasks(): void
  /** A CATALOG refresh of the subagent half (re-lists descendants). */
  refreshAgents(): void
  /** A RUNTIME-only refresh of the subagent half (NEVER re-lists). */
  refreshAgentRuntimeOnly(): void
  /** Whether one child id is a member of the cached descendant catalog. */
  hasTask(childId: string): boolean
  /** Reset the whole Task Center on a session-generation bump. */
  resetTasks(): void
  /** Open the Full Task Browser (`/tasks` and the scoped views). The
   *  `quick` modal is retired (Phase 3B/B4-B): the on-demand Task Quick
   *  accessory replaced it and `openQuickTaskItem` routes its selections. */
  openTasksBrowser(
    viewMode: 'full',
    scope?: TaskBrowserDatasetScope,
    header?: string,
  ): void
  /** Open one Job from the Task Browser (a subagent job may replace it). */
  openJobView(jobId: string): 'close' | 'keep-open'
  /** Register the approval/question presentation providers (A4-7, §13.3/§16). */
  attachInteraction(port: InteractionPort, deps: SurfaceInteractionDeps): void
  /**
   * PR3-B B3 (findings C/F6): a newly committed Session takes the surface, so
   * re-derive the WHOLE interaction presentation against it BEFORE the new
   * subject's first frame. A replaced subject's live foreground form (and a live
   * approval prompt) is withdrawn from the modal seat — PRESENTATION only: the
   * official request keeps its own lifetime and the Host's own cancellation still
   * settles it — and its continued entries leave the model, so no form, count,
   * prompt or input seat of the replaced subject can leak into the replacement.
   * Called from the runner's published `initLiveSession` seam; a no-op before the
   * interaction owner is attached.
   */
  reconcileInteractionPresentation(): void
  /**
   * M4 PR4: whether the interaction owner still holds UNSETTLED Client-local
   * Question/Approval input (a live/queued modal, a continued form or its
   * saved draft, a delivered answer, a refused-admission wait). It forwards the
   * ONE interaction owner's own synchronous read — this surface keeps no second
   * copy of that state. A Host-side pending question with no local input is not
   * blocking: the replacement Client re-reads it from the Host.
   */
  hasReloadBlockingInteraction(): boolean
  /**
   * PR3-B B3 (external review P2-B): the SYNCHRONOUS publication-commit half of
   * the same currentness policy. The runner calls it from the commit section,
   * immediately after the new owner is published and BEFORE any post-commit
   * await, so a replaced subject's modal can never keep the seat (or accept keys
   * through the modal-first input routing) while the new owner's initialization
   * is still pending. State-only and non-throwing: it performs no Host read, and
   * a renderer frame failure routes to that renderer's fatal sink.
   */
  withdrawReplacedPresentation(): void
  /**
   * Split-Client only: withdraw the CURRENT local modal presentation (Question
   * flow / Approval sheet) for a presentation-only navigation hold. The caller
   * MUST have committed the root navigation hold before calling this — the
   * official request keeps its own Host lifetime and each withdrawn attempt's
   * local cancellation is discarded by the root delivery, never sent as an
   * answer. Reuses the SAME collect → atomic withdraw → settle order as
   * {@link withdrawReplacedPresentation} but is not tied to a subject change.
   */
  withdrawPresentationForNavigation(): void
  /**
   * Install (or clear) the ONE modal-safe no-answer navigation control the
   * mounted PiTUI app exposes through Alt+W. A renderer mount without a TuiApp
   * (the TSP branch) is inert by construction.
   */
  setNoAnswerNavigation(control: NoAnswerNavigationControl | undefined): void
  /**
   * Install (or clear) the ONE PiTUI Host Editor `←←` composition control: the
   * registered `/sessions` availability, the A3 scope currentness capture and
   * the All-scope open of that same command. A renderer mount without a TuiApp
   * (the TSP branch) is inert by construction.
   */
  setEditorWorkspaceEntry(control: EditorWorkspaceEntryControl | undefined): void
  /**
   * Phase 3B / B3-B: retire a mounted History editor-seat tenant whose captured
   * Session scope is no longer current. It is the runner's publication-commit
   * half of the History currentness policy, called from the three `publishOwner`
   * seams (ordinary transition, fork adoption, first-session creation) right
   * after the new owner is published, and from the ownership core's single
   * generation-reset hook (a same-owner generation bump). It is STRICTLY
   * non-throwing: the commit section must never fail because UI cleanup did. It
   * performs no Host read and is a no-op when no PiTui app is mounted (TSP
   * renderer, pre-mount, disposed).
   */
  retireStaleHistorySeat(): void
  /**
   * Retire a mounted PiTui `/model` panel whose captured Session subject is no
   * longer current. Same synchronous publication/generation-reset seams as the
   * History seat: it closes the panel's input/mouse/mount/close eligibility
   * before the new owner's first frame, never cancels an admitted write and is
   * a no-op without a PiTui app (TSP, pre-mount, disposed). Strictly
   * non-throwing.
   */
  retireStaleModelPicker(): void
  /**
   * Attach the A4-7 presentation event routing source (plan §16). The surface
   * owns every routing decision and the apply/paint calls; the runner keeps the
   * Cordis registrations as thin delegations. Called once before the
   * registrations are installed.
   */
  attachEventRouting(source: SurfaceEventRoutingSource<Event>): void
  /**
   * The `session/event` routing owner (plan §16.1): the opening-journal
   * decision/record, the opening-viewer buffer, the viewed-child vs main
   * selection, every same-session/exact-owner/cleanup fence, and the
   * per-target transcript/stats/preview APPLICATION.
   */
  routeSessionEvent(session: { readonly id: string }, event: Event): void
  /**
   * The subagent lifecycle presentation trigger (`subagent/start` /
   * `subagent/end`): a CATALOG refresh plus the pending-input microtask.
   */
  routeSubagentLifecycle(): void
  /**
   * The `agent/status` presentation routing: the completion-owner identity
   * branch (completion controller + pending-input microtask), then the
   * `hasTask` membership gate for children (runtime-only refresh, never a
   * re-listing), then the viewed-child pending-input microtask.
   */
  routeAgentStatus(agentId: string, status: AgentLifecycleStatus): void
  /** Provider-topology/credential refresh routing (footer model row + welcome). */
  routeProviderRefresh(): void
  /** Settings-document refresh routing (the llm namespace filter). */
  routeSettingsRefresh(namespace: string): void
  /**
   * The assistant-stream `isCurrentAgent` routing body: the exact Agent-identity
   * fence and the viewed-child Agent rollover. The Direct INSTALL stays in the
   * runner (`directRuntime.installAssistantStream`); this is the neutral
   * routing half it delegates to.
   */
  isCurrentAssistantAgent(agent: unknown): boolean
  /**
   * The assistant-stream `onInput` routing body: the opening-journal and
   * viewed-child fences, then the main/viewer fold + repaint. The Direct INSTALL
   * stays in the runner.
   */
  applyAssistantInput(input: AssistantLiveInput): void
  /**
   * Apply the resumed log's compaction bracket to the surface presentation
   * state (the cold-hydration path keeps the fold; the surface owns the
   * `compactingId` routing state and the phase/busy/working presentation).
   * `baselineWorking` is the window-proven / official-running baseline the
   * SAME event publishes; the active bracket overrides it in ONE commit.
   */
  applyResumedCompaction(
    id: string | undefined,
    active: boolean,
    phase: CompactionPhase | undefined,
    baselineWorking: boolean,
  ): void
  /**
   * A4-4 pending-input presentation refresh (plan §13.2): the semantic pending
   * read joined with the local submission echoes and the own-input viewport
   * policy.
   */
  refreshPendingInput(): void
  /**
   * PR-Q: install the ONE application-level Queue manager controller before the
   * renderer mounts. The PiTui/TSP presentation is attached at the mount and
   * detached at teardown; the controller itself outlives both.
   */
  attachQueueManager(controller: QueueManagerController): void
  /** Install the ONE application-level Worktree controller before/after mount. */
  attachWorktreeController(controller: WorktreeController): void
  /** Install the ONE application-level native Timeline controller before/after mount. */
  attachTimelineController(controller: TimelineController): void
  /** PR-Q: whether the current mount really installed the Queue sheet
   *  presentation (the TSP builtin capability gate reads this). */
  queuePresentationAvailable(): boolean
  /**
   * A4-4: clear the pending-input presentation and the own-input memory at a
   * session-generation bump (the original `resetForGeneration` clearing).
   */
  resetPendingPresentation(): void
  /** A4-8: repaint the ACTIVE target through the coalescing flush timer. */
  schedulePaint(): void
  /** A4-8: cancel the flush timer and repaint the ACTIVE target now. */
  paintNow(): void
  /** A4-8: cancel the flush timer and repaint the ACTIVE target now. */
  repaint(): void
  /** A4-8: clear the search presentation at a session-generation bump. */
  resetSearchPresentation(): void
  /** Commit a coverage fact from the current official Reader snapshot. */
  setTranscriptSearchCoverage(coverage: TranscriptSearchCoverage): void
  /**
   * M3-4 PR4 §6.4: clear the SUBJECT-OWNED status sections (access,
   * composition, collaboration) at a session-generation bump. This is the
   * session-lifecycle owner's explicit reset — the ONLY writer that may
   * clear a projection-owned permission preset (a legacy writer never
   * may). The new owner's own projections re-derive every section.
   */
  resetSubjectStatus(): void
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
  /** Mount the process TUI. Runs at most once. */
  start(deps: SurfaceMountDeps): void
  /**
   * PR3-B §3.3: bind the renderer's input projection ONCE. Called by the
   * composition root AFTER it has settled the renderer capability and the
   * command catalog, so no held pre-bind key can act on stale facts, and so a
   * key cannot submit before the application handlers are ready. A no-op on the
   * PiTui branch (its events table is wired by the mount itself).
   */
  bindRendererInput(): void
  /**
   * TSP I-C: forward ONE effective slash-command catalog commit to the CURRENT
   * TSP mount, SYNCHRONOUSLY. This owner stores only the mount's installer
   * function reference — never a catalog, never a candidate list, never a
   * second completion state — and a renderer that is not mounted (or is
   * already disposed) receives nothing. The PiTui branch never calls this: its
   * catalog keeps going through `app.setCommandCompletions` at the same single
   * commit point.
   */
  installTspCommandCompletions(installation: TspCommandCompletionInstallation): void
  /**
   * TSP I-D: forward the ONE inline-attachment stager to the CURRENT TSP mount,
   * SYNCHRONOUSLY, through the same installer-reference pattern as the catalog
   * commit above. This owner stores only the mount's installer reference — never
   * a stager, a stake, a draft or any attachment state — and a renderer that is
   * not mounted (or is already disposed) receives nothing. The PiTui branch never
   * calls this: its stager keeps going through `app.setInlineAttachmentStager`
   * at the same single registration site.
   */
  installTspInlineAttachmentStager(stager: TspInlineAttachmentStager): void
  /**
   * Early teardown: release the Plugin Manager install-event subscription at
   * its original EARLY cleanup position (a late install event must never
   * notify/repaint a dying surface).
   */
  disposePluginManager(): void
  /** Idempotent release of every surface-owned resource. Safe before `start`. */
  dispose(): void
}

/**
 * TSP-7 PR-B: wrap the TSP renderer's display seam with a NARROW surface-side
 * proxy over `commitStatusFacts`.
 *
 * The proxy registers ONLY the machine activity facts the surface's ONE
 * activity projection consumes (`busy`, `working`, `compactionPhase`, and the
 * todo count the display subject owns) and then calls the renderer's own commit
 * verbatim — so the renderer's legacy banner keeps working exactly as PR-A left
 * it, and the surface never becomes a second presenter.
 *
 * Every other member is forwarded by delegation and the capability getters stay
 * DYNAMIC: a spread such as `{ ...seam }` would freeze `supportsTaskCenter` at
 * mount time and break the negotiated capability contract.
 */
function tspActivityFactsProxy(
  seam: SurfaceDisplaySeam,
  commit: (facts: DisplayActivityFacts) => void,
): SurfaceDisplaySeam {
  // PROTOTYPE delegation, never a spread: the seam's capability flags are
  // GETTERS (`supportsTaskCenter` is negotiated, `supportsModals` follows the
  // input binding), and `{ ...seam }` would evaluate them once at mount time
  // and freeze the results.
  return Object.assign(Object.create(seam) as SurfaceDisplaySeam, {
    commitStatusFacts(facts: DisplayStatusFacts): void {
      const activity: DisplayActivityFacts = {
        ...(facts.busy === undefined ? {} : { busy: facts.busy }),
        ...(facts.working === undefined ? {} : { working: facts.working }),
        ...(facts.compactionPhase === undefined ? {} : { compactionPhase: facts.compactionPhase }),
        ...(facts.todos === undefined ? {} : { todoCount: facts.todos.length }),
      }
      seam.commitStatusFacts(facts)
      // The registration runs AFTER the renderer's own commit, so the renderer's
      // legacy banner text and the surface's store projection always describe the
      // same fact batch — and the activity publish rides the same display commit.
      if (Object.keys(activity).length > 0) commit(activity)
    },
  })
}

/** Create the surface owner; the status store and journal exist immediately. */
export function createSurfaceRuntime<Event extends RoutedSessionEvent>(options: SurfaceRuntimeOptions): SurfaceRuntime<Event> {
  const status = new StatusStore(initialStatusSnapshot(options.tuiVersion))
  const openingJournal = createOpeningJournal<Event>()
  let app: TuiApp | undefined
  /**
   * PR-C: the ONE image loader of this mount, retained only for the PiTui
   * teardown hook (Image-6A owner decision). It is the SAME loader object the
   * mount injected; this is a lifecycle reference, never a second loader or
   * state authority. The TSP branch keeps its existing loader/renderer release
   * semantics and is not cleared here.
   */
  let mountedImageLoader: ImageLoader | undefined
  /** PR-D: the PiTui branch's Client-local SVG raster cache (created in `start()`). */
  let svgRasterLoader: SvgRasterLoader | undefined
  /**
   * PR3-A: the renderer-facing display seam. On the PiTui path this is the
   * pitui adapter over the mounted app (assigned in `start()`); a non-PiTui
   * renderer mount injects its own seam implementation instead of a TuiApp.
   * Application owners commit display facts through the seam; `app` stays the
   * PiTui-only surface.
   */
  let display: SurfaceDisplaySeam | undefined
  /**
   * B3-A1: the mounted renderer's Task Center presentation sink. Late-bound
   * exactly like {@link display}: the Task Runtime is constructed before the
   * renderer mounts and reads this through a closure. A read before the mount
   * is an internal wiring failure — there is no no-op fallback port.
   */
  let taskPresentation: TaskCenterPresentationPort | undefined
  let baseTaskPresentation: TaskCenterPresentationPort | undefined
  let hubCoordinator: SessionHubCoordinator | undefined
  /**
   * PR3-B §3.1: the live composer projection. PiTui assigns the mounted app
   * (structurally a `SubmissionComposerPort`); a renderer mount injects its
   * own composer port instead of a TuiApp.
   */
  let composerPort: SubmissionComposerPort | undefined
  let modelPresentation: ModelPresentation | undefined
  let presetPresentation: PresetPresentation | undefined
  let webPresentation: WebAccessPresentation | undefined
  let acpPresentation: AcpAccessPresentation | undefined
  let sessionBrowserPresentation: SessionBrowserPresentation | undefined
  /** PR-Q: the application-level Queue manager and the CURRENT mount's
   *  presentation. The controller is installed before the mount; the
   *  presentation is attached at the mount and detached at teardown. */
  let queueManager: QueueManagerController | undefined
  let queuePresentation: QueueManagerPresentation | undefined
  let worktreeController: WorktreeController | undefined
  let timelineController: TimelineController | undefined
  const attachQueuePresentation = (presentation: QueueManagerPresentation | undefined): void => {
    if (queueManager === undefined || presentation === undefined) return
    queuePresentation = presentation
    queueManager.attach(presentation)
  }
  /**
   * PR3-B §3.3: the renderer input projection constructed at `start()` and the
   * mount that will receive it. `bindRendererInput()` performs the ONE bind
   * once the application input facts are ready.
   */
  let pendingInputBinding: SurfaceInputBinding | undefined
  let inputBindTarget: { bindInput(handlers: SurfaceInputBinding): void } | undefined
  /**
   * TSP I-C: the CURRENT TSP mount's command-completion installer, and
   * NOTHING else. The catalog itself lives with its owner
   * (`src/commands.ts`), the candidate/provider state lives inside the mount —
   * this slot is only the forwarding reference, cleared with the mount.
   */
  let rendererCommandCompletionsInstaller: ((installation: TspCommandCompletionInstallation) => void) | undefined
  /**
   * TSP I-D: the CURRENT TSP mount's inline-attachment stager installer, and
   * NOTHING else — the stager itself stays owned by the command plane
   * (`src/commands.ts` + `src/tui/commands/artifacts.ts`), the acceptance and
   * draft state stay inside the mount. Cleared with the mount.
   */
  let rendererInlineAttachmentStagerInstaller: ((stager: TspInlineAttachmentStager) => void) | undefined
  /**
   * PR3-B §3.2: the live modal presenter projection. PiTui assigns the
   * mounted app (structurally a `SurfaceInteractionPresenter`); a renderer
   * mount injects its own presenter.
   */
  let interactionPresenter: SurfaceInteractionPresenter | undefined
  /** M6 UX PR1: the mounted renderer's ONE Exit Choice seat. */
  let exitChoiceSeam: SurfaceExitChoiceSeam | undefined
  /**
   * PR3-A: the non-PiTui renderer's disposer (assigned by `start()` on the
   * renderer branch; released once in `dispose()`).
   */
  let rendererDispose: (() => Promise<void>) | undefined
  /**
   * PR3-A: the ONE renderer-release promise (settles with the tty restored).
   * Awaitable through {@link SurfaceRuntime.whenRendererReleased}.
   */
  let rendererRelease: Promise<void> = Promise.resolve()
  let disposed = false
  // The surface-owned completion notification / focus presentation (A4-4) is
  // owned by its own module (TS3 §31); it exists from construction on and has
  // no teardown step (process-end state, exactly as before the split).
  const notification = createNotificationRuntime({
    presentation: options.notificationPresentation,
    notificationMode: options.notificationMode,
    notificationMethod: options.notificationMethod,
  })
  // The extension surface resources (A4-5) are owned by their own module
  // (TS3 §32): the extension host + theme-unload hook, the surface-scoped
  // attachment seams and the plugin-keybinding sync all live there now.
  const extension = createExtensionRuntime({
    mounted: () => mounted(),
    ...(options.companionRouter === undefined ? {} : { companionRouter: options.companionRouter }),
    ...(options.companionPanel === undefined ? {} : { companionPanel: options.companionPanel }),
    ...(options.diag === undefined ? {} : { diag: options.diag }),
  })
  // The surface <-> Plugin Manager glue (TS3 §33) owns the ONE controller per
  // surface plus both entries; the controller itself lives in
  // `app/plugin-manager/**`.
  const pluginManager = createPluginManagerRuntime({
    mounted: () => mounted(),
    service: () => extension.service(),
    createPanel: options.createPluginManagerPanel,
    ...(options.onPluginInventoryCommitted === undefined
      ? {}
      : { onInventoryCommitted: options.onPluginInventoryCommitted }),
    ...(options.clientExtensionObservation === undefined
      ? {}
      : { clientExtensions: options.clientExtensionObservation }),
  })
  // A4-7 presentation event routing (plan §16): the injected routing source the
  // router and this aggregate's own pending-input/search coordination read. The
  // routing-local `compactingId` lives with the router.
  let routingSource: SurfaceEventRoutingSource<Event> | undefined

  /** The injected event-routing source; only reachable while attached. */
  const routing = (): SurfaceEventRoutingSource<Event> => {
    if (routingSource === undefined) throw new Error('the event routing source is not attached')
    return routingSource
  }

  /** The runner's cleanup latch for the aggregate's own moved bodies (the Task
   *  Center owner holds the SAME injected latch for its flows). */
  const isCleanedUp = (): boolean => task.isCleanedUp()

  /** The mounted app for a callback that can only run while the surface is
   *  live (the original wiring read the runner's `app` binding directly). */
  const mounted = (): TuiApp => {
    if (app === undefined) throw new Error('the surface is not mounted')
    return app
  }

  /**
   * PR3-B §3.2: the live modal presenter projection (renderer-neutral read;
   * see {@link interactionPresenter}).
   */
  const presenterSeam = (): SurfaceInteractionPresenter => {
    if (interactionPresenter === undefined) throw new Error('the surface is not mounted')
    return interactionPresenter
  }

  /**
   * TSP-7 PR-B: the ONE atomic display-subject commit (M3-5 PR1 §9.7), named so
   * the surface's own activity projection and the status runtime publish through
   * the identical path.
   *
   * OWNERSHIP (R2-2): the PiTui branch's ONE atomic commit lives INSIDE
   * `TuiApp.commitDisplaySubject` (store patch + activity section + legacy
   * projection published together). Committing the patch here as well would
   * SPLIT that transaction into two publications (an observer would see the
   * child view beside the parent activity/presentation). So the surface only
   * supplies the store commit for a renderer that has no such chrome projection
   * — the TSP mount — keeping exactly ONE store update per commit on BOTH
   * branches.
   */
  const commitStatus = (
    patch: StatusPatch,
    legacyFacts: Partial<StatusData>,
    presentation: DisplaySubjectPresentation | undefined,
  ): void => {
    // TSP-7 PR-B: a commit that REPLACES the display subject must re-derive the
    // activity section in the SAME transaction — the surface is that section's
    // writer on this branch, so publishing a `view=child` patch beside the
    // parent's activity would be exactly the mixed snapshot the R2-2 atomicity
    // rule forbids (a child must never borrow the main run phase or its work
    // counts).
    let effective = patch
    if (app === undefined && display !== undefined && patch.view !== undefined) {
      const next = deriveForSubject(patch.view.subject, presentation?.todos?.length)
      if (next !== undefined) effective = { ...patch, activity: next }
    }
    if (app === undefined) status.update(effective)
    displaySeam().commitDisplaySubject(effective, legacyFacts, presentation)
  }

  /**
   * TSP-7 PR-B: derive the activity section for the display subject a commit is
   * about to publish, from the SAME mirror {@link publishTspActivity} reads. It
   * is scoped to the subject of THAT commit (never to the store's previous
   * subject), so a child keeps only the facts its own authority answers.
   *
   * RFL-003: the mirror's `todoCount`/`queuedCount` are MAIN-session facts (the
   * `commitStatusFacts({todos})` producers and the pending-input join belong to
   * the main subject). A child's todo count comes from the SAME commit's child
   * `presentation.todos` (the display-subject authority), and a child carries no
   * queue projection at all — never the parent's numbers.
   */
  type DisplaySubject = StatusSnapshot['view']['subject']
  const deriveForSubject = (
    subject: DisplaySubject,
    childTodoCount: number | undefined,
  ): ActivityStatus | undefined => {
    // `run-state`/`tasks` are MAIN-only (the builtins refuse a child subject), so
    // the run phase and the work counts are MAIN-only too: a child never shows
    // the parent's working/compaction/waiting state or its job/agent totals — it
    // keeps only the facts the child's own authority answers (the display
    // subject's todo list and its queued input).
    const isMain = subject.kind === 'main'
    if (subject.kind === 'side') {
      const running = subject.activity === 'running'
      return deriveActivityStatus(
        {
          working: running,
          compacting: subject.compacting === true,
          applyingCompaction: subject.applyingCompaction === true,
          approvalOpen: false,
          questionOpen: false,
        },
        running || subject.compacting === true || subject.applyingCompaction === true,
        {
          queuedCount: subject.queuedCount ?? 0,
          taskCount: 0,
          childAgentCount: 0,
          todoCount: childTodoCount ?? 0,
        },
      )
    }
    return deriveActivityStatus(
      {
        working: isMain && tspActivityFacts.working === true,
        compacting: isMain && tspActivityFacts.compactionPhase === 'summarizing',
        applyingCompaction: isMain && tspActivityFacts.compactionPhase === 'applying',
        approvalOpen: isMain && tspActivityFacts.approvalOpen === true,
        questionOpen: isMain && tspActivityFacts.questionOpen === true,
      },
      isMain && tspActivityFacts.busy === true,
      {
        queuedCount: isMain ? tspActivityFacts.queuedCount ?? 0 : 0,
        taskCount: isMain ? tspActivityFacts.taskCount ?? 0 : 0,
        childAgentCount: isMain ? tspActivityFacts.childAgentCount ?? 0 : 0,
        ...isMain && tspActivityFacts.taskTotalCount !== undefined
          ? { taskTotalCount: tspActivityFacts.taskTotalCount }
          : {},
        ...isMain && tspActivityFacts.childAgentTotalCount !== undefined
          ? { childAgentTotalCount: tspActivityFacts.childAgentTotalCount }
          : {},
        ...isMain && tspActivityFacts.failedTaskCount !== undefined
          ? { failedTaskCount: tspActivityFacts.failedTaskCount }
          : {},
        ...isMain && tspActivityFacts.questionAttention !== undefined
          ? { questionAttentionCount: tspActivityFacts.questionAttention }
          : {},
        ...isMain && tspActivityFacts.scheduledTaskCount !== undefined
          ? { scheduledTaskCount: tspActivityFacts.scheduledTaskCount }
          : {},
        todoCount: isMain ? tspActivityFacts.todoCount ?? 0 : childTodoCount ?? 0,
      },
    )
  }

  /**
   * TSP-7 PR-B: the ONE activity projection of the TSP branch — the surface's
   * single writer of `StatusStore.activity` on that branch.
   *
   * It reads only the mirrors above (facts the real owners already committed),
   * derives through the SHARED `deriveActivityStatus()` (never a second
   * precedence), and publishes through the SAME atomic display commit every
   * other status section uses.
   */
  const publishTspActivity = (): void => {
    if (app !== undefined || display === undefined || disposed || isCleanedUp()) return
    const current = status.snapshot()
    // RFL-003: while a CHILD is the display subject, the mirror's main-session
    // todo/queue facts must not touch the child's activity (a main `todo/write`
    // mid-view is not the child's fact). The child's own todo count is already
    // IN the committed activity section — carried there by the view-switch
    // commit from the child presentation — so a main-only fact change derives a
    // content-equal child section and publishes nothing.
    const subject = current.view.subject
    const next = deriveForSubject(
      subject,
      subject.kind === 'subagent' || subject.kind === 'side' ? current.activity.todoCount : undefined,
    )
    if (next === undefined) return
    if (plainSectionEqual(current.activity, next)) return
    commitStatus({ activity: next }, {}, undefined)
  }

  /**
   * TSP-7 PR-B: the SURFACE's own machine-activity mirror for the branch that
   * has no `TuiApp` (the PiTui app mints its own `activity` section inside
   * `commitDisplaySubject`, so this state must never be read there).
   *
   * It is a NARROW PROJECTION, never a second owner: every field is a fact an
   * existing authority already committed to this surface (the display seam's
   * `busy/working/compactionPhase` writers, the Task Center's GLOBAL summary,
   * the Question controller's parked count and its live foreground flows). No
   * Host read, no catalog walk and no clock lives here.
   *
   * Field PRESENCE is the write authority: an absent field keeps the last
   * committed value, so a title-only update can never clear `working`.
   */
  let tspActivityFacts: DisplayActivityFacts = {}

  /**
   * TSP-7 PR-B: register ONE partial activity fact and re-publish. Presence is
   * the write authority (a `false`/`'idle'` really ENDS the fact it names; an
   * absent field changes nothing), so an unrelated commit can never clear the
   * run phase or the work counts.
   */
  const commitActivityFacts = (facts: DisplayActivityFacts): void => {
    if (app !== undefined || display === undefined || disposed || isCleanedUp()) return
    tspActivityFacts = { ...tspActivityFacts, ...facts }
    publishTspActivity()
  }

  /**
   * PR3-A: the live display seam. Sub-owners that only commit display facts
   * read this; PiTui-only owners keep {@link mounted}.
   */
  const displaySeam = (): SurfaceDisplaySeam => {
    if (display === undefined) throw new Error('the surface is not mounted')
    return display
  }

  /**
   * PR3-B §3.1: the live composer projection. PiTui-only before the renderer
   * branches exist, but the read is renderer-neutral by contract: a TSP
   * renderer's composer is the same port shape.
   */
  const composerSeam = (): SubmissionComposerPort => {
    if (composerPort === undefined) throw new Error('the surface is not mounted')
    return composerPort
  }

  /**
   * The main-Agent presentation evidence fold (plan §4.3, R1 §5.3): the ONE
   * shared interval semantics (`domain/terminal-progress/interval.ts`) is
   * instantiated HERE as the DIRECT local-evidence instance. The Remote Host
   * plugin instantiates the same fold for its own authority — one classifier,
   * two instances, never two evolved copies.
   *
   * Presentation state only — never a second Agent lifecycle authority. The
   * interval scope uses exclusively the already-existing running latch and the
   * main identity stays the routing's `completionOwnerId` fence; the turn
   * evidence exists so the ONE settle commit can carry a PROVEN `done`/`error`
   * instead of guessing it from an idle status.
   */
  const interval = createTerminalProgressInterval(
    kind => options.diag?.warn('terminal progress: unknown turn/end reason', { kind }),
  )

  /**
   * The single commit: the fold ALREADY latched the logical evidence inside the
   * command that returned `progress`, so a synchronous re-entrant read from the
   * app write below sees the post-command state, never the pre-command one.
   * `undefined` = that command changed nothing (a repeated status, an already
   * idle interval), so no physical commit is attempted at all.
   */
  const commitMainAgentProgress = (progress: IntervalProgress | undefined): void => {
    if (progress === undefined) return
    app?.setTerminalProgress(progress.active, progress.outcome)
  }

  /**
   * The `agent/status` transition (plan §4.3): the fold owns the semantics — a
   * rising edge opens a fresh idle interval, a falling edge settles from the
   * matched turn/end evidence (an unmatched open turn has NO completion
   * evidence and settles `idle`), and a repeated status is inert (an idle
   * notification must never re-settle).
   */
  const setMainAgentProgress = (active: boolean): void => {
    commitMainAgentProgress(interval.status(active))
  }

  /**
   * Retire the running truth WITHOUT fabricating a settlement (owner rebind,
   * teardown): the PROVEN outcome is preserved, so a final disposal can keep a
   * retainable `done`/`error` record while a live `working` interval still
   * retires to `idle`.
   */
  const retireMainAgentProgress = (): void => {
    commitMainAgentProgress(interval.retire())
  }

  /**
   * Record one LIVE main-session `turn/start` (plan §4.3, §5.2): only inside the
   * current running interval, and it immediately invalidates any older closed
   * candidate. Events outside the interval (replay/hydration before the
   * running status) are ignored.
   */
  const observeMainTurnStart = (turn: number): void => {
    interval.turnStart(turn)
  }

  /**
   * Record one LIVE main-session `turn/end` (plan §4.3, §5.2): only inside the
   * current running interval and only when it closes the turn this interval
   * actually opened. An UNKNOWN reason kind is reported (through the fold's
   * injected reporter) and settles `idle` rather than being guessed.
   */
  const observeMainTurnEnd = (turn: number, reasonKind: string): void => {
    interval.turnEnd(turn, reasonKind)
  }

  /**
   * The Agent Context identity enrichment of the CURRENT display subject
   * (`agent-context-identity.ts`). Created by
   * {@link SurfaceRuntime.attachAgentContextIdentity}; it holds the only
   * pending title batch and drops it on a subject switch or teardown.
   */
  let agentContextIdentity: AgentContextIdentity | undefined

  // The Task Center / Job viewer owner (TS3 §34) holds the ONE
  // `TaskBrowserRuntime`, the browser/viewer state and the catalog refresh gate.
  // Question attention crosses as an injected read/subscription only (the
  // controller stays with its own owner below).
  const task = createTaskRuntime({
    mounted: () => mounted(),
    ...(options.companionRouter === undefined ? {} : { companionRouter: options.companionRouter }),
    ...(options.currentTheme === undefined ? {} : { currentTheme: options.currentTheme }),
    onJobViewerStateChange: open => hubCoordinator?.setJobViewerOpen(open),
    display: () => displaySeam(),
    // B3-A1: the Task Center presentation sink is read LATE because this owner
    // is constructed before the renderer mount transfers the terminal. The
    // normal product always presents through a mounted sink; a read before
    // the mount is a wiring failure, not a silent no-op.
    presentation: () => {
      if (taskPresentation === undefined) throw new Error('task presentation not mounted')
      return taskPresentation
    },
    isCleanedUp: () => isCleanedUp(),
    // TSP-7 PR-B: the Task Center's read-only projection onto the surface's
    // activity status. `commitActivityFacts` is defined above this owner, so
    // this is a plain forward reference in the same closure, never a second
    // writer: the surface stays the ONE `StatusStore.activity` publisher.
    publishActivity: facts => commitActivityFacts(facts),
    // The GLOBAL descendant catalog rows moved: re-resolve the CURRENT
    // Agent Context names from those exact rows (never a second roster).
    onCatalogCommitted: () => agentContextIdentity?.catalogChanged(),
    attention: {
      rows: () => interaction.attentionRows(),
      reconcile: () => interaction.controller()?.reconcile(),
      publish: () => interaction.publishAttention(),
      reopen: (sessionId, callId) => interaction.controller()?.reopen(sessionId, callId) ?? false,
    },
  })

  /**
   * Whether the STARTED surface owns a renderer mount (the TSP branch) rather
   * than the default process TuiApp (F13). Set by `start()` BEFORE the
   * interaction owner is attached; the new admission/presentation currentness
   * policy is authorized for that branch only.
   */
  let rendererOwnedPresentation = false

  // The approval/question presentation owner (TS3 §35) holds the ONE
  // `QuestionSurfaceController` plus its attention subscription. The attention
  // publication stays a PRESENTATION-only refresh: the count goes to the
  // renderer's own presenter (the PiTui app chrome or the TSP dock line) and
  // the Task Center (commit 7 moves the latter into its own owner).
  // PR3-B §3.2: the modal presentation arrives through the narrow presenter
  // projection — the PiTui adapter over the mounted app, or a renderer's own
  // presenter. No owner reads a PiTui-only chrome member on the TSP branch.
  const interaction = createInteractionRuntime({
    presenter: () => presenterSeam(),
    livePresenter: () => interactionPresenter,
    display: () => displaySeam(),
    // The committed Session authority (split Client) or the routed display
    // subject (Direct/TSP legacy). When the split authority is supplied it is
    // the ONLY Session identity this owner reads — a missing committed subject
    // is a real "no session" fact, never a fallback to a stale routed id.
    // (`undefined` authority = Direct/headless legacy: the routed subject.)
    currentSessionId: () => options.committedSessionId === undefined
      ? routingSource?.currentSessionId()
      : options.committedSessionId?.(),
    ...(options.archiveEligibility === undefined ? {} : { archiveEligibility: options.archiveEligibility }),
    // ADMISSION/PRESENTATION currentness (B3 findings F10/F12/F13): the surface's
    // OWN authority — the Session it shows, plus a Session it is currently
    // OPENING (a tentative opening is not an owner replacement, so its request is
    // still admitted and keeps its flow). The renderer-OWNED presentation (the
    // TSP modal seat) keeps its original shown-Session authority; the split
    // Client's PiTUI branch uses the application's committed subject; Direct
    // (no committed-session authority supplied) keeps its unconditional
    // delegation semantics.
    isAdmissibleSession: sessionId => {
      // A renderer-OWNED presentation (the TSP modal seat) keeps its original
      // authority (the surface's shown Session plus a legal opening target).
      if (rendererOwnedPresentation) {
        return sessionId === routingSource?.currentSessionId() || openingJournal.isOpening(sessionId)
      }
      // The split Client's PiTUI branch narrows to the application's ONE
      // committed Session: a forwarded request whose own Session is not
      // committed yet is HELD, never painted over another Session's editor.
      // `null` means the authority IS installed and the surface is currently
      // SESSIONLESS: nothing is admissible (no fallback to the legacy `true`,
      // which would paint a foreign request over a sessionless editor).
      // `undefined` means no split authority was supplied at all (Direct,
      // headless fixtures): the pre-M5 unconditional delegation is kept.
      if (options.committedSessionId !== undefined) {
        const committedSessionId = options.committedSessionId?.()
        if (committedSessionId === undefined) return false
        return sessionId === committedSessionId || openingJournal.isOpening(sessionId)
      }
      return true
    },
    schedulePaint: () => schedulePaint(),
    diag: () => task.diag(),
    isCleanedUp: () => isCleanedUp(),
    onAttentionChanged: () => task.refreshAttentionRows(),
    // TSP-7 PR-B: this owner's modal/parked facts ride the surface's ONE
    // activity projection (the surface stays the `StatusStore` writer).
    publishActivity: facts => commitActivityFacts(facts),
  })

  // The application-level presentation event router (TS3 §36) owns the routing
  // decisions/fences and the routing-local compaction fold id; every target and
  // cross-owner effect arrives as an injected callback.
  const eventRouting = createEventRouting<Event>({
    source: () => routing(),
    mounted: () => displaySeam(),
    openingJournal,
    // The ordinary event-driven reconcile runs the WHOLE presentation pass, so a
    // presentation that stopped being admissible is retired by the same rule that
    // admitted it (F12) — never only at the next publication.
    reconcileQuestions: () => interaction.reconcilePresentation(),
    refreshAgents: () => task.refreshAgents(),
    refreshAgentRuntimeOnly: () => task.refreshAgentRuntimeOnly(),
    hasTaskChild: (childId) => task.hasTask(childId),
    feedCompletionStatus: (agentId, status) => notification.onAgentStatus(agentId, status),
    setMainAgentProgress: (active) => setMainAgentProgress(active),
    observeMainTurnStart: (turn) => observeMainTurnStart(turn),
    observeMainTurnEnd: (turn, reasonKind) => observeMainTurnEnd(turn, reasonKind),
    mainProgressAuthority: options.mainProgressAuthority,
    refreshPendingInput: () => refreshPendingInput(),
    schedulePaint: () => schedulePaint(),
    paintNow: () => paintNow(),
  })

  // ── A4-4/A4-8 presentation coordination (plan §13/§17) ──────────────────
  // The active-target SELECTION, the repaint SCHEDULING, the pending-input
  // presentation and the search/transcript presentation WIRING live here. The
  // runner-owned state instances (main/child folders, window controllers,
  // stats, streaming previews) arrive through the injected routing source; the
  // transcript/search/viewport ALGORITHMS stay in their own modules
  // (`domain/transcript/**`, `search-overlay.ts`).

  /** The main-vs-viewed-child presentation selection. */
  const viewedChildMounted = (): boolean => routing().viewedChildId() !== undefined
  const activeFolder = (): TranscriptFolder =>
    viewedChildMounted() ? routing().viewedChildFolder() : routing().mainFolder()
  const activeWindow = (): TranscriptWindowController =>
    viewedChildMounted() ? routing().viewedChild().window : routing().main().window
  const activeStreamingToolPreviews = (): readonly StreamingToolPreview[] => {
    // TSP has no application-level history window. Native Tern owns scroll;
    // a stale/virtual controller anchor must not hide the active turn's preview.
    if (!rendererOwnedPresentation && !activeWindow().isLatest()) return []
    return streamingToolPreviewSnapshot(
      viewedChildMounted() ? routing().viewedChild().previews : routing().main().previews,
    )
  }

  /**
   * PR2: the opaque per-source identity tokens handed to the display seam. One
   * bare object per projection source: the SAME fold always maps to the SAME
   * token, and the weak map lets a replaced fold's token be collected. This
   * deliberately does NOT give a renderer the mutable fold instance.
   */
  const projectionTokens = new WeakMap<object, object>()
  const projectionTokenFor = (source: object): object => {
    let token = projectionTokens.get(source)
    if (token === undefined) {
      token = {}
      projectionTokens.set(source, token)
    }
    return token
  }

  /**
   * PR2: capture the ACTIVE projection target — the selected subject AND the
   * exact source instances — at ONE synchronous instant, so a frame can never
   * mix one subject's messages with another subject's identity.
   */
  const captureProjectionTarget = (
    folder: TranscriptFolder,
    controller: TranscriptWindowController,
  ): ProjectionTarget => {
    const viewedChildId = routing().viewedChildId()
    return {
      folder,
      controller,
      subjectKind: viewedChildId === undefined ? 'main' : 'viewed-child',
      subjectId: viewedChildId ?? routing().currentSessionId(),
    }
  }

  /** Whether two captured projection targets are the SAME live selection in
   * all four identity parts (source instances + subject identity). */
  const sameProjectionTarget = (left: ProjectionTarget, right: ProjectionTarget): boolean =>
    left.folder === right.folder
    && left.controller === right.controller
    && left.subjectKind === right.subjectKind
    && left.subjectId === right.subjectId

  /**
   * T3-B1: the subject identity each issued source token was minted under, so
   * `current()`/`resolve()` compare the SUBJECT (kind + id), never the folder
   * token alone. Deliberately NOT the window controller: scrolling the window is
   * not a subject change and must never retire a live card.
   */
  const searchTokenSubjects = new WeakMap<object, { readonly subjectKind: 'main' | 'viewed-child'; readonly subjectId: string | undefined }>()

  /**
   * T3-B1: the officially committed search coverage, SCOPED to the source token
   * it was committed for.
   *
   * It is a READ PROJECTION of facts this surface already receives — the boot
   * `initialSearchCoverage`, the Remote generation reset and the acknowledged
   * official hydrate/refold outcomes — kept ONLY so the TSP semantic-search
   * binding can label its own snapshot. It is never inferred from a match
   * count, never widened by a client repaint, and it is not a second coverage
   * state machine: every write is the SAME commit the PiTui branch already
   * forwards through `setTranscriptSearchCoverage`.
   *
   * The `source` half is what keeps a Remote `hasMore` fact from being lent to a
   * DIFFERENT subject: a commit recorded against one token is only ever read
   * back for that same token, and a source with no commit of its own answers the
   * boot default.
   */
  let searchCoverage: { readonly source: object; readonly coverage: TranscriptSearchCoverage } | undefined

  /** The coverage of ONE source token: its own commit, else the boot default. */
  const coverageFor = (source: object): TranscriptSearchCoverage =>
    searchCoverage !== undefined && searchCoverage.source === source
      ? searchCoverage.coverage
      : options.initialSearchCoverage ?? 'loaded-history'

  /**
   * T3-B1: the ONE read-only semantic-search binding of this surface. Every
   * answer is derived at call time from the LIVE selected Folder and the
   * current projection target, so a snapshot can never outlive its subject.
   *
   * The refinement is forwarded only when the caller's source token is STILL
   * the current one; the Folder itself then validates the prefix/revision (the
   * same contract the PiTui search uses). Nothing here builds a corpus, a
   * token index or a second match cache.
   */
  const semanticSearchBinding: TspTranscriptSemanticSearchBinding = {
    snapshot(query, refinement) {
      // A released, hydrating or unmounted surface has no selected subject to
      // search: `undefined` is the truthful answer, never a stale result.
      if (disposed || isCleanedUp() || routingSource === undefined) return undefined
      const target = captureProjectionTarget(activeFolder(), activeWindow())
      const source = projectionTokenFor(target.folder)
      // A refinement belongs to a PREVIOUS round: it may only be applied when
      // it names this very source. A different token means the subject moved,
      // so the full scan runs (the Folder would reject the refinement anyway).
      const matches = refinement !== undefined && refinement.source === source
        ? target.folder.search(query, {
            previousQuery: refinement.previousQuery,
            previousMatches: refinement.previousMatches,
            revision: refinement.revision,
          })
        : target.folder.search(query)
      const revision = target.folder.searchRevision()
      // The Folder's own search can synchronously run plugin/transcript work; a
      // target that moved under it makes this snapshot a lie, so it is dropped
      // rather than relabelled with the new subject's identity.
      const current = captureProjectionTarget(activeFolder(), activeWindow())
      if (!sameProjectionTarget(target, current)) return undefined
      searchTokenSubjects.set(source, { subjectKind: target.subjectKind, subjectId: target.subjectId })
      return {
        source,
        subjectKind: target.subjectKind,
        subjectId: target.subjectId,
        revision,
        matches,
        coverage: coverageFor(source),
      }
    },
    resolve(source, match) {
      if (disposed || isCleanedUp() || routingSource === undefined) return undefined
      const target = captureProjectionTarget(activeFolder(), activeWindow())
      if (projectionTokenFor(target.folder) !== source) return undefined
      // The token must still name the subject it was minted under (kind + id);
      // the window controller is deliberately NOT part of this comparison.
      const minted = searchTokenSubjects.get(source)
      if (minted !== undefined
        && (minted.subjectKind !== target.subjectKind || minted.subjectId !== target.subjectId)) return undefined
      return target.folder.resolveSearchMatch(match)
    },
    current(source) {
      if (disposed || isCleanedUp() || routingSource === undefined) return false
      const target = captureProjectionTarget(activeFolder(), activeWindow())
      if (projectionTokenFor(target.folder) !== source) return false
      const minted = searchTokenSubjects.get(source)
      if (minted !== undefined
        && (minted.subjectKind !== target.subjectKind || minted.subjectId !== target.subjectId)) return false
      return true
    },
    revision(source) {
      if (disposed || isCleanedUp() || routingSource === undefined) return undefined
      const target = captureProjectionTarget(activeFolder(), activeWindow())
      if (projectionTokenFor(target.folder) !== source) return undefined
      const minted = searchTokenSubjects.get(source)
      if (minted !== undefined
        && (minted.subjectKind !== target.subjectKind || minted.subjectId !== target.subjectId)) return undefined
      return target.folder.searchRevision()
    },
  }

  /**
   * Delivered files (Delivered files PR1 / M2): the ONE read-only derivation
   * of the selected display subject's delivered Turns.
   *
   * It reuses the SAME active-target decision the repaint uses (the selected
   * Folder + subject identity), so it can never disagree with the transcript
   * on screen. `folder.messages()` is deliberately called WITHOUT a
   * `maxTurns`: the bounded display window is NOT the history, and a delivery
   * from an older Turn stays reachable. The call is on-demand only (an explicit
   * open of the browsing surface), never from a repaint or scroll path.
   */
  const deliveredFilesSnapshot = (): DeliveredFilesSnapshot | undefined => {
    if (disposed || isCleanedUp() || routingSource === undefined) return undefined
    const viewedChildId = routing().viewedChildId()
    const sessionId = viewedChildId ?? routing().currentSessionId()
    // No selected display subject: an empty overlay would lie about "this
    // session" and a parent fallback would show another subject's files.
    if (sessionId === undefined) return undefined
    const folder = viewedChildId === undefined ? routing().mainFolder() : routing().viewedChildFolder()
    const turns = deliveredTurnsOf(folder.messages())
    if (turns.length === 0) return undefined
    return {
      subjectKind: viewedChildId === undefined ? 'main' : 'viewed-child',
      sessionId,
      sourceIdentity: projectionTokenFor(folder),
      turns,
    }
  }

  /**
   * Delivered files currentness: the captured snapshot must still describe the
   * CURRENT display subject. The opaque projection token is part of the
   * comparison, so a Folder replaced under the same session id (cold rehydrate,
   * session commit, viewer switch) makes an older snapshot stale instead of
   * silently re-labelling its Turns.
   */
  const isDeliveredFilesSnapshotCurrent = (snapshot: DeliveredFilesSnapshot): boolean => {
    if (disposed || isCleanedUp() || routingSource === undefined) return false
    const current = captureProjectionTarget(activeFolder(), activeWindow())
    return current.subjectKind === snapshot.subjectKind
      && current.subjectId === snapshot.sessionId
      && projectionTokenFor(current.folder) === snapshot.sourceIdentity
  }

  /**
   * The ONE derived-publication memo: a performance cache only. The authority
   * is always the complete official log re-read through
   * {@link collectPublishedVisuals}; the memo invalidates on the exact Session
   * instance or its committed `seq`, so a resume, a cold rehydrate or a
   * viewer switch can never reuse a previous subject's facts.
   */
  /** One immutable publication index per exact Session revision. `byTurn` is
   * the display-only turn lookup so one repaint never scans the whole history
   * of published visuals or the whole historical activity map. */
  interface VisualPublicationIndex {
    readonly publications: readonly PublishedVisual[]
    readonly byTurn: ReadonlyMap<number, readonly PublishedVisual[]>
  }
  let visualSnapshotMemo: {
    readonly session: object
    readonly sessionId: string
    readonly seq: number
    readonly token: string
    readonly index: VisualPublicationIndex
  } | undefined
  /**
   * One STABLE `PublishedVisual` object per reference. When a committed
   * revision is re-derived, a publication whose display content is unchanged
   * keeps its previous object, so APPENDING a later figure never
   * re-allocates the earlier ones and the sidecar's element-identity
   * comparison keeps unrelated historical figure rows at their current
   * revision. The cached objects carry only durable fact content (no session
   * identity). Memory shape: after a subject/source switch the map is
   * cleared (see `publicationsOf`), so it holds at most the CURRENT
   * Session's published refs — the same entries the publication index
   * itself references (one shared object each, never a second copy of the
   * chart/SVG content) — the same order of magnitude as that Session's
   * in-memory event log.
   */
  const stablePublicationsByRef = new Map<string, { readonly publication: PublishedVisual; readonly token: string }>()
  /** One-shot guard for the post-commit successor repaint. A re-entrant
   * setTranscript handover is not allowed to recurse without bound; the next
   * application repaint owns any further switch. */
  let visualSuccessorRepaint = false
  /**
   * The display-content token of ONE publication. It covers exactly what a
   * figure card paints (ref, final chart fact / SVG credential and admission
   * width) and deliberately nothing else: the visual sidecar advances only
   * when this content changes, so an unrelated Session event (a plain `seq`
   * bump) must not re-materialize historical figure rows. The SVG source
   * bytes are covered by their digest.
   */
  const publicationContentToken = (publication: PublishedVisual): string => {
    const source = publication.source
    if (source.chart !== undefined) return `${publication.ref}\u0001${JSON.stringify(source.chart)}`
    const svg = source.svg
    return `${publication.ref}\u0001${svg === undefined ? '' : `${svg.title}\u0001${svg.description}\u0001${svg.digest}\u0001${svg.bytes}\u0001${String(source.svgAdmissionWidth)}`}\u0001${String(source.svgSource?.length ?? -1)}`
  }
  const publicationsOf = (snapshot: VisualEventSnapshot): VisualPublicationIndex => {
    const memo = visualSnapshotMemo
    // A subject/source switch retires the previous Session's stabilization
    // entries (see the `stablePublicationsByRef` memory shape).
    if (memo !== undefined
      && (memo.session !== snapshot.session || memo.sessionId !== snapshot.sessionId)) {
      stablePublicationsByRef.clear()
    }
    // O(1) fast path: the same Session object at the SAME committed seq has
    // already been fully derived, and an unchanged snapshot is the common
    // case for every non-transcript repaint. `seq` is ONLY a derivation
    // short-circuit here — it never re-enters the Assistant display stamp.
    if (memo !== undefined
      && memo.session === snapshot.session
      && memo.sessionId === snapshot.sessionId
      && memo.seq === snapshot.seq) return memo.index
    // Re-derive ONCE per committed revision, then stabilize element
    // identities BY REF (see `stablePublicationsByRef`).
    const publications = collectPublishedVisuals(snapshot.events).map(publication => {
      const token = publicationContentToken(publication)
      const known = stablePublicationsByRef.get(publication.ref)
      if (known !== undefined && known.token === token) return known.publication
      stablePublicationsByRef.set(publication.ref, { publication, token })
      return publication
    })
    const token = publications.map(publicationContentToken).join('\u0002')
    // A content-identical re-derivation (the common case: an unrelated
    // session event bumped the committed seq) keeps the SAME index object, so
    // no historical figure row ever re-materializes for it. The short-circuit
    // cursor MOVES to the current committed seq: the next repaint at the same
    // seq is O(1) again, never a second full derivation.
    if (memo !== undefined
      && memo.session === snapshot.session
      && memo.sessionId === snapshot.sessionId
      && memo.token === token) {
      visualSnapshotMemo = {
        session: snapshot.session,
        sessionId: snapshot.sessionId,
        seq: snapshot.seq,
        token: memo.token,
        index: memo.index,
      }
      return memo.index
    }
    const byTurn = new Map<number, PublishedVisual[]>()
    for (const publication of publications) {
      const existing = byTurn.get(publication.turn)
      if (existing === undefined) byTurn.set(publication.turn, [publication])
      else existing.push(publication)
    }
    const index: VisualPublicationIndex = { publications, byTurn }
    visualSnapshotMemo = {
      session: snapshot.session,
      sessionId: snapshot.sessionId,
      seq: snapshot.seq,
      token,
      index,
    }
    return index
  }

  /**
   * PR2: attach the proven visual projection to the EXACT eligible final
   * Assistant objects of the window being committed. The derivation uses the
   * captured target's exact subject and source token. Rows that are not the
   * qualified final have their old sidecar cleared explicitly. The selected
   * rows are returned so the caller can discard them if the synchronous
   * `setTranscript` handover changed the live target.
   */
  const applyVisualPresentations = (
    target: ProjectionTarget,
    messages: readonly TranscriptMessage[],
    activities: ReadonlyMap<number, TurnActivity>,
  ): readonly Extract<TranscriptMessage, { kind: 'assistant' }>[] => {
    const assistantRows = messages.filter(
      (message): message is Extract<TranscriptMessage, { kind: 'assistant' }> => message.kind === 'assistant',
    )
    const supply = options.visualEventSnapshotFor
    if (supply === undefined) {
      for (const message of assistantRows) clearAssistantVisualPresentation(message)
      return []
    }
    const snapshot = supply({ subjectKind: target.subjectKind, subjectId: target.subjectId })
    if (snapshot === undefined
      || (target.subjectId !== undefined && snapshot.sessionId !== target.subjectId)) {
      for (const message of assistantRows) clearAssistantVisualPresentation(message)
      return []
    }
    const publicationIndex = publicationsOf(snapshot)
    const sourceIdentity = projectionTokenFor(target.folder)
    // Only the CURRENT WINDOW's turns participate. The folder activity map is
    // the whole Session history; iterating it (or filtering the window once
    // per historical turn) made repaint cost grow with session age.
    const groupsByTurn = new Map<number, TranscriptMessage[]>()
    for (const message of messages) {
      const turn = transcriptTurnOf(message)
      if (turn === undefined) continue
      const group = groupsByTurn.get(turn)
      if (group === undefined) groupsByTurn.set(turn, [message])
      else group.push(message)
    }
    const selected = new Set<Extract<TranscriptMessage, { kind: 'assistant' }>>()
    for (const [turn, group] of groupsByTurn) {
      const activity = activities.get(turn)
      if (activity === undefined) continue
      const final = eligibleFinalAssistant(activity, group)
      if (final === undefined) continue
      const turnPublications = publicationIndex.byTurn.get(turn) ?? []
      if (turnPublications.length === 0) continue
      const message = final.message
      const key: VisualPresentationKey = {
        subjectKind: target.subjectKind,
        subjectId: target.subjectId,
        sourceIdentity,
        session: snapshot.session,
        sessionId: snapshot.sessionId,
        turn: message.turn,
        step: assistantStepOf(message),
        text: message.text,
        content: message.content,
        assistantRevision: assistantPresentationRevision(message),
      }
      setAssistantVisualPresentation(message, key, turnPublications)
      selected.add(message)
    }
    for (const message of assistantRows) {
      if (!selected.has(message)) clearAssistantVisualPresentation(message)
    }
    return [...selected]
  }

  // Coalesced repaint: streaming events fold into the folder immediately
  // (cheap) but the view rebuild flushes at most every REPAINT_FLUSH_MS, and
  // immediately on turn/end (`paintNow`).
  let repaintTimer: NodeJS.Timeout | undefined
  // Per-repaint search binding (perf plan S2 §5.2): assigned once the search
  // state below exists; undefined before that (and while no search is active
  // it returns undefined).
  let searchBindingForRepaint: (() => TranscriptSearchPresentation | undefined) | undefined

  /**
   * TSP-7 Welcome D: the display-only Welcome eligibility of ONE already
   * SELECTED projection, computed at the SAME instant the repaint picked its
   * subject so a frame can never pair one subject's fold with another's blank
   * read.
   *
   * The ONE blank authority is the injected read-only `SessionReader.blank`
   * port; `undefined` from it means the Host fact is unknown and is NEVER
   * inferred from the projection, the window or a running state. The fold's own
   * turn knowledge is the positive veto (a turn it has seen hides the Welcome),
   * and an empty fold is never proof of blankness on its own. The veto reads
   * BOTH turn facts because they answer different questions: the grouped index
   * covers turns that produced displayable cards, the activity map covers a
   * `turn/start` that has produced none yet.
   *
   * It answers `undefined` — the argument stays ABSENT — when this frame speaks
   * for no subject the Welcome question can be asked about: no injected
   * authority (an older/test composition), the PiTui branch (its WelcomeCard
   * stays app-owned and gains no Host read here), or a surface that has no
   * Session yet. The sessionless invitation is the application's OWN formal
   * commit (`setWelcomeIdle(true)`); it is never reverse-derived from an empty
   * `setTranscript`, and an empty projection must never HIDE what the app just
   * formally committed.
   */
  const welcomeEligibilityFor = (
    folder: TranscriptFolder,
    turnCount: number,
  ): DisplayWelcomeEligibility | undefined => {
    const readBlank = options.welcomeSessionBlank
    if (readBlank === undefined || app !== undefined) return undefined
    const viewedChildId = routing().viewedChildId()
    if (viewedChildId !== undefined) return 'hidden'
    const sessionId = routing().currentSessionId()
    if (sessionId === undefined || folder !== routing().mainFolder()) return undefined
    if (readBlank(sessionId) !== true) return 'hidden'
    // A turn the fold KNOWS began vetoes the empty state even while the
    // authority still claims blank. `groupedTurns` counts only turns that have
    // produced displayable cards, so a Remote summary whose snapshot has not
    // refreshed yet would otherwise keep the Welcome — and its live Resume
    // action — over a Session that already started. The `turn/start` alone is
    // the missing witness, and the fold records it as turn ACTIVITY.
    return turnCount === 0 && folder.turnActivities().size === 0 ? 'blank-session' : 'hidden'
  }

  /** Project one SELECTED target. The projection/geometry algorithms stay in
   *  `domain/transcript/**`; this is the repaint glue moved verbatim from the
   *  runner. */
  const repaintTarget = (
    folder: TranscriptFolder,
    controller: TranscriptWindowController,
    streamingToolPreviews: readonly StreamingToolPreview[],
    searchPresentation?: () => TranscriptSearchPresentation | undefined,
    onProjected?: () => void,
  ): void => {
    // The Welcome eligibility reuses THIS fold's complete turn index (the same
    // call the window already needs), never a second history scan.
    const groupedTurns = folder.groupedTurns()
    controller.setTurns(groupedTurns)
    const endTurn = controller.endTurn()
    const projection = rendererOwnedPresentation
      ? {
          messages: folder.messages(),
          firstTurn: undefined,
          lastTurn: undefined,
          hasOlder: false,
          hasNewer: false,
        }
      : folder.window({
          maxTurns: controller.windowTurns,
          ...(endTurn === undefined ? {} : { endTurn }),
        })
    const windowPresentation = rendererOwnedPresentation
      ? { mode: 'latest' as const, hasOlder: false, hasNewer: false }
      : {
          ...controller.state(),
          firstTurn: projection.firstTurn,
          lastTurn: projection.lastTurn,
          hasOlder: projection.hasOlder,
          hasNewer: projection.hasNewer,
        }
    onProjected?.()
    // Capture the subject identity and its source at ONE instant BEFORE the
    // commit; the visual sidecars are scoped to this exact selection.
    const needsTarget = options.visualEventSnapshotFor !== undefined
    const target = needsTarget ? captureProjectionTarget(folder, controller) : undefined
    const activities = folder.turnActivities()
    const visualRows = target === undefined
      ? []
      : applyVisualPresentations(target, projection.messages, activities)
    // The Agent Context identity of THIS captured subject (PiTui only):
    // resolve the frame's proven sender names synchronously BEFORE the commit,
    // so the very first painted relay/settled card already uses them, while a
    // later title/label landing rebuilds only the affected cards.
    if (agentContextIdentity !== undefined && app !== undefined) {
      const viewedChildId = routing().viewedChildId()
      agentContextIdentity.observe(projection.messages, {
        subjectKind: viewedChildId === undefined ? 'main' : 'viewed-child',
        subjectId: viewedChildId ?? routing().currentSessionId(),
        sourceIdentity: projectionTokenFor(folder),
      })
    }
    // The Welcome eligibility rides THIS selection: computed BEFORE the
    // commit, from the same instant as the subject/visual scoping.
    const welcomeEligibility = welcomeEligibilityFor(folder, groupedTurns.length)
    const side = options.sideTarget?.()
    const isActiveSide = side !== undefined && routing().viewedChildId() === side.sessionId
    let inheritedHistory: TranscriptInheritedHistoryFacts | undefined
    if (isActiveSide && folder.hasInheritedBoundary()) {
      const inheritedMessages = folder.inheritedMessages()
      const inheritedCount = inheritedMessages.size
      if (inheritedCount > 0 || side.hasMore) {
        const firstOwnTurn = folder.firstOwnTurn()
        inheritedHistory = {
          inheritedMessages,
          inheritedCount,
          hasUnloadedOlder: side.hasMore,
          ...(firstOwnTurn === undefined ? {} : { firstOwnTurn }),
          ...(side.parentTitle === undefined ? {} : { parentTitle: side.parentTitle }),
        }
      }
    }
    displaySeam().setTranscript(projection.messages, activities, windowPresentation, streamingToolPreviews, (searchPresentation ?? searchBindingForRepaint)?.(), projectionTokenFor(folder), welcomeEligibility, inheritedHistory)
    if (target === undefined) return
    // setTranscript can SYNCHRONOUSLY run plugin/modal callbacks that hand the
    // session to another owner. The pre-commit derivation is then stale: clear
    // the exact rows it selected and commit the successor target NOW, so the
    // old visual cannot remain painted until some later frame.
    if (!isCleanedUp()) {
      const current = captureProjectionTarget(activeFolder(), activeWindow())
      if (!sameProjectionTarget(target, current)) {
        for (const message of visualRows) clearAssistantVisualPresentation(message)
        if (visualRows.length > 0 && !visualSuccessorRepaint) {
          visualSuccessorRepaint = true
          try {
            repaintActive(searchPresentation, onProjected)
          } finally {
            visualSuccessorRepaint = false
          }
          return
        }
      }
    } else {
      for (const message of visualRows) clearAssistantVisualPresentation(message)
    }
  }
  /** Repaint the ACTIVE target (main or the mounted viewed child). */
  const repaintActive = (
    searchPresentation?: () => TranscriptSearchPresentation | undefined,
    onProjected?: () => void,
  ): void => {
    repaintTarget(activeFolder(), activeWindow(), activeStreamingToolPreviews(), searchPresentation, onProjected)
  }
  const paintNow = (): void => {
    if (repaintTimer !== undefined) {
      clearTimeout(repaintTimer)
      repaintTimer = undefined
    }
    repaintActive()
  }
  const schedulePaint = (): void => {
    if (repaintTimer !== undefined) return
    repaintTimer = setTimeout(() => {
      repaintTimer = undefined
      if (disposed || isCleanedUp()) return
      repaintActive()
    }, REPAINT_FLUSH_MS)
  }

  // ── A4-4 pending-input presentation (plan §13.2) ────────────────────────
  /**
   * Own pending input must become VISIBLE even when the reader deliberately
   * browsed away from the live tail (official Web: an appended user node /
   * steering node / submission echo forces `toBottom`). Ownership is
   * EXPLICIT here — only a client-LOCAL submission echo is own input, so an
   * authoritative steering occurrence from another client, or a background
   * `context` occurrence, never steals the viewport. Keys are tracked per
   * SUBJECT, so entering/leaving the child viewer neither re-fires nor
   * forgets the parent's own input.
   */
  const pendingOwnInputBySubject = new Map<string, ReadonlySet<string>>()
  /**
   * Read one coherent pending-input projection and publish it to the app in
   * a SINGLE atomic presentation update: authoritative `queued` rows plus
   * local queued echoes (queue pane), and the ONE ordered conversation-tail
   * lane — authoritative `steering` rows, local user echoes and authoritative
   * non-user `context` occurrences in the join's projection order. Context
   * occurrences have a non-user visual identity and never correlate with a
   * local echo; correlation is by request/rpc identity only — never text.
   */
  const refreshPendingInput = (): void => {
    if (isCleanedUp()) return
    const source = routing()
    const sessionId = source.pendingSubjectId()
    const pending = sessionId === undefined
      ? undefined
      : source.pendingSnapshot(sessionId)
    // The optimistic echoes are read from the injected submission-presentation
    // source (the official `pendingSubmissions` projection). The join below is
    // the single authoritative rule.
    const subjectEchoes = source.submissionEchoes(sessionId) ?? []
    const { queued, tail, running } = buildPendingPresentation({
      pending,
      submissions: subjectEchoes,
      hasDurableUserRpcId: rpcId => activeFolder().hasDurableUserRpcId(rpcId),
      textOf: source.queueTextOf,
    })
    // Ownership: only a local echo bound for the TRANSCRIPT lane
    // (steering/transcript) is own input that may take the viewport. A local
    // QUEUED echo lives in the queue pane (chrome), and an authoritative
    // `context` occurrence is background/injected input — neither may move
    // the viewport. The key set is derived from the echo set (not the visible
    // rows), so an authoritative rpc-correlated replacement — or the Host
    // claim that re-presents the echo before the durable message — never
    // counts as a second new own input.
    const subjectKey = sessionId ?? ''
    const ownLaneKeys = new Set(
      subjectEchoes.filter(echo => echo.placement !== 'queued').map(echo => echo.requestId),
    )
    const previousOwnKeys = pendingOwnInputBySubject.get(subjectKey)
    const hasNewOwnInput = previousOwnKeys === undefined
      ? ownLaneKeys.size > 0
      : [...ownLaneKeys].some(key => !previousOwnKeys.has(key))
    // Keep only NON-EMPTY subject entries: an interactive child subject has
    // no local echo (echoes are main-session-only), so retaining an empty Set
    // per visited child would grow this map for the life of the parent
    // session. A non-empty parent entry must survive viewer round trips so
    // its existing own input does not re-fire as "new".
    if (ownLaneKeys.size === 0) pendingOwnInputBySubject.delete(subjectKey)
    else pendingOwnInputBySubject.set(subjectKey, ownLaneKeys)
    if (hasNewOwnInput) {
      // The live tail may be outside the current virtual window (the reader
      // paged into history): move the subject's window back to latest BEFORE
      // presenting, so the local echo — and later its durable replacement —
      // are actually in the projection the viewport scrolls to.
      // A background `context` occurrence is NOT own input: it must never
      // trigger this branch, so a reader browsing history is never yanked
      // back to the live tail by background completion.
      const controller = activeWindow()
      if (!controller.isLatest()) {
        controller.latest()
        repaintTarget(activeFolder(), controller, activeStreamingToolPreviews(), searchBindingForRepaint)
      }
    }
    // PR3-A: the presentation commit is renderer-neutral (the seam). The
    // viewport scroll stays gated on NEW OWN INPUT exactly as before (a
    // background `context` occurrence or another client's steering must
    // never yank a reader out of history) and is PiTui-only chrome (the TSP
    // pane owns its scrolling).
    displaySeam().setPendingInputPresentation({ queued, tail, running })
    // TSP-7 PR-B: the queued-input COUNT is taken from THIS join — the ONE
    // authoritative pending-input presentation — so no second Queue/Inbox read
    // exists. Only the OFFICIAL queued rows count (a local-only optimistic
    // echo is filtered out), and `pending.running` is NOT the run phase: it is a
    // pending-input display state, never `working` (§8.4).
    commitActivityFacts({ queuedCount: queued.filter(item => item.local !== true).length })
    if (hasNewOwnInput) app?.scrollToBottom()
  }
  /** Clear the pending-input presentation + own-input memory (generation bump). */
  const resetPendingPresentation = (): void => {
    pendingOwnInputBySubject.clear()
    displaySeam().setPendingInputPresentation({ queued: [], tail: [], running: false })
    commitActivityFacts({ queuedCount: 0 })
  }

  // ── A4-8 search/transcript presentation wiring (plan §17) ───────────────
  // The match STATE lives here; the matching/index ALGORITHM stays in
  // transcript.ts (`folder.search`), and the overlay stepping/refresh POLICY
  // stays in search-overlay.ts. The runner owns the folder instances and
  // supplies them through the routing source.
  let searchMatches: TranscriptSearchMatch[] = []
  /** Raw semantic index of the navigation target's representative match. */
  let searchCurrent = -1
  let navigationTargets: FullFindNavigationTarget[] = []
  let navigationCurrent = -1
  const navigationQualifications = new Map<string, FullFindNavigationQualification>()
  /** Stable key of the match the mounted TuiApp last presented. A merged card
   * target may represent its group by the FIRST occurrence, while the explicit
   * jump that created it presented a LATER occurrence; identity checks and
   * subsequent qualification must use the match actually on screen. */
  /** Non-search structural epoch recorded with the cached qualifications. A
   * resize/theme/preset/disclosure/remeasure moves it; an ordinary jump does not. */
  let lastSearchQualificationEpoch = -1
  let presentedNavigationMatchKey: string | undefined
  let activeSearchScope: TranscriptSearchScope | undefined
  let activeSearchQuery = ''
  // Opt-in local wall-clock profiling of the Ctrl+F hot path (perf plan S1
  // §4.2). A no-op unless DSH_TUI_SEARCH_PROFILE=1.
  const searchProfiler: SearchProfile = createSearchProfiler(searchProfilingEnabled())
  // Query-refinement state (D1): the previous query's matches are reused
  // only when the new query PREFIX-extends the previous one on the SAME
  // folder with an UNCHANGED projection revision (the folder validates
  // both; the folder identity guard keeps a subagent viewer's matches
  // from ever being reused for the parent session or vice versa).
  let lastSearchQuery = ''
  let lastSearchRevision = 0
  let lastSearchFolder: TranscriptFolder | undefined
  /** The folder's search revision at the last COMMITTED projection epoch: the
   * same-window fast path is valid only while this still matches the live
   * folder (otherwise the projected bounds/objects are stale). */
  let searchBoundRevision = -1
  /** The unique representative card ids of the current result set, and the
   * published representative objects (weak-highlight scope). */
  let searchMatchRepresentativeIds: number[] = []
  let searchMatchMessages: ReadonlySet<TranscriptMessage> = new Set()
  const navigationMatchKey = (target: FullFindNavigationTarget | undefined): string | undefined =>
    target === undefined ? undefined : target.kind === 'occurrence' ? target.matchKey : transcriptSearchMatchKey(target.match)
  const publishNavigationTarget = (): void => {
    // The projection carries the raw result index; never re-scan 3k+ matches per
    // step just to recover an index the projection already knows.
    searchCurrent = navigationTargets[navigationCurrent]?.matchIndex ?? -1
  }
  const rebuildFullNavigationTargets = (
    folder: TranscriptFolder,
    previous: FullFindNavigationTarget | undefined,
    previousIndex: number,
    preferredMatchKey?: string,
  ): void => {
    navigationTargets = projectFullFindNavigationTargets(
      searchMatches,
      id => folder.searchRepresentativeMemberCount(id),
      navigationQualifications,
    )
    const preferredIndex = preferredMatchKey === undefined ? -1 : navigationTargets.findIndex(target =>
      target.kind === 'occurrence'
        ? target.matchKey === preferredMatchKey
        : target.groupedMatchKeys.includes(preferredMatchKey),
    )
    navigationCurrent = preferredIndex >= 0
      ? preferredIndex
      : recoverFullNavigationTargetIndex(previous, navigationTargets, previousIndex)
    publishNavigationTarget()
  }
  /** Expire cached grouping when the NON-search frame changed (resize, theme,
   * display preset, disclosure, content remeasure). The cache is disposable and
   * this runs once per structural epoch, never once per search step. */
  const invalidateStaleNavigationQualifications = (folder: TranscriptFolder): void => {
    const epoch = mounted().searchQualificationEpochForRuntime()
    if (epoch === lastSearchQualificationEpoch) return
    lastSearchQualificationEpoch = epoch
    navigationQualifications.clear()
    if (navigationTargets.length === 0) return
    const previous = navigationTargets[navigationCurrent]
    rebuildFullNavigationTargets(folder, previous, navigationCurrent)
    displaySeam().setSearchResult(navigationCurrent + 1, navigationTargets.length)
  }
  const sameMessageSet = (left: ReadonlySet<TranscriptMessage>, right: ReadonlySet<TranscriptMessage>): boolean => {
    if (left.size !== right.size) return false
    for (const message of left) if (!right.has(message)) return false
    return true
  }
  /** Re-resolve the representative ids against the CURRENT folder projection.
   * The published SET keeps its identity when the resolved cards are
   * unchanged, so a passive projection does not bump the presentation
   * revision for nothing. */
  const resolveSearchMatchMessages = (): ReadonlySet<TranscriptMessage> => {
    const folder = activeFolder()
    const next = new Set<TranscriptMessage>()
    if (lastSearchQuery !== '' && lastSearchFolder === folder) {
      for (const id of searchMatchRepresentativeIds) {
        const message = folder.resolveSearchMatch({ id, turn: 0, occurrence: 0, source: { kind: 'message' }, sourceOccurrence: 0 })
        if (message !== undefined) next.add(message)
      }
    }
    if (sameMessageSet(next, searchMatchMessages)) return searchMatchMessages
    // Mirror the authoritative published set so the NEXT resolution keeps
    // object identity when the cards are unchanged (a fresh Set every
    // repaint would bump the presentation revision and clear the Focus
    // live-height floors for nothing).
    searchMatchMessages = next
    return next
  }
  /** The current target resolved against the LIVE folder (stable match →
   * current card object). Undefined while no match is current. */
  const resolveSearchTarget = (): TranscriptSearchPresentationTarget | undefined => {
    if (lastSearchQuery === '' || searchCurrent < 0 || lastSearchFolder === undefined) return undefined
    const folder = activeFolder()
    if (folder !== lastSearchFolder) return undefined
    const match = searchMatches[searchCurrent]
    if (match === undefined) return undefined
    const message = folder.resolveSearchMatch(match)
    if (message === undefined) return undefined
    return { query: lastSearchQuery, match, message }
  }
  const refreshSearchMatchMessages = (): void => {
    const folder = activeFolder()
    const ids: number[] = []
    if (lastSearchQuery !== '' && lastSearchFolder === folder) {
      const seen = new Set<number>()
      for (const match of searchMatches) {
        if (seen.has(match.id)) continue
        seen.add(match.id)
        ids.push(match.id)
      }
    }
    searchMatchRepresentativeIds = ids
    // The stage lives HERE, next to the pass it measures: a duplicate
    // representative pass can never hide behind a single stage emission.
    searchProfiler.stage('search.resolve-representatives')
  }
  const resetSubjectStatus = (): void => {
    // TSP-7 PR-B: the ACTIVITY section is display-subject-scoped too (its
    // run phase, work counts and parked Questions belong to the subject that
    // produced them). On the TSP branch the surface is the section's writer, so
    // the outgoing subject's activity mirror is dropped HERE — before any later
    // refresh can re-sample it — and the new owner re-derives from its own
    // authorities. The PiTui branch keeps its own `commitDisplaySubject`
    // activity mint (R2-2): writing the section here as well would split that
    // transaction into two publications.
    if (app === undefined) tspActivityFacts = {}
    status.update({
      access: {},
      composition: {},
      collaboration: { plan: { effective: false } },
      ...(app === undefined ? { activity: deriveActivityStatus(
        { working: false, compacting: false, applyingCompaction: false, approvalOpen: false, questionOpen: false },
        false,
        { queuedCount: 0, taskCount: 0, childAgentCount: 0, todoCount: 0 },
      ) } : {}),
    })
  }

  const resetSearchPresentation = (options: {
    preserveCurrentReveal?: boolean
    rebuild?: boolean
    keepActiveScopeQuery?: boolean
  } = {}): void => {
    if (options.keepActiveScopeQuery !== true) {
      activeSearchScope = undefined
      activeSearchQuery = ''
    }
    app?.clearRenderedViewSearch({ rebuild: false })
    // Only a runner that actually holds search state needs to publish the
    // atomic clear: an unconditional empty commit would force a pointless
    // message-tree rebuild on every Ctrl+End in regular fullscreen use.
    const hadState = lastSearchQuery !== '' || searchMatches.length > 0 || navigationTargets.length > 0
      || searchMatchRepresentativeIds.length > 0 || searchMatchMessages.size > 0
    searchMatches = []
    searchCurrent = -1
    navigationTargets = []
    navigationCurrent = -1
    navigationQualifications.clear()
    lastSearchQualificationEpoch = -1
    presentedNavigationMatchKey = undefined
    lastSearchQuery = ''
    lastSearchRevision = 0
    lastSearchFolder = undefined
    searchMatchRepresentativeIds = []
    searchMatchMessages = new Set()
    searchBoundRevision = -1
    // ONE atomic commit: an empty representative set AND no target, so a
    // session/surface reset can never leave the old card bound as
    // the search highlight or keep a temporary reveal alive.
    if (hadState && app !== undefined) {
      app.finishTranscriptSearchPresentation(searchMatchMessages, options)
    }
  }
  // After EVERY projection commit, resolve the presentation for THAT epoch:
  // a passive live reflow replaces the representative card object, and the
  // reveal/highlight must follow the stable match without a second rebuild.
  // `grantReveal` stays false so a user collapse is never resurrected.
  searchBindingForRepaint = (): TranscriptSearchPresentation | undefined => {
    // Record the committed projection epoch even with no search active: the
    // first query after opening the overlay must be able to take the
    // same-window fast path against the projection the user is looking at.
    const folder = activeFolder()
    searchBoundRevision = folder.searchRevision()
    if (activeSearchScope === 'view') return undefined
    if (lastSearchQuery === '' || lastSearchFolder === undefined || folder !== lastSearchFolder) return undefined
    // A PASSIVE commit (a settlement, a read-group split) can replace the card a
    // stored match was resolved against: the old representative then no longer
    // contains the query, and binding it would highlight the wrong card until
    // the next explicit navigation. Re-run the same lightweight query and
    // re-derive the representative set BEFORE binding, so the highlight/target
    // always follows the occurrence (the refresh is inert when the revision did
    // not move).
    refreshSearchMatchesIfStale()
    refreshSearchMatchMessages()
    invalidateStaleNavigationQualifications(folder)
    const target = resolveSearchTarget()
    presentedNavigationMatchKey = target === undefined ? undefined : transcriptSearchMatchKey(target.match)
    return { matchMessages: resolveSearchMatchMessages(), target, grantReveal: false }
  }
  // PR D1 P1: while the search overlay is open the transcript keeps
  // changing (settlements, read-group reflow, new messages), so Next/Prev
  // must never jump with a stale candidate list or a stale turn. This
  // re-runs the SAME lightweight query when the active folder's
  // projection revision moved (or the folder itself changed), recovers the
  // previously current OCCURRENCE by its match key, and clamps the index.
  const refreshSearchMatchesIfStale = (): void => {
    const folder = activeFolder()
    const previous = navigationTargets[navigationCurrent]
    const previousIndex = navigationCurrent
    const refreshed = refreshedSearchState(
      { matches: searchMatches, current: searchCurrent, query: lastSearchQuery, revision: lastSearchRevision, folder: lastSearchFolder },
      folder,
    )
    if (!refreshed.changed) return
    searchMatches = refreshed.matches
    lastSearchRevision = refreshed.revision
    lastSearchFolder = folder
    navigationQualifications.clear()
    rebuildFullNavigationTargets(
      folder,
      previous,
      previousIndex,
      refreshed.matches[refreshed.current] === undefined
        ? undefined
        : transcriptSearchMatchKey(refreshed.matches[refreshed.current]!),
    )
    displaySeam().setSearchResult(navigationCurrent + 1, navigationTargets.length)
  }
  /** The search presentation for an EXPLICIT navigation: `grantReveal` so the
   * temporary reveal is (re-)granted, and the representative set / target
   * resolved against the live folder. */
  const navigationSearchPresentation = (match: TranscriptSearchMatch): TranscriptSearchPresentation => {
    const folder = activeFolder()
    const message = folder.resolveSearchMatch(match)
    return {
      matchMessages: resolveSearchMatchMessages(),
      ...(message === undefined ? {} : { target: { query: lastSearchQuery, match, message } }),
      grantReveal: true,
    }
  }
  /** Commit only the qualification the mounted TuiApp just proved for this
   * target. The projection remains disposable overlay state; semantic matches
   * and representative sets stay Folder-derived. */
  const commitCurrentNavigationQualification = (
    folder: TranscriptFolder,
    match: TranscriptSearchMatch,
  ): void => {
    const qualification = mounted().currentFullNavigationQualification()
    if (qualification === undefined) return
    const key = transcriptSearchMatchKey(match)
    if (qualification.semanticMatchKey !== key || qualification.representativeId !== match.id) return
    if (activeFolder() !== folder || lastSearchFolder !== folder || folder.searchRevision() !== lastSearchRevision) return
    const current = navigationTargets[navigationCurrent]
    const previousQualification = navigationQualifications.get(key)
    navigationQualifications.set(key, qualification)
    // An EXACT occurrence stays an occurrence: its grouping shape cannot change,
    // so the O(matches) target projection does not need to run per step.
    if (current?.kind === 'occurrence'
      && qualification.verdict === 'exact' && qualification.groupScope === 'occurrence') {
      displaySeam().setSearchResult(navigationCurrent + 1, navigationTargets.length)
      return
    }
    // Re-projection is only needed when this target's grouping can actually
    // change (first card qualification or a changed verdict/scope).
    if (previousQualification !== undefined
      && previousQualification.verdict === qualification.verdict
      && previousQualification.groupScope === qualification.groupScope) {
      displaySeam().setSearchResult(navigationCurrent + 1, navigationTargets.length)
      return
    }
    const previousIndex = navigationCurrent
    rebuildFullNavigationTargets(folder, current, previousIndex, key)
    displaySeam().setSearchResult(navigationCurrent + 1, navigationTargets.length)
  }

  /** Re-qualify the CURRENT target from the live TuiApp frame. Called before
   * every explicit step so a disclosure/theme/resize change (which rebuilds the
   * frame without necessarily changing the folder revision) cannot keep a stale
   * card grouping. The projection changes, never the semantic corpus. */
  const syncCurrentNavigationQualification = (folder: TranscriptFolder): void => {
    const current = navigationTargets[navigationCurrent]
    if (current === undefined) return
    if (lastSearchFolder !== folder || lastSearchRevision !== folder.searchRevision()) return
    const presentedKey = presentedNavigationMatchKey
    if (presentedKey === undefined) return
    const qualification = mounted().currentFullNavigationQualification()
    if (qualification === undefined) return
    if (qualification.semanticMatchKey !== presentedKey || qualification.representativeId !== current.match.id) return
    const previous = navigationQualifications.get(presentedKey)
    // The presentation revision moves on every jump; only a verdict/scope
    // change can change the grouping, so never re-project for the epoch alone.
    if (previous !== undefined
      && previous.verdict === qualification.verdict
      && previous.groupScope === qualification.groupScope) return
    navigationQualifications.set(presentedKey, qualification)
    const previousIndex = navigationCurrent
    rebuildFullNavigationTargets(folder, current, previousIndex, presentedKey)
    displaySeam().setSearchResult(navigationCurrent + 1, navigationTargets.length)
  }
  const jumpToSearchMatch = (): void => {
    // Refresh before resolving the projected target. Full target count may
    // differ from the Folder's raw occurrence count, but raw match identity is
    // the only authority used to resolve the visible representative.
    refreshSearchMatchesIfStale()
    refreshSearchMatchMessages()
    invalidateStaleNavigationQualifications(activeFolder())
    const navigationTarget = navigationTargets[navigationCurrent]
    const match = navigationTarget?.match
    if (match === undefined) {
      // Publish the current (empty) representative set AND the cleared target
      // in ONE atomic commit. A bare setTranscriptSearchTarget(undefined)
      // would carry the PREVIOUS published set, leaving the presentation's
      // representative half stale until the search closes.
      const presentation: TranscriptSearchPresentation = {
        matchMessages: resolveSearchMatchMessages(),
        target: undefined,
        grantReveal: false,
      }
      searchProfiler.stage('search.presentation-commit')
      // The setter reports whether it actually committed: a repeat no-match
      // step (same empty set, target already cleared) is a no-op and MUST NOT
      // be reported as a rebuild.
      if (mounted().setTranscriptSearchPresentation(presentation)) searchProfiler.stage('search.rebuild')
      presentedNavigationMatchKey = undefined
      displaySeam().setSearchResult(0, 0)
      return
    }
    const folder = activeFolder()
    const controller = activeWindow()
    // Same-window fast path (perf plan S2 §5.4): the match is already inside
    // the projected bounds AND the projection is the live epoch, so bind the
    // new presentation to it directly — one rebuild, no re-window, no
    // remeasure. The bounds come from the CURRENT projected window, never
    // from the controller mode alone.
    const expandedInherited = folder.isInheritedSearchMatch(match)
      && mounted().revealInheritedHistoryForSearch()
    const snapshot = controller.snapshot()
    const turnInCurrentWindow = snapshot.firstTurn !== undefined
      && snapshot.lastTurn !== undefined
      && match.turn >= snapshot.firstTurn && match.turn <= snapshot.lastTurn
    const canUseFastPath = !expandedInherited
      && lastSearchFolder === folder
      && searchBoundRevision === folder.searchRevision()
      && turnInCurrentWindow
    if (canUseFastPath) {
      const presentation = navigationSearchPresentation(match)
      searchProfiler.stage('search.presentation-commit')
      if (mounted().setTranscriptSearchPresentation(presentation)) searchProfiler.stage('search.rebuild')
      mounted().scrollToSearchTarget()
      searchProfiler.stage('search.scroll')
      presentedNavigationMatchKey = transcriptSearchMatchKey(match)
      commitCurrentNavigationQualification(folder, match)
      displaySeam().setSearchResult(navigationCurrent + 1, navigationTargets.length)
      return
    }
    // A match already inside the current window needs no history anchor — in
    // particular an inherited match expanded above, or a first/reopened search
    // whose bound revision is still stale, must keep the full latest window.
    if (!turnInCurrentWindow) controller.anchorAt(match.turn)
    // Anchored/off-window: ONE fold snapshot (plan §19) — the message window
    // and the activities come from the same folder call. Order is the
    // contract (plan §22): anchor the window FIRST, then repaint with the
    // presentation bound to THAT projection epoch (the target/weak-match
    // objects are in place before the single rebuild), and only THEN anchor
    // the exact rendered occurrence.
    repaintTarget(
      folder,
      controller,
      activeStreamingToolPreviews(),
      () => {
        const presentation = navigationSearchPresentation(match)
        searchProfiler.stage('search.presentation-commit')
        return presentation
      },
      () => searchProfiler.stage('search.window'),
    )
    searchProfiler.stage('search.rebuild')
    searchBoundRevision = folder.searchRevision()
    mounted().scrollToSearchTarget()
    searchProfiler.stage('search.scroll')
    presentedNavigationMatchKey = transcriptSearchMatchKey(match)
    commitCurrentNavigationQualification(folder, match)
    displaySeam().setSearchResult(navigationCurrent + 1, navigationTargets.length)
  }

  // Virtual history boundaries preserve the rendered overlap anchor;
  // paging changes only the presentation window, never the fold.
  const pageOlderBlockedByInheritedFold = (folder: TranscriptFolder, controller: TranscriptWindowController): boolean => {
    if (app?.isInheritedHistoryFoldedActive() !== true) return false
    const firstOwnTurn = folder.firstOwnTurn()
    if (firstOwnTurn === undefined) return true
    const firstVisibleTurn = controller.snapshot().firstTurn
    return firstVisibleTurn === undefined || firstVisibleTurn <= firstOwnTurn
  }
  const turnOlderBlockedByInheritedFold = (folder: TranscriptFolder, controller: TranscriptWindowController): boolean => {
    if (app?.isInheritedHistoryFoldedActive() !== true) return false
    const firstOwnTurn = folder.firstOwnTurn()
    if (firstOwnTurn === undefined) return true
    const lastVisibleTurn = controller.snapshot().lastTurn
    return lastVisibleTurn === undefined || lastVisibleTurn <= firstOwnTurn
  }
  const transcriptMoveOlder = (): boolean => {
    const controller = activeWindow()
    if (pageOlderBlockedByInheritedFold(activeFolder(), controller)) return false
    // M3-4 PR2: a bounded reader window (Remote) may still have OFFICIAL
    // older history (`hasMore`). When the virtual window reaches its loaded
    // floor, ask the routing source's extension seam to load one official
    // older page; the gesture is consumed and the repaint lands when the
    // page joins (web-parity `loadEarlier` behavior — never a sync lie).
    if (!controller.moveOlder()) {
      return routing().extendLoadedHistory()
    }
    // Perf: the movement is known to change the window BEFORE the expensive
    // anchor capture runs. The anchor belongs to the MOUNTED presentation, and
    // nothing has repainted yet, so this still captures the old projection.
    const live = mounted()
    const anchor = live.captureTranscriptViewportAnchor()
    repaintTarget(activeFolder(), controller, activeStreamingToolPreviews(), searchBindingForRepaint)
    // Preserve the old top edge at the same rendered row in the overlap.
    if (anchor === undefined) live.scrollToBottom({ disableFollow: true })
    else live.restoreTranscriptViewportAnchor(anchor, 'top')
    return true
  }
  // Ctrl+Up / Ctrl+Down in fullscreen: single-turn prompt navigation
  // over the virtual window (the fork's OSC 133 scan finds nothing in
  // DSH transcripts — the semantic turn list lives HERE).
  const transcriptTurnOlder = (): boolean => {
    const live = mounted()
    if (!live.isFullscreen()) return false
    const controller = activeWindow()
    if (turnOlderBlockedByInheritedFold(activeFolder(), controller)) return false
    if (!controller.turnOlder()) return false
    repaintTarget(activeFolder(), controller, activeStreamingToolPreviews(), searchBindingForRepaint)
    live.scrollToBottom({ disableFollow: true })
    return true
  }
  const transcriptTurnNewer = (): boolean => {
    const live = mounted()
    if (!live.isFullscreen()) return false
    const controller = activeWindow()
    if (!controller.turnNewer()) return false
    repaintTarget(activeFolder(), controller, activeStreamingToolPreviews(), searchBindingForRepaint)
    live.scrollToBottom({ disableFollow: true })
    return true
  }
  const transcriptMoveNewer = (): boolean => {
    const controller = activeWindow()
    if (!controller.moveNewer()) return false
    // Perf: capture the OLD mounted projection only after the movement is
    // known to be real (see transcriptMoveOlder).
    const live = mounted()
    const anchor = live.captureTranscriptViewportAnchor()
    repaintTarget(activeFolder(), controller, activeStreamingToolPreviews(), searchBindingForRepaint)
    if (controller.isLatest()) live.scrollToBottom()
    else if (anchor === undefined) live.scrollToTop({ disableFollow: true })
    else live.restoreTranscriptViewportAnchor(anchor, 'bottom')
    return true
  }
  const transcriptJumpLatest = (): boolean => {
    const live = mounted()
    // Ctrl+End is a fullscreen transcript action. In regular mode it must
    // fall through so the editor retains its own Ctrl+End behavior.
    if (!live.isFullscreen()) return false
    // Ctrl+End is a semantic reset, not merely a viewport scroll. With
    // search open, the explicit `jump-latest` close reason owns the reset
    // and latest projection so this path does not repaint twice.
    if (live.isSearching()) {
      live.closeTranscriptSearch('jump-latest')
      live.setSearchResult(0, 0)
      return true
    }
    resetSearchPresentation()
    live.setTranscriptSearchTarget(undefined)
    const controller = activeWindow()
    const changed = controller.latest()
    if (!changed && !live.isFullscreen()) return false
    repaintTarget(activeFolder(), controller, activeStreamingToolPreviews(), searchBindingForRepaint)
    live.scrollToBottom()
    live.setSearchResult(0, 0)
    return true
  }
  // Transcript search: matches run over the FULL folded transcript
  // (lightweight indexed projection — never a full materialization); each jump
  // re-windows the view so the matched turn is visible (older turns collapse
  // above it into the summary entry).
  const openSearch = (scope: TranscriptSearchScope): boolean => {
    if (app === undefined || disposed || activeSearchScope !== undefined) return false
    resetSearchPresentation({ preserveCurrentReveal: false, rebuild: false })
    activeSearchScope = scope
    activeSearchQuery = ''
    displaySeam().setSearchResult(0, 0)
    app.setSearchScope(scope)
    return true
  }
  const switchSearchScope = (scope: TranscriptSearchScope): void => {
    if (activeSearchScope === undefined || activeSearchScope === scope) return
    const query = activeSearchQuery
    activeSearchScope = scope
    resetSearchPresentation({ preserveCurrentReveal: false, rebuild: false, keepActiveScopeQuery: true })
    activeSearchScope = scope
    activeSearchQuery = query
    mounted().setSearchScope(scope)
    mounted().requestRender()
    displaySeam().setSearchResult(0, 0)
    if (scope === 'view') {
      if (query === '') {
        mounted().clearRenderedViewSearch({ rebuild: false })
        mounted().requestRender()
        return
      }
      const result = mounted().setRenderedViewSearchQuery(query)
      if (result.currentIndex < 0 || result.count === 0) displaySeam().setSearchResult(0, 0)
      return
    }
    if (query !== '') runSearchQuery(query)
    else mounted().requestRender()
  }
  const changeSearchQuery = (query: string): void => {
    if (activeSearchScope === undefined) return
    activeSearchQuery = query
    if (activeSearchScope === 'view') {
      if (query === '') {
        mounted().clearRenderedViewSearch({ rebuild: false })
        mounted().requestRender()
        return
      }
      mounted().setRenderedViewSearchQuery(query)
      return
    }
    runSearchQuery(query)
  }
  const runSearchQuery = (query: string): void => {
    if (activeSearchScope !== 'full') return
    activeSearchQuery = query
    searchProfiler.start()
    const folder = activeFolder()
    // Prefix refinement remains entirely Folder-owned and preserves every raw
    // semantic occurrence. The overlay projects temporary navigation units only
    // after the authoritative result list is complete.
    searchMatches = folder.search(query, lastSearchQuery !== '' && folder === lastSearchFolder
      ? { previousQuery: lastSearchQuery, previousMatches: searchMatches, revision: lastSearchRevision }
      : undefined)
    searchProfiler.stage('search.semantic')
    lastSearchQuery = query
    lastSearchRevision = folder.searchRevision()
    lastSearchFolder = folder
    navigationQualifications.clear()
    navigationTargets = projectFullFindNavigationTargets(
      searchMatches,
      id => folder.searchRepresentativeMemberCount(id),
    )
    navigationCurrent = navigationTargets.length > 0 ? 0 : -1
    publishNavigationTarget()
    lastSearchQualificationEpoch = mounted().searchQualificationEpochForRuntime()
    jumpToSearchMatch()
    searchProfiler.end()
  }
  const searchNext = (): void => {
    if (activeSearchScope === 'view') {
      mounted().stepRenderedViewSearch(1)
      return
    }
    if (activeSearchScope !== 'full') return
    searchProfiler.start()
    // The overlay can gain its FIRST targets while it stays open. The
    // pre-refresh index is the entry sentinel: Next must land on the FIRST
    // fresh target, Prev on the LAST, never one step past it.
    const previousCurrent = navigationCurrent
    refreshSearchMatchesIfStale()
    invalidateStaleNavigationQualifications(activeFolder())
    syncCurrentNavigationQualification(activeFolder())
    if (navigationTargets.length === 0) {
      jumpToSearchMatch()
      searchProfiler.end()
      return
    }
    const current = navigationTargets[navigationCurrent]
    const next = steppedFullNavigationTarget(previousCurrent, navigationCurrent, navigationTargets.length, 1)
    if (next === navigationCurrent && current?.kind === 'card') {
      // A single card target is already on screen: keep 1/1 without rebuilding,
      // but only when the presented match really belongs to this card.
      if (presentedNavigationMatchKey !== undefined && current.groupedMatchKeys.includes(presentedNavigationMatchKey)) {
        displaySeam().setSearchResult(navigationCurrent + 1, navigationTargets.length)
        searchProfiler.end()
        return
      }
    }
    navigationCurrent = next
    publishNavigationTarget()
    jumpToSearchMatch()
    searchProfiler.end()
  }
  const searchPrev = (): void => {
    if (activeSearchScope === 'view') {
      mounted().stepRenderedViewSearch(-1)
      return
    }
    if (activeSearchScope !== 'full') return
    searchProfiler.start()
    const previousCurrent = navigationCurrent
    refreshSearchMatchesIfStale()
    invalidateStaleNavigationQualifications(activeFolder())
    syncCurrentNavigationQualification(activeFolder())
    if (navigationTargets.length === 0) {
      jumpToSearchMatch()
      searchProfiler.end()
      return
    }
    const current = navigationTargets[navigationCurrent]
    const previous = steppedFullNavigationTarget(previousCurrent, navigationCurrent, navigationTargets.length, -1)
    if (previous === navigationCurrent && current?.kind === 'card') {
      if (presentedNavigationMatchKey !== undefined && current.groupedMatchKeys.includes(presentedNavigationMatchKey)) {
        displaySeam().setSearchResult(navigationCurrent + 1, navigationTargets.length)
        searchProfiler.end()
        return
      }
    }
    navigationCurrent = previous
    publishNavigationTarget()
    jumpToSearchMatch()
    searchProfiler.end()
  }
  const closeSearch = (reason: TranscriptSearchCloseReason): void => {
    const live = mounted()
    const scope = activeSearchScope
    const preserveFullReveal = reason === 'dismiss'
      && scope === 'full'
      && !live.isTemporarySearchReader()
    if (reason === 'dismiss') {
      const anchor = preserveFullReveal ? live.captureTranscriptViewportAnchor() : undefined
      resetSearchPresentation({ preserveCurrentReveal: preserveFullReveal })
      displaySeam().setSearchResult(0, 0)
      if (anchor !== undefined) live.restoreTranscriptViewportAnchor(anchor, 'top')
      return
    }
    if (reason === 'jump-latest') {
      // Clear the presentation in memory; the latest-window repaint below
      // commits both changes in the single required message-tree rebuild.
      resetSearchPresentation({ rebuild: false })
      const controller = activeWindow()
      controller.latest()
      repaintTarget(activeFolder(), controller, activeStreamingToolPreviews(), searchBindingForRepaint)
      live.scrollToBottom()
      return
    }
    // A physical surface swap owns the next projection. Clear the search
    // state without rebuilding the old screen or promoting its reveal.
    resetSearchPresentation({ rebuild: false })
  }

  const isScheduleOnlyTasksBadge = (): boolean => {
    const activity = status.snapshot().activity
    return activity.taskCount <= 0
      && activity.childAgentCount <= 0
      && (activity.failedTaskCount ?? 0) <= 0
      && (activity.questionAttentionCount ?? 0) <= 0
      && (activity.scheduledTaskCount ?? 0) > 0
  }

  const buildOptions = (deps: SurfaceMountDeps, imageLoader: ImageLoader, svgRasterLoader: SvgRasterLoader | undefined): TuiAppOptions => ({
    ...(deps.onTerminalOwnership === undefined ? {} : { onTerminalOwnership: deps.onTerminalOwnership }),
    ...(deps.restoreTerminalTitle === undefined ? {} : { restoreTerminalTitle: deps.restoreTerminalTitle }),
    // Ctrl+R input-history search: the runner owns the Host/search authority,
    // the surface owns the panel lifecycle.
    ...(deps.historySearchRead === undefined ? {} : { historySearchRead: deps.historySearchRead }),
    ...(deps.historySearchDiag === undefined ? {} : { historySearchDiag: deps.historySearchDiag }),
    ...(deps.historySeatFactory === undefined ? {} : { historySeatFactory: deps.historySeatFactory }),
    // Feature History PR2-A: the process recall memory forwarded to the PiTui
    // mount.
    ...(deps.inputRecall === undefined ? {} : { inputRecall: deps.inputRecall }),
    // The Session currentness bridge (Phase 3B / B3-B): the application
    // composition captured ONE scope authority pair for this open; the TUI
    // stores the pair and never re-derives a session identity.
    captureHistoryScope: deps.captureHistoryScope,
    // The transcript image surface (plan M8/M9): the durable loader plus the
    // dim fallback coloring. PR-C: the loader is the ONE instance of THIS
    // mount (constructed in `start()`), so the PiTui branch and the renderer
    // branch share one cache and one read authority.
    imageLoader,
    ...(svgRasterLoader === undefined ? {} : { svgRasterLoader }),
    imageScope: deps.imageScope,
    imageTheme: { fallbackColor: deps.imageFallbackColor },
    present: deps.present,
    workspaceRoot: deps.workspaceRoot,
    // The structural icon palette: read ONCE at startup from the persisted
    // document; runtime switches go through app.setIconStyle (the /settings
    // write path) — never a deep settings read per render.
    iconStyle: deps.iconStyle,
     initialSearchCoverage: options.initialSearchCoverage,
    extensionHost: extension.host(),
    // M0: the unified status projection store (the app projects its own
    // surface state into it; the runner derives the DSH-owned sections).
    statusStore: status,
    displayState: deps.displayState,
    // M5: a material width change refreshes the command surface (the runner
    // coalesces to its interval).
    onTerminalResize: deps.onTerminalResize,
    // Issue #7: the fullscreen drag selection and /copy are the SAME user copy
    // intent and share ONE clipboard policy owned by the runner.
    copySelection: deps.copySelection,
    deliveredFiles: deps.deliveredFiles,
    ...(deps.actionCards === undefined ? {} : { actionCards: deps.actionCards }),
    deliveredFilePreview: deps.deliveredFilePreview,
    onDeliveredFileDiagnostic: deps.reportDeliveredFileFailure,
    draftImageStoreForTest: deps.draftImageStoreForTest,
    draftFileStoreForTest: deps.draftFileStoreForTest,
    draftImagePreviewSource: deps.draftImagePreviewSource,
    draftImagePreviewLiveDraft: deps.draftImagePreviewLiveDraft,
    draftImagePreviewReserve: deps.draftImagePreviewReserve,
    draftImagePreviewUndo: deps.draftImagePreviewUndo,
    ...(deps.terminalPastedPath === undefined ? {} : { terminalPastedPath: deps.terminalPastedPath }),
    // Fullscreen OSC 8 link clicks + the Windows right-click paste.
    openExternalUrl: deps.openExternalUrl,
    readClipboardText: deps.readClipboardText,
    // M7/M9: the transcript/tool renderer + editor registries.
    renderers: extension.service()?.renderers,
    editorRegistry: extension.service()?.editors,
    // M6: non-capturing plugin keybindings. The resolver reads the service
    // LAZILY and normalizes through the InputRouter — a plugin binding
    // resolves against normalized keys only, never raw terminal data.
    pluginActionFor: (normalized) => extension.service()?.keybindings.actionFor(normalized),
    pluginActionIdFor: (normalized) => extension.service()?.keybindings.idFor(normalized),
    // Phase 2: the ADVANCED normalized input capture route (consulted after
    // the host's own capturing flows, before the editor and Stable keys).
    advancedInputRoute: (data) => extension.service()?._advancedInputRoute(data) ?? 'passed',
    // Phase 3: the UNSTABLE raw input route, consulted before terminal
    // protocol decoding; the emergency fail-safe is Host-recovery only.
    unstableInputRoute: (data, surfaceId) => extension.service()?._unstableInputRoute(data, surfaceId) ?? { action: 'pass' },
    unstableInputsLive: () => extension.service()?._unstableInputsLive() ?? false,
    unstableInputsRevision: () => extension.service()?._unstableInputsRevision() ?? 0,
    unstableFailSafeRelease: () => extension.service()?._unstableEmergencyRelease(),
    // PR2: the semantic Workflow card actions (member open / scoped agent
    // browse). A4-6 moved the handler into the surface owner (it reads the
    // browser's row-identity source); the closure only runs on a user click.
    onWorkflowAction: action => task.handleWorkflowAction(action),
    // B4-B: the on-demand Task Quick's typed selection route. The app calls
    // this AFTER the accessory has left Quick; the SAME TaskRuntime owner
    // resolves the row against its CURRENT global authority (the ONE open/
    // reopen path the Full browser uses — never a second registry).
    onQuickTaskSelect: value => hubCoordinator?.openQuickItem(value) === true || task.openQuickTaskItem(value),
    // Post-B4-B: Quick's distinct navigation action opens the same Full Task
    // Center owner as `/tasks`, without manufacturing a TaskPanelItem value.
    onQuickTaskOpenFull: () => task.openTasksBrowser('full'),
    onQuickTaskProbe: (mode, onSettled) => hubCoordinator?.probeQuickTerminals(mode, onSettled),
    onQuickTaskLeave: () => hubCoordinator?.clearQuickTerminals(),
    canProbeQuickTerminals: () => hubCoordinator?.canProbeQuickTerminals() === true,
    // PR3: the two first-party FULLSCREEN footer navigation entries. The
    // model entry is the SAME late-bound registered `/model` command body;
    // the tasks entry is the SAME Full Task Center owner `/tasks` uses.
    // `displaySeam().supportsTaskCenter` is the TaskRuntime's own reachability
    // truth (never a shadow capability), read at release time.
    onFooterModelOpen: () => options.openModelPicker?.('models'),
    footerModelAvailable: () => {
      if (options.openModelPicker === undefined || options.modelPickerAvailable?.() !== true) return false
      const viewing = options.viewerTarget?.()
      if (viewing !== undefined) {
        return viewing.mode === 'continuable' && viewing.access === 'interactive-direct-child'
      }
      const side = options.sideTarget?.()
      return side === undefined || side.current
    },
    onFooterTasksOpen: () => {
      if (isScheduleOnlyTasksBadge()) {
        options.openScheduleWorkspace?.()
        return
      }
      task.openTasksBrowser('full')
    },
    footerTasksAvailable: () => isScheduleOnlyTasksBadge()
      ? options.openScheduleWorkspace !== undefined && options.openScheduleWorkspaceAvailable?.() === true
      : displaySeam().supportsTaskCenter,
  })

  return {
    get app(): TuiApp {
      if (app === undefined) throw new Error('the surface is not mounted')
      return app
    },
    get composer(): SubmissionComposerPort {
      return composerSeam()
    },
    get modelPresentation() { return modelPresentation },
    get presetPresentation() { return presetPresentation },
    get webPresentation() { return webPresentation },
    get acpPresentation() { return acpPresentation },
    get sessionBrowserPresentation() { return sessionBrowserPresentation },
    get display(): SurfaceDisplaySeam {
      return displaySeam()
    },
    get exitChoice() { return exitChoiceSeam },
    whenRendererReleased: () => rendererRelease,
    status,
    openingJournal,
    setCompletionOwner(identity) {
      // Every completion-owner commit/reset retires the previous owner's pane
      // presentation BEFORE the controller resets (plan §4.3): the interval
      // evidence is reset, then a newly committed owner must prove `running`
      // through its own authoritative `agent/status` and never inherit the old
      // owner's `working` OR its retained `done`/`error`. The order is fixed:
      // evidence reset, controller owner, ONE atomic physical retire.
      const reset = interval.reset()
      notification.setCompletionOwner(identity)
      commitMainAgentProgress(reset)
    },
    setScheduledTaskCount(count) {
      if (app !== undefined) app.setScheduledTaskCount(count)
      else commitActivityFacts({ scheduledTaskCount: Math.max(0, Math.floor(count)) })
    },
    onAgentStatus(agentId, status) {
      notification.onAgentStatus(agentId, status)
    },
    applyRemoteMainProgress(fact, identity) {
      // The Remote Host already classified this fact with the shared fold: the
      // interval ADOPTS it (no local turn evidence is fabricated) and publishes
      // it through the one commit. The progress commit lands BEFORE the
      // completion feed, so a settled transition clears the busy state before
      // the controller may emit its toast (the same order as Direct).
      commitMainAgentProgress(interval.apply({ active: fact.running, outcome: fact.outcome }))
      if (fact.restart) {
        // A new lineage re-baselines the controller (the same rebind the Direct
        // owner commit performs), so its `seenRunning` cannot survive from an
        // interval this frame does not continue.
        notification.setCompletionOwner(identity)
        // The restart frame is NOT completion evidence when it is an opening
        // snapshot (plan §7.3); a real Host `update` IS the first edge of the new
        // lineage and feeds the controller after the reset.
        if (fact.kind === 'update') notification.onAgentStatus(identity, fact.running ? 'running' : 'idle')
        return
      }
      if (fact.kind === 'update') notification.onAgentStatus(identity, fact.running ? 'running' : 'idle')
    },
    failClosedRemoteProgress(identity) {
      // The Remote connection vanished: the interval adopts the conservative
      // idle truth (no local turn evidence), the completion controller is
      // re-baselined for this identity, and the mounted app commits the whole
      // fail-closed presentation atomically (main retired + background
      // suspended) so no `done`/`error` record flashes and no stale Task
      // Browser is torn down.
      interval.apply({ active: false, outcome: 'idle' })
      notification.setCompletionOwner(identity)
      app?.failClosedTerminalProgress()
    },
    retireCompletionOwner() {
      // Final surface teardown (plan §4.4): the notification owner is withdrawn
      // FIRST so a late status can never notify a dying surface, but the
      // proven terminal outcome SURVIVES — a live interval retires to `idle`
      // (a running Agent must not leave a working record), while a settled
      // `done`/`error` is kept for the mounted app's disposal to retain across
      // process exit. Only the interval EVIDENCE (open turn / candidate) is
      // discarded by the fold's `retire()`, because no further turn can settle.
      notification.setCompletionOwner(undefined)
      retireMainAgentProgress()
    },
    // Delivered files (PR1 / M2): the on-demand catalog of the CURRENT display
    // subject and the identity fence an already-open panel re-checks.
    deliveredFilesSnapshot,
    isDeliveredFilesSnapshotCurrent,
    setActionCardView(view, sessionId) {
      if (app === undefined || app.isDisposed()) return
      app.setActionCardView(view, sessionId)
    },
    resetActionCards() {
      if (app === undefined || app.isDisposed()) return
      app.resetActionCards()
    },
    /**
     * A4-4 (plan §13.1): the semantic derivation stays with the runner; the
     * commit coordination is surface-owned. The three parts are ONE atomic
     * display-subject commit (M3-5 PR1 §9.7).
     *
     * OWNERSHIP (R2-2): the PiTui branch's ONE atomic commit lives INSIDE
     * `TuiApp.commitDisplaySubject` (store patch + activity section + legacy
     * projection published together). Committing the patch here as well
     * would SPLIT that transaction into two publications (an observer would
     * see the child view beside the parent activity/presentation). So the
     * surface only supplies the store commit for a renderer that has no such
     * chrome projection — the TSP mount — keeping exactly ONE store update
     * per commit on BOTH branches.
     *
     * TSP-7 PR-B: it is a named closure (not only the interface member) so the
     * surface's own activity projection publishes through the SAME commit.
     */
    commitStatus(patch, legacyFacts, presentation) {
      commitStatus(patch, legacyFacts, presentation)
    },
    setNotificationMode(mode) {
      notification.setMode(mode)
    },
    setNotificationMethod(method) {
      notification.setMethod(method)
    },
    currentNotificationMode() {
      return notification.currentMode()
    },
    currentNotificationMethod() {
      return notification.currentMethod()
    },
    setTerminalProgressMode(mode) {
      app?.setTerminalProgressMode(parseTerminalProgressMode(mode))
    },
    handleTerminalFocus(focused) {
      notification.handleTerminalFocus(focused)
    },
    noteUserInput() {
      notification.noteUserInput()
    },
    enableFocusReporting() {
      notification.enableFocusReporting()
    },
    disableFocusReporting() {
      notification.disableFocusReporting()
    },
    attachExtensionHost(service) {
      extension.attachHost(service)
    },
    attachPluginManager(deps) {
      return pluginManager.attach(deps)
    },
    bindPluginKeybinds() {
      extension.bindPluginKeybinds()
    },
    attachSurfaceSeams(deps: SurfaceSeamDeps) {
      extension.attachSeams(deps)
    },
    attachTasks(source, deps) {
      task.attachTasks(source, deps)
    },
    attachSessionHub(deps) {
      if (disposed || app === undefined || hubCoordinator !== undefined) return
      const mountedApp = app
      const base = baseTaskPresentation ?? taskPresentation ?? pituiTaskCenterPresentation(mountedApp)
      hubCoordinator = createSessionHubCoordinator({
        presentation: pituiSessionHubPresentation(mountedApp),
        sidechat: deps.sidechat,
        sideSurface: deps.sideSurface,
        sessionArchiveAction: deps.sessionArchiveAction,
        workspaceArchive: deps.workspaceArchive,
        jobObservation: deps.jobObservation,
        ownership: {
          currentSessionId: () => deps.ownership.currentSessionId(),
          captureSubject: () => deps.ownership.captureSubject(),
          isSubjectCurrent: subject => subject !== undefined && deps.ownership.isSubjectCurrent(subject),
        },
        diag: deps.diag,
        isCleanedUp: () => isCleanedUp(),
        notify: (text, kind) => {
          if (disposed || isCleanedUp()) return
          displaySeam().notify(text, kind)
        },
        openTasksBrowser: () => task.openTasksBrowser('full'),
        sideToggleKeyHint: () => mountedApp.keybindingsManager().keyHint('app.side.toggle'),
        display: () => displaySeam(),
        ...(options.companionRouter === undefined ? {} : {
          canSplitSide: () => options.companionRouter!.canSplitRight('side'),
        }),
        ...(deps.terminal === undefined ? {} : { terminal: deps.terminal }),
        ...(deps.canSplitRight === undefined ? {} : { canSplitRight: deps.canSplitRight }),
        ...(deps.attachTerminal === undefined ? {} : { attachTerminal: deps.attachTerminal }),
      })
      taskPresentation = hubCoordinator.asTaskCenterPresentation(base)
      task.republishQuickProjection()
    },
    openSessionHub(initialTab) {
      if (hubCoordinator === undefined) {
        return { kind: 'error', text: 'Session Hub is unavailable in this renderer.' }
      }
      if (initialTab === 'side') return hubCoordinator.openSideList()
      return hubCoordinator.openTerminals()
    },
    attachAgentContextIdentity(source) {
      if (agentContextIdentity !== undefined) {
        throw new Error('the agent context identity enrichment is already attached')
      }
      // A headless composition without a diagnostics channel has no
      // never-swallow sink for an unclassified read failure; the cards keep
      // their truthfully short-id fallback instead of hiding an error.
      if (options.diag === undefined) return
      agentContextIdentity = createAgentContextIdentity({
        reader: source.sessionReader,
        catalogChildLabel: (childId) => {
          for (const row of task.globalRows()) {
            if (row.kind === 'subagent' && row.childId === childId) return row.label
          }
          return undefined
        },
        publish: (labels) => {
          if (app !== undefined) app.setContextSenderLabels(labels)
        },
        isCurrentSubject: (captured: AgentContextIdentitySubject) => {
          const viewedChildId = routing().viewedChildId()
          const folder = viewedChildId === undefined ? routing().mainFolder() : routing().viewedChildFolder()
          return captured.subjectKind === (viewedChildId === undefined ? 'main' : 'viewed-child')
            && captured.subjectId === (viewedChildId ?? routing().currentSessionId())
            && captured.sourceIdentity === projectionTokenFor(folder)
        },
        diag: options.diag,
        sessionId: () => routing().currentSessionId(),
        isCleanedUp: () => isCleanedUp(),
      })
    },
    refreshTasks() {
      hubCoordinator?.syncQuickSession()
      task.refreshTasks()
    },
    refreshAgents() {
      task.refreshAgents()
    },
    refreshAgentRuntimeOnly() {
      task.refreshAgentRuntimeOnly()
    },
    hasTask(childId) {
      return task.hasTask(childId)
    },
    resetTasks() {
      runSyncDisposalSteps('session hub reset and task reset', [
        () => { task.resetTasks() },
        () => { hubCoordinator?.resetSession() },
      ])
    },
    openTasksBrowser(viewMode, scope, header) {
      task.openTasksBrowser(viewMode, scope, header)
    },
    openJobView(jobId) {
      return task.openJobView(jobId)
    },
    attachInteraction(port, deps) {
      interaction.attach(port, deps)
    },
    reconcileInteractionPresentation() {
      interaction.reconcilePublishedPresentation()
    },
    hasReloadBlockingInteraction() {
      return interaction.hasReloadBlockingInput()
    },
    withdrawReplacedPresentation() {
      interaction.withdrawReplacedPresentation()
    },
    withdrawPresentationForNavigation() {
      interaction.withdrawPresentationForNavigation()
    },
    setNoAnswerNavigation(control) {
      // The control is meaningful only for the mounted PiTUI app; a TSP mount
      // has its own native modal seat and never reaches this entry.
      app?.setNoAnswerNavigation(control)
    },
    setEditorWorkspaceEntry(control) {
      // Same renderer mount ownership as the no-answer control above: the TSP
      // branch has no TuiApp, so the Host Editor gesture simply does not exist
      // there.
      app?.setEditorWorkspaceEntry(control)
    },
    retireStaleHistorySeat() {
      // The PiTui-only mounted app owns the optional seat; a TSP renderer mount
      // (no `app`) and a pre-mount/disposed surface are strict no-ops. The app's
      // own entry is state-only and non-throwing.
      if (app !== undefined) app.retireStaleHistorySeat()
    },
    retireStaleModelPicker() {
      // Same renderer/mount ownership as the History seat above: PiTui-only and
      // non-throwing, with the app owning the exact component close.
      if (app !== undefined) app.retireStaleModelPicker()
    },
    attachEventRouting(source) {
      routingSource = source
    },
    routeSessionEvent: (session, event) => eventRouting.routeSessionEvent(session, event),
    routeSubagentLifecycle: () => eventRouting.routeSubagentLifecycle(),
    routeAgentStatus: (agentId, status) => eventRouting.routeAgentStatus(agentId, status),
    routeProviderRefresh: () => eventRouting.routeProviderRefresh(),
    routeSettingsRefresh: (namespace) => eventRouting.routeSettingsRefresh(namespace),
    isCurrentAssistantAgent: (agent) => eventRouting.isCurrentAssistantAgent(agent),
    applyAssistantInput: (input) => eventRouting.applyAssistantInput(input),
    applyResumedCompaction: (id, active, phase, baselineWorking) =>
      eventRouting.applyResumedCompaction(id, active, phase, baselineWorking),
    refreshPendingInput,
    attachQueueManager(controller) {
      queueManager = controller
      // A controller installed AFTER the mount (tests/HMR) attaches to the
      // live PiTui presentation immediately; the TSP branch never has an app
      // here (its presentation is attached inside `start`).
      if (app !== undefined) app.attachQueueManager(controller)
    },
    attachWorktreeController(controller) {
      worktreeController = controller
      if (app !== undefined) app.attachWorktreeController(controller)
    },
    attachTimelineController(controller) {
      timelineController = controller
      if (app !== undefined) app.attachTimelineController(controller)
    },
    queuePresentationAvailable: () => queuePresentation !== undefined,
    resetPendingPresentation,
    schedulePaint,
    paintNow,
    repaint: () => paintNow(),
    resetSearchPresentation() {
      if (activeSearchScope !== undefined && app?.isSearching() === true) {
        app.closeTranscriptSearch('surface-change')
        return
      }
      resetSearchPresentation()
    },
    setTranscriptSearchCoverage: coverage => {
      // T3-B1: the SAME commit feeds the TSP semantic-search read projection,
      // SCOPED to the subject it was committed for. The PiTui branch
      // additionally forwards to its own app; the TSP branch has no app, so
      // without this line the renderer would have no authoritative coverage fact
      // at all.
      if (routingSource !== undefined) {
        const target = captureProjectionTarget(activeFolder(), activeWindow())
        searchCoverage = { source: projectionTokenFor(target.folder), coverage }
      }
      app?.setTranscriptSearchCoverage(coverage)
    },

    resetSubjectStatus,
    disposeJobEvents() {
      task.disposeJobEvents()
    },
    disposeJobObservation() {
      task.disposeJobObservation()
    },
    disposeTaskBrowser() {
      runSyncDisposalSteps('task browser disposal', [
        () => { hubCoordinator?.dispose() },
        () => { task.disposeTaskBrowser() },
      ])
    },
    start(deps) {
      if (disposed) throw new Error('the surface is already disposed')
      if (app !== undefined || display !== undefined) throw new Error('the surface is already mounted')
      // F13: only a renderer-OWNED presentation (the TSP mount) enables the new
      // admission/presentation currentness policy; the default PiTui branch keeps
      // its original delegation semantics. This is read by the interaction owner,
      // which is attached AFTER this call.
      rendererOwnedPresentation = deps.renderer !== undefined
      // PR-C: the ONE image loader of this mount. It is created HERE (the
      // single acquire point) and handed to the renderer branch as the mount
      // binding, so there is never a second loader, a second cache or a
      // second read authority in the application process.
      const imageLoader = new ImageLoader((ref, context) => deps.readImage(ref, context))
      mountedImageLoader = imageLoader
      // PR-D: the Client-local SVG raster cache of THIS mount. It is created
      // at the same single acquire point; TSP has its own native-SVG blob
      // path and never uses this PiTui-only derivative.
      const rasterLoader = isolatedSvgRasterSupported() ? new SvgRasterLoader(rasterizeSvg) : undefined
      svgRasterLoader = rasterLoader
      // PR3-A: the composition root already connected a non-PiTui renderer
      // (the experimental TSP mount). Mount it at the SAME position; no
      // TuiApp exists on this branch, so every PiTui-only owner below simply
      // never receives a mounted app (their entries are input-gated).
      if (deps.renderer !== undefined) {
        // PR4: the dock's draft projection. It reads the LIVE composer text and
        // the ONE preview source on every call — `composerPort` is assigned
        // from the mount result just below, so a read during the mount itself
        // answers `[]`, the truthful "no live composer yet" state. This closure
        // never stages, removes or uploads anything, and it names no second
        // store: the draft lifecycle stays with the application owner.
        const preview = deps.draftImagePreviewSource
        const draftImages = createSurfaceDraftImageProjection(() => composerPort, preview)
        // TSP-7 PR-A: the mount receives the READ-ONLY projection of the ONE
        // store (`status`), never the store itself — the surface stays the sole
        // writer and the renderer can only sample an already-committed snapshot.
        // TSP I-E: the History-search binding is the SAME official Remote
        // inputs the PiTui branch receives — the atomic currentness bridge, the
        // Host read, the seat factory and diagnostics. Nothing here constructs
        // a second source, reads a history file or re-derives a Session
        // identity; the renderer's seat consumes exactly this bundle.
        const mounted = deps.renderer.mount(
          { imageLoader, imageScope: deps.imageScope, draftImages },
          { snapshot: () => status.snapshot() },
          {
            captureScope: deps.captureHistoryScope,
            ...(deps.historySearchRead === undefined ? {} : { read: deps.historySearchRead }),
            ...(deps.historySearchDiag === undefined ? {} : { diag: deps.historySearchDiag }),
            ...(deps.historySeatFactory === undefined ? {} : { createRemoteSeat: deps.historySeatFactory }),
          },
          semanticSearchBinding,
          queueManager,
        )
        // TSP-7 PR-B: the TSP branch's seam is the renderer's own, wrapped by a
        // NARROW surface-side proxy over `commitStatusFacts` only. The proxy
        // registers the machine facts the surface's ONE activity projection needs
        // and then calls the renderer's own commit verbatim — the renderer keeps
        // every other member, and its capability getters stay DYNAMIC (a spread
        // such as `{ ...mounted.display }` would freeze `supportsTaskCenter`).
        //
        // This is the single narrow coordination point the plan asks for: no
        // second DSH event subscription, no Host read, and no second writer.
        display = tspActivityFactsProxy(mounted.display, commitActivityFacts)
        taskPresentation = mounted.taskPresentation
        composerPort = mounted.composer
        modelPresentation = mounted.modelPresentation
        presetPresentation = mounted.presetPresentation
        webPresentation = mounted.webPresentation
        acpPresentation = mounted.acpPresentation
        sessionBrowserPresentation = mounted.sessionBrowserPresentation
        interactionPresenter = mounted.interaction
        exitChoiceSeam = mounted.exitChoice
        attachQueuePresentation(mounted.queuePresentation)
        rendererDispose = mounted.dispose
        // TSP I-C: keep ONLY the mount's installer reference (no catalog, no
        // candidate state). A mount without a completion seat leaves this
        // unset, and the command layer reports the skipped install.
        rendererCommandCompletionsInstaller = mounted.installCommandCompletions
        // TSP I-D: the same installer-reference pattern for the ONE inline
        // attachment stager. A mount without an attachment plane leaves this
        // unset, and the forward below then installs NOTHING.
        rendererInlineAttachmentStagerInstaller = mounted.installInlineAttachmentStager
        // PR3-B §3.3: the input projection is constructed HERE (from the EXACT
        // already-built callbacks, preserving their receiver/signature) but
        // BOUND LATER, through `bindRendererInput()`. Binding at this instant
        // would replay the renderer's held keys BEFORE the composition root has
        // settled the renderer capability and registered the command catalog —
        // a held `!` line would then pass the shell admission and a held
        // `/exit` would classify against an empty catalog (the B2 review's F2).
        pendingInputBinding = {
          exit: () => deps.events.onExit(),
          cancel: () => deps.events.onCancel?.(),
          ...(deps.events.sessionActivity === undefined
            ? {}
            : { sessionActivity: () => deps.events.sessionActivity!() }),
          submit: (text, request) => deps.events.onSubmit(text, request),
          // PR2: the ONE synchronous admission shared with the application.
          // Absent wiring keeps the pre-PR2 (clear-first) TSP sequence.
          beginComposerSubmission: (text, request) =>
            deps.events.beginComposerSubmission?.(text, request) ?? 'legacy',
          // `onSteer` is optional on the events table (the capability is
          // guarded at construction): an absent one leaves the gesture a
          // committed no-op rather than a fabricated submission.
          steer: (text) => deps.events.onSteer?.(text),
          // PR4: the Ctrl+V media intent forwards to the ONE application
          // clipboard entry (`onClipboardPaste` is optional on the events
          // table, so an events object without it leaves the gesture a
          // committed no-op). The renderer never probes the OS clipboard.
          pasteMedia: () => deps.events.onClipboardPaste?.(),
          pastedPath: (receipt) => deps.events.onTerminalPastedPath?.(receipt),
          admitPastedPathDelivery: (text) => {
            if (deps.terminalPastedPath?.blocksDelivery(text) !== true) return true
            displaySeam().notify(PASTE_PENDING_NOTICE, 'info')
            return false
          },
          // TSP I-A: the recall-eligibility read, projected from the SAME
          // application policy PiTui's `rememberInput` consults. An events
          // table without the predicate accepts (the predicate is an
          // attachment/paste REFUSAL, and its absence means nothing to
          // refuse) — exactly the PiTui `?.(text) === false` shape.
          shouldRememberInput: (text) => deps.events.shouldRememberInput?.(text) !== false,
          noteUserInput: () => deps.events.onUserInput?.(),
          // PR3-B B3 (§3.8): the Alt+Q continued-Question read/reopen cross
          // through the SAME interaction owner. They are bound here but can
          // only run on a real user key AFTER `attachInteraction()`; with no
          // controller yet they read empty / answer `false` — never a
          // fabricated fallback form.
          listContinuedQuestions: () => interaction.attentionRows(),
          reopenContinuedQuestion: (sessionId, callId) =>
            interaction.controller()?.reopen(sessionId, callId) ?? false,
          // PR-C (TSP-7): the late-bound `/model` UI entry, forwarded verbatim
          // to the renderer. A composition that supplied no entry leaves a
          // loud placeholder: the renderer's composer buttons are the only
          // consumers, and a silent no-op would paint a dead control.
          openModelPicker: entry => {
            const open = options.openModelPicker
            if (open === undefined) throw new Error('the model picker command entry is not wired in this composition')
            open(entry)
          },
          // TSP-7 PR-G: the late-bound quick `/model` UI entry, forwarded
          // verbatim. Same loud-placeholder rule: an unwired composition must
          // not leave the combined composer control dead.
          openModelQuick: () => {
            const open = options.openModelQuick
            if (open === undefined) throw new Error('the model quick command entry is not wired in this composition')
            open()
          },
          modelPickerAvailable: () => options.modelPickerAvailable?.() ?? false,
          // TSP-7 PR-E: the late-bound Permission UI seam. The catalog read
          // returns empty when no owner is composed; the action refuses loudly
          // so a click on an unwired composition can never look like a write.
          permissionOptions: () => options.permissionUi?.options() ?? [],
          selectPermission: id => {
            const permissionUi = options.permissionUi
            if (permissionUi === undefined) throw new Error('permission UI owner is not composed')
            permissionUi.select(id)
          },
          // TSP-7 Welcome D: the late-bound `/sessions` UI entry, forwarded
          // verbatim. Same loud-placeholder rule as the model entries: an
          // unwired composition must not leave the Welcome action dead, and
          // availability answers the real business-entry fact (false before
          // the binding, never an optimistic true).
          openSessionBrowser: () => {
            const open = options.openSessionBrowser
            if (open === undefined) throw new Error('the session browser command entry is not wired in this composition')
            open()
          },
          sessionBrowserAvailable: () => options.sessionBrowserAvailable?.() ?? false,
          // Mouse PR4: the late-bound `/tasks` UI entry, forwarded verbatim.
          // Same loud-placeholder rule as the model/session entries: an
          // unwired composition must not leave the status segment's action
          // dead, and availability answers the real business-entry fact
          // (false before the binding, never an optimistic true).
          openTasksBrowserUi: () => {
            const open = options.openTasksBrowserUi
            if (open === undefined) throw new Error('the tasks browser command entry is not wired in this composition')
            open()
          },
          tasksBrowserUiAvailable: () => options.tasksBrowserUiAvailable?.() ?? false,
          // The TSP Workflow scoped entry owns no browser of its own: the
          // SAME TaskRuntime and Task Center decide from the current action.
          openWorkflowScopedAgents: action => task.handleWorkflowAction(action),
          workflowScopedAgentsAvailable: () => task.scopedBrowserAvailable()
            && displaySeam().supportsViewer === false,
        }
        inputBindTarget = mounted
        return
      }
      // A4-8 (plan §17): the transcript-navigation and Ctrl+R search
      // presentation callbacks are surface-owned wiring. The runner's input
      // contract arrives as `deps.events` and the surface overlays exactly the
      // presentation-target callbacks it owns.
      const events: TuiAppEvents = {
        ...deps.events,
        onTranscriptMoveOlder: () => transcriptMoveOlder(),
        onTranscriptTurnOlder: () => transcriptTurnOlder(),
        onTranscriptTurnNewer: () => transcriptTurnNewer(),
        onTranscriptMoveNewer: () => transcriptMoveNewer(),
        onTranscriptJumpLatest: () => transcriptJumpLatest(),
        onSearchOpen: scope => openSearch(scope),
        onSearchScope: scope => switchSearchScope(scope),
        onSearchQuery: query => changeSearchQuery(query),
        onSearchNext: () => searchNext(),
        onSearchPrev: () => searchPrev(),
        onSearchClose: reason => closeSearch(reason),
      }
      // The TUI is about to mount: the app takes over the terminal now, and
      // the same instance is what dispose() releases.
      //
      // A main-Agent `agent/status` observed BEFORE the mount (plan §8.2) is
      // handed INTO the construction (plan addendum §25): the FIRST terminal
      // acquisition already asserts the final state, instead of writing idle
      // and being corrected one write later (an idle -> working flash).
      // SAVE the constructed app BEFORE `start()`: a throw from start() after
      // the raw-mode/process-slot acquisition must still be reachable by the
      // surface teardown below (the previous single helper returned only a
      // successfully started app, so a partial start stranded the terminal).
      app = createProcessTui(events, {
        ...buildOptions(deps, imageLoader, rasterLoader),
        initialTerminalProgress: interval.snapshot().active,
        terminalProgressMode: parseTerminalProgressMode(options.terminalProgress),
        ...(options.onProgramStatus === undefined ? {} : { onProgramStatus: options.onProgramStatus }),
      })
      app.start()
      display = pituiDisplaySeam(app)
      exitChoiceSeam = pituiExitChoiceSeam(app)
      if (queueManager !== undefined) app.attachQueueManager(queueManager)
      if (worktreeController !== undefined) app.attachWorktreeController(worktreeController)
      if (timelineController !== undefined) app.attachTimelineController(timelineController)
      // B3-A1: the PiTui Task Center presentation sink is the ONE live app
      // itself, wrapped by the pure delegation adapter. It is installed
      // BEFORE the post-mount attention republish below, so that republish
      // reaches the real Quick window.
      baseTaskPresentation = pituiTaskCenterPresentation(app)
      taskPresentation = baseTaskPresentation
      // PR3-B §3.1/§3.2: the PiTui branch's projections are the ONE live app
      // itself (structural compatibility is the contract). The modal presenter
      // is the narrow DELEGATING adapter over it (PR3-B B3): the app has no
      // `withdrawPending`, whose PiTui owner stays the app's own disposal.
      composerPort = app
      interactionPresenter = pituiSurfaceInteractionPresenter(app)
      // B4-B: any Task Center commit that ran BEFORE this mount (a cold
      // parked-Question discovery can publish before the terminal exists)
      // hit an unmounted display seam and skipped the below-editor Quick
      // projection. The mount is the ONE point where the seam becomes live:
      // republish the presentation-only projections so a quiet session (no
      // later churn) still paints its badge + Quick window.
      task.refreshAttentionRows()
    },
    bindRendererInput() {
      const target = inputBindTarget
      const handlers = pendingInputBinding
      inputBindTarget = undefined
      pendingInputBinding = undefined
      if (target === undefined || handlers === undefined) return
      target.bindInput(handlers)
    },
    installTspCommandCompletions(installation) {
      // TSP I-C: one synchronous forward to the CURRENT mount's installer.
      // Absent (no renderer mounted, a renderer without a completion seat, or
      // already disposed) means NOTHING is installed — the command layer
      // reports the skipped install instead of keeping a second copy here.
      rendererCommandCompletionsInstaller?.(installation)
    },
    installTspInlineAttachmentStager(stager) {
      // TSP I-D: one synchronous forward, exactly like the catalog commit above.
      // Absent (no renderer mounted, a renderer without an attachment plane, or
      // already disposed) means NOTHING is installed; the mount, not this owner,
      // reports the fact.
      rendererInlineAttachmentStagerInstaller?.(stager)
    },
    disposePluginManager() {
      // Release the Plugin Manager install-event subscription at its original
      // EARLY position. This never cancels a Host install: only the official
      // cancel action does that.
      pluginManager.dispose()
    },
    dispose() {
      if (disposed) return
      disposed = true
      if (repaintTimer !== undefined) {
        clearTimeout(repaintTimer)
        repaintTimer = undefined
      }
      // PR3-A: retire the non-PiTui renderer's disposer slot (it is STARTED
      // below, after the interaction owner's logical cancellation); the seam
      // object itself stays readable so a late scheduled repaint after dispose
      // commits into the renderer's own dropped-frame path (the SDK surface is
      // closed) — the same contract the PiTui branch keeps via the
      // disposed-but-present TuiApp.
      const releaseRenderer = rendererDispose
      rendererDispose = undefined
      // TSP I-C: withdraw the catalog source BEFORE the renderer is released,
      // so no late catalog commit can reach a disposed mount (and nothing
      // survives into a remount, which mounts a NEW installer reference).
      rendererCommandCompletionsInstaller = undefined
      // M6 UX PR1: the choice seat dies with its mount; a late coordinator
      // update/close then finds no seat instead of painting into a dead app.
      exitChoiceSeam = undefined
      // TSP I-D: withdraw the stager installer with the mount it points at, so a
      // late registration can never reach a disposed mount and a remount binds
      // its OWN installer reference.
      rendererInlineAttachmentStagerInstaller = undefined
      modelPresentation = undefined
      presetPresentation = undefined
      webPresentation = undefined
      acpPresentation = undefined
      sessionBrowserPresentation = undefined
      if (queueManager !== undefined && queuePresentation !== undefined) {
        queueManager.detach(queuePresentation)
      }
      queuePresentation = undefined
      // A disposed surface never binds its renderer input afterwards.
      pendingInputBinding = undefined
      inputBindTarget = undefined
      // M3-6 PR3: the aggregate teardown is ONE ordered non-truncating batch
      // (the plan's frozen order) across the sub-owners. Each sub-owner retires
      // its own one-shot slots before its callbacks run, so a throwing
      // TuiApp/app-owned cleanup can never strand the question attachment, the
      // plugin keybinding sync, the theme-unload hook release or the extension
      // surface detach. The process slot is NOT released here — TuiApp remains
      // its sole owner.
      //
      // A PiTui final-dispose failure is NOT a batch failure: it becomes the
      // ONE renderer-release verdict (`whenRendererReleased`), so a sibling
      // synchronous cleanup failure can never be confused with a terminal that
      // is still owned.
      let pituiDisposeFailed = false
      let pituiDisposeFailure: unknown
      runSyncDisposalSteps('surface runtime disposal', [
        // Cancel the identity enrichment's pending title batch BEFORE the
        // mounted app dies: a late batch must never publish into a dying
        // renderer or relabel another subject.
        () => agentContextIdentity?.dispose(),
        // Retire the running truth BEFORE the mounted app dies, WITHOUT
        // fabricating a settlement: the proven outcome survives, so the app's
        // final disposal can retain a `done`/`error` OSC 7501 record while a
        // live interval still retires to `idle`. ProcessTerminal.stop() in
        // app.dispose() clears the OSC 9;4 indicator independently — this is
        // the surface-side semantic reset.
        () => retireMainAgentProgress(),
        // The question attachment first (its answer lookup is cleared before the
        // app dies), then the mounted app, then the extension surface resources
        // in the runner's original cleanup order. PR3-B B3: `interaction.dispose()`
        // itself retires the Question controller BEFORE withdrawing the
        // presenter's pending promises, so a teardown keeps the Host outcome
        // classification (ASK_ABORTED/ASK_CANCELLED) instead of manufacturing a
        // user cancellation.
        () => interaction.dispose(),
        () => hubCoordinator?.dispose(),
        () => {
          if (app === undefined) return
          // Capture, rather than rethrow into the synchronous aggregate: the
          // SAME failure is published as the renderer-release verdict below.
          // Adding it to both would double-report one error and let a real
          // synchronous sibling failure be confused with the tty verdict.
          try {
            app.dispose()
          } catch (error) {
            pituiDisposeFailed = true
            pituiDisposeFailure = error
          }
        },
        // PR-C/Image-6A (Owner-approved minimal scope extension): retire the
        // PiTui mount's ONE image loader. `clear()` bumps the global epoch and
        // drops raw/derived caches, recorded failures and every QUEUED preview
        // conversion, so a disposed surface can never START another native
        // decode; a running conversion's late settle is discarded by the same
        // epoch. This is a SEPARATE non-truncating step after `app.dispose()`:
        // a throwing app cleanup still reaches it. The condition keeps the TSP
        // branch's loader/renderer release semantics untouched.
        () => { if (app !== undefined) mountedImageLoader?.clear() },
        // PR-D: abort in-flight SVG raster children and drop the display
        // derivative cache after the app has stopped painting.
        () => svgRasterLoader?.dispose(),
        // PR3-B B3 (§3.3.3): the renderer/SDK release STARTS here — after the
        // interaction owner's synchronous logical cancellation (every queued and
        // active modal promise is settled) and after the PiTui app's own
        // disposal, and before the extension resources. Starting it earlier
        // would close the terminal under a question/approval whose promises had
        // not been withdrawn yet; the non-truncating batch still starts it even
        // when an earlier synchronous step threw. The promise is OWNED by this
        // surface and awaited by the exit/fatal/fiber orchestrations: it is
        // deliberately NOT caught here, because a renderer cleanup failure must
        // reach those callers' error aggregation instead of being swallowed.
        () => {
          // The ONE renderer-release promise. The TSP branch owns its own
          // disposer; the PiTui branch's FINAL app dispose is this verdict —
          // its synchronous throw becomes this promise's rejection so the
          // existing `surfaceReleased()`/`whenRendererReleased()` authority
          // never reports a terminal released by a half-torn-down app. An
          // unacquired renderer (no app, no TSP mount) still resolves.
          if (releaseRenderer !== undefined) {
            try {
              rendererRelease = releaseRenderer()
            } catch (error) {
              // A synchronous disposer throw is a release failure too, never
              // a successful renderer release.
              rendererRelease = Promise.reject(error)
            }
          } else {
            rendererRelease = pituiDisposeFailed ? Promise.reject(pituiDisposeFailure) : Promise.resolve()
          }
        },
        () => extension.dispose(),
      ])
    },
  }
}
