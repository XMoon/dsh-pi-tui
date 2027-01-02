/**
 * The dsh-pi-tui application core: the interactive surface over the pi-tui
 * framework. The terminal is injected so tests can drive a headless
 * virtual terminal (@xterm/headless) instead of a real TTY; the process
 * entry point (`createProcessTui`) supplies ProcessTerminal.
 *
 * Surface layout (regular mode): header (todo status), message transcript,
 * editor, footer status line. Fullscreen mode renders the same component
 * tree through TuiAltScreen's layout engine, where the transcript scrolls
 * inside the alt screen.
 *
 * KEYS ARE NOT HARD-CODED HERE: host shortcuts are semantic actions
 * (app.*) resolved through the user-orchestrable keymap (plan M0–M6). The
 * single source of truth for default keys is
 * src/tui/keybindings/definitions.ts; the effective map (user overrides
 * applied) is inspectable at runtime with `/keybindings`. Comments in this
 * file name keys only when the SEMANTICS are key-specific (e.g. the
 * Ctrl+C clear-draft behavior); every other mention is a shorthand for
 * the action and must never be relied on as the live binding.
 * @module @xmoon76/dsh-pi-tui/tui-app
 */

import {
  Box,
  Container,
  ScrollView,
  Text,
  TuiAltScreen,
  TuiMainScreen,
  VStack,
  getKeybindings,
  isKeyRelease,
  isKeyRepeat,
  matchesKey,
  parseKey,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  type Component,
  isFocusable,
  type OverlayHandle,
  type OverlayOptions,
  type SlashCommand,
  type Terminal,
  type ImageProtocol,
  type TuiInputListenerResult,
  type KeyId,
  type TuiMouseDispatchResult,
  dispatchMouseEvent,
} from '@xmoon76/pi-tui'
import { layoutSelectionRowsForText } from './tui/components/transcript/selection-provenance.ts'
import { claimProcessTuiSlot, releaseProcessTuiSlot } from './tui/process-slot.ts'
import { isTernTerminal } from './tui/terminal/tern.ts'
import {
  DEFAULT_TERMINAL_PROGRESS_MODE,
  type TerminalProgressMode,
  type TerminalProgressOutcome,
} from './domain/terminal-progress/settings.ts'
import { runSyncDisposalSteps, runSyncDisposalStepsWithPrimary } from './runtime/process/disposal.ts'
import { Frame, ResponsiveOverlayFrame, type ResponsiveOverlayGeometry, type RowBudgetAware } from './tui/components/frame.ts'
import type { ExitChoiceModel } from './app/surface/exit-choice.ts'
import type { ExitSessionActivity } from './domain/command/policy.ts'
import { DockQueue, type DockQueueModel } from './tui/queue/dock-queue.ts'
import type { QueueManagerController } from './app/queue/manager.ts'
import { DockWorktree, type DockWorktreeModel } from './tui/worktree/dock-worktree.ts'
import type { WorktreeController } from './app/worktree/controller.ts'
import type { TimelineController } from './app/timeline/controller.ts'
// The generic overlay frame now lives in the TUI component layer; the stable
// facade export stays here for existing consumers (TS4 plan §19).
export { Frame } from './tui/components/frame.ts'
import { WelcomeCard } from './tui/components/welcome-card.ts'
import {
  DeliveredFilesComponent,
  TranscriptGutterComponent,
  transcriptContentWidth,
} from './tui/components/transcript-leaves.ts'
// The stable transcript-leaf exports stay importable from this facade (TS4
// plan §24); the concrete owner is the TUI component layer.
export {
  BulletedComponent,
  ThinkingCompactComponent,
  TRANSCRIPT_RIGHT_GUTTER,
  TranscriptGutterComponent,
  UserBubbleComponent,
  transcriptContentWidth,
} from './tui/components/transcript-leaves.ts'
import {
  ApprovalSheetFrame,
  type ApprovalOutcome,
  type ApprovalPromptRequest,
} from './tui/panels/approval-dialog.ts'
// The approval request/outcome contract stays importable from this facade
// (TS4 plan §26); the approval LIFECYCLE is owned by
// `tui/interaction/approval-runtime.ts` (TS5 §8.3) and the presentation by
// `tui/panels/approval-dialog.ts` (Phase 3C / C1-B).
export {
  type ApprovalOutcome,
  type ApprovalPromptRequest,
} from './tui/panels/approval-dialog.ts'
import type { DeliveredFilesSnapshot } from './domain/deliverables/catalog.ts'
import { DraftImagePreview, DRAFT_PREVIEW_COMPACT_WIDTH, DRAFT_PREVIEW_MAX_ROWS, type DraftPreviewRemoveHit } from './tui/components/media/draft-image-preview.ts'
import { selectDraftImageOccurrences, type DraftImageOccurrence } from './client/media/image/placeholder.ts'
import {
  currentPalette,
  editorTheme,
  hexPaint,
  setTheme,
} from './tui/theme/runtime.ts'
import { darkColors, lightColors, type ColorPalette } from './domain/display/theme.ts'
import { detectThemeFromColorFgBg, themeOptOut } from './client/theme/environment.ts'
import { DISABLE_FOCUS_REPORTING, ENABLE_FOCUS_REPORTING, isFocusReport } from './tui/notification/terminal-focus.ts'
import type {
  SessionHubHandle,
  SessionHubOpenOptions,
} from './app/surface/session-hub-presentation-port.ts'
import { planTaskQuickLayout, TaskQuickAccessory } from './tui/panels/task-quick-accessory.ts'
import { SESSION_ARCHIVE_ANSWER_REFUSED_NOTICE } from './app/command/session-archive-action.ts'
import { recordClientCommandErrorNotice } from './app/command/client-command-registry.ts'
import type { TaskPanelItem } from './app/surface/task-presentation.ts'
import type { TaskBrowserViewState } from './app/surface/task-runtime.ts'
import type { TaskBrowserSummary } from './app/surface/task-browser-runtime.ts'
import type { StatusStore } from './domain/status/store.ts'
import type { DisplayState, DisplayPreset, DisplayPresetApplyResult } from './domain/display/preset.ts'
import { displayPolicyFor } from './tui/transcript/display-policy.ts'
import { renderViewerSubjectBarLine } from './tui/presentation/viewer-subject-bar.ts'
import type { SessionAutoResumePort } from './runtime/session-auto-resume-port.ts'
import type {
  ActionCardView,
} from '@deepseek-ai/dsh-action-cards/types'
import { sanitizedPhysicalLine } from './tui/presentation/lines.ts'
import { sanitizeDisplayText } from './tui/presentation/terminal-text.ts'
import { formatApprovalMarkdown, formatQuestionMarkdown } from './tui/presentation/interaction-markdown.ts'
import { isDisplayPresetAvailable, isFocusDisplayPreset } from './domain/display/preset.ts'
import type { AccessStatus, ActivityStatus, CompositionStatus, RunPhase, StatusPatch, StatusSnapshot, UsageStatus, WorkspaceStatus } from './domain/status/types.ts'
import { deriveActivityStatus } from './domain/status/derive-activity.ts'
import { initialStatusSnapshot } from './domain/status/snapshot.ts'
import { StatusStore as StatusStoreImpl } from './domain/status/store.ts'
import { FooterComposer, mergeCommandSurface, type FooterPaintProjection, type FooterPaintedItemHit } from './tui/footer/composer.ts'
import { createBuiltinFooterRegistry } from './tui/footer/builtin-items.ts'
import { resolveFooterInstruction } from './tui/footer/instruction.ts'
import { layoutForPreset } from './domain/footer/presets.ts'
import { FooterConfiguratorModel } from './tui/footer/configurator-model.ts'
import { FooterConfiguratorPanel } from './tui/footer/configurator.ts'
import { FooterCustomItemCatalog } from './tui/footer/custom-item-catalog.ts'
import type { FooterItemRegistry } from './tui/footer/item-registry.ts'
import { createFooterRuntime, type FooterRuntime } from './tui/footer/runtime.ts'
import { FOOTER_MAX_PHYSICAL_LINES, FOOTER_MAX_PHYSICAL_LINES_PER_ROW, type FooterLayoutV1, type FooterPhysicalLineBudget } from './tui/footer/presentation-types.ts'
import type { FooterCommandConfig } from './domain/footer/command-config.ts'
import type { FooterCustomCommandItemSettings } from './domain/footer/custom-items.ts'
import { isViewerAccessInteractive, resolveViewerAccess } from './domain/task/browser.ts'
import { viewerAccessHint } from './app/surface/task-presentation.ts'
import {
  relativizeToCwd,
  isCompactActionTool,
  toolIconSemantic,
  toolTitle,
  type ToolPresenter,
} from './tui/transcript/tool-presentation.ts'
export type { TranscriptSearchCoverage, TranscriptSearchScope } from './tui/surface/transcript/index.ts'
import {
  createNativeKittyGraphics,
  type ImageGraphics,
  type KittyGraphics,
} from './tui/graphics/native-image.ts'
import { createDirectSixelGraphics, type DirectSixelScreenPort, type SixelScreenObservation } from './tui/graphics/sixel-image.ts'
import { createTmuxSixelGraphics, isTmuxSixelTerminal } from './tui/graphics/tmux-sixel.ts'
import { createTmuxKittyGraphics } from './tui/graphics/tmux-image.ts'
import { createZellijNegotiatedGraphics } from './tui/graphics/zellij-sixel.ts'
import { effectiveImageProtocol } from './tui/graphics/image-capability.ts'
import { imageProtocolPreference, type ImageProtocolPreference } from './tui/graphics/image-protocol-preference.ts'
import { TmuxGraphicsRevokedError } from './tui/graphics/kitty-terminal.ts'
import { assistantVisualPresentation } from './domain/visual/presentation.ts'
import type { SvgRasterLoader } from './client/media/svg/raster-loader.ts'
import { longMessageDisclosureWindow } from './tui/transcript/long-message-disclosure.ts'
import { HistoryPanel } from './tui/panels/history-panel.ts'
import { borrowDiagnosticScope, type Diag } from './runtime/process/diagnostics.ts'
import { QuestionFlow, QuestionFrame } from './tui/interaction/question.ts'
import { ApprovalRuntime, type PendingApproval } from './tui/interaction/approval-runtime.ts'
import { SaveLocationPrompt, SaveLocationFrame, type SaveLocationDeps, type SaveLocationRequest, type SaveLocationResult } from './tui/interaction/save-location.ts'
// The interaction owners' app-facing structural types stay reachable through
// this root facade: `app/**` owners consume the stable contract here rather
// than importing the concrete `src/tui/interaction/**` modules (TS5 §15).
export type { QuestionFlowDraft } from './tui/interaction/question.ts'
export type { SaveLocationResult } from './tui/interaction/save-location.ts'
import { createInstalledAutocompleteProvider } from './tui/interaction/autocomplete/installed-provider.ts'
import { recentTurnThreshold, type PresentedFilePresentation, type TranscriptMessage, type TurnActivity, workflowPhaseKey } from './transcript.ts'
import type { UserShellPresentationPlacement, UserShellSubmissionState } from './app/submission/user-shell.ts'
import { eligibleFinalAssistant } from './domain/transcript/final-assistant.ts'
import { classifyTranscriptMessage, transcriptTurnOf } from './domain/transcript/semantics.ts'
import { workflowPhasePresentations } from './tui/transcript/workflow-presentation.ts'
import type { WorkflowRunDisclosureState } from './tui/transcript/workflow-disclosure.ts'
import { fileAttachmentSummary } from './domain/media/file-summary.ts'
import type { TranscriptWindowState } from './domain/transcript/window.ts'
import { createScrollRenderProfiler } from './tui/diagnostics/scroll-profile.ts'
import type { CompactionPhase } from './app/surface/compaction-presentation.ts'
import type { StreamingToolPreview } from './app/surface/streaming-tool-preparing.ts'
import { focusHeldBackFinalByTurn, focusLiveTailPlacement, focusProjectionTurnOf, projectFocus } from './tui/transcript/focus-projection.ts'
import { compactPreparingSummary } from './tui/components/transcript/compact-process-preview.ts'
import { projectCompact } from './tui/transcript/compact-projection.ts'
import { clusterByMemberOf, projectTranscriptStructure, type TranscriptStructureBlock, type TranscriptWorkSpan } from './tui/transcript/structure.ts'
import { deepestCommonTranscriptContainer, type TranscriptContainerOwner, type TranscriptContainerPath } from './tui/transcript/container-owner.ts'
import { clusterAdjacentAmbientContext, type ContextCluster } from './tui/transcript/context-structure.ts'
import { agentContextSenderName, type SenderLabelLookup } from './tui/components/transcript/agent-context-title.ts'
import { PendingContextComponent } from './tui/components/transcript/pending-context.ts'
// TS8-E: the pending-input presentation DTOs are an application-facing
// presentation contract owned by app/surface/pending-presentation.ts. TuiApp
// (PiTui mechanics) consumes their shape; the type re-export keeps TuiApp's
// existing row-type consumers source-compatible.
import type { PendingContextRow, PendingInputPresentation, PendingTailRow, PendingUserRow, QueueItem } from './app/surface/pending-presentation.ts'
export type { PendingInputPresentation, PendingPresentationInput, PendingPresentationRows, PendingContextRow, PendingTailRow, PendingUserRow, QueueItem } from './app/surface/pending-presentation.ts'
import type { TranscriptInheritedHistoryFacts } from './app/surface/display-seam.ts'
import { thinkingPreviewTail } from './tui/components/transcript/thinking-preview.ts'
import { FocusTimingStore } from './tui/transcript/focus-timing.ts'
import { WorkingIndicator, workingFramesFor } from './tui/components/working-indicator.ts'
import { iconFor, iconPrefix } from './tui/icons.ts'
import type { IconStyle } from './domain/display/icons.ts'
import { submitAckLabel, type SubmitPendingDetail } from './app/submission/ack.ts'
import { cancellationError } from './runtime/process/tasks.ts'
import { safeErrorMessage } from './runtime/process/errors.ts'
import type { SurfaceHost } from './extension/internal/surface-host.ts'
import { InputRouter } from './tui/interaction/input-router.ts'
import { AppActionDispatcher, type AppActionHost } from './tui/keybindings/action-dispatcher.ts'
import { componentKeymap } from './tui/keybindings/component-keymap.ts'
import { setNoAnswerNavigationInstalled } from './tui/interaction/question.ts'
import { parseUserKeybindings } from './tui/keybindings/config.ts'
import { deriveKeybindingContext } from './tui/keybindings/context.ts'
import { APP_KEYBINDINGS, READONLY_VIEWER_ALLOWED_ACTIONS, VIEWER_BLOCKED_PARENT_ACTIONS } from './tui/keybindings/definitions.ts'
import { formatKeyId, formatLeaderSequence } from './tui/keybindings/hints.ts'
import type { LeaderStateMachine } from './tui/keybindings/leader.ts'
import { applyHomeEndKeyMode, homeEndKeysModeOf } from './tui/keybindings/home-end-mode.ts'
import { HostKeybindingManager, normalizedKeyToKeyId } from './tui/keybindings/manager.ts'
import type { AppKeybindingId, KeybindingContext, KeybindingSource, UserKeybindingsConfig } from './tui/keybindings/types.ts'
import { isLocalShellCard } from './tui/components/transcript/local-shell-card.ts'
import { formatBytes } from './domain/media/format.ts'
import type { RendererRegistry } from './extension/internal/renderer-registry.ts'
import { OverlayBroker } from './tui/interaction/overlay-broker.ts'
import { HostedOverlayRegistry, type OverlayMountHost } from './tui/surface/kernel/hosted-overlay-registry.ts'
import { WorkspaceLeaseHost } from './tui/surface/kernel/workspace-lease-host.ts'
import {
  TranscriptDisclosureStore,
  TranscriptMessageRenderer,
  TranscriptProjectionController,
  TranscriptSearchController,
  TranscriptViewportAnchorController,
  type FullSearchSourceNotice,
  type ImageThumbnailTheme,
  type TranscriptSearchCoverage,
  type TranscriptSearchScope,
  type TranscriptRendererHost,
  type TranscriptVisualBodyRecord,
  type TranscriptWindowSnapshot,
  type TranscriptWorkflowHits,
} from './tui/surface/transcript/index.ts'
import {
  ActionCardsHost,
  DockOverlaysHost,
  MediaViewersHost,
  PickersHost,
  SessionHubOverlayHost,
  WorkspaceLaunchers,
  type ActionCardOverlayInitial,
  type DeliveredFilesOpenIntent,
  type SettingsWorkspaceSource,
  type TeamDisableConfirmationRequest,
} from './tui/surface/overlays/index.ts'
import { EditorSeatMount } from './tui/interaction/editor-seat.ts'
import { EditorSeatHolder } from './tui/interaction/editor-seat-holder.ts'
import { TuiEditor, type TuiEditorPasteCommit, type TuiEditorRenderLayout } from './tui/interaction/tui-editor.ts'
import { PasteRangeTracker, proveCaretEdit } from './tui/interaction/pasted-path-range.ts'
import { PASTE_PENDING_NOTICE, type PastedImageIntakePort, type PastedPathReceipt } from './app/surface/pasted-image-intake.ts'
import { serializeEditorInput, serializedDraftHasPayload, type EditorInputMode } from './tui/interaction/editor-input-mode.ts'
import type { EditorRegistry } from './extension/internal/editor-registry.ts'
import { compileView } from './extension/internal/component-compiler.ts'
import { AdvancedOverlayComponent } from './extension/internal/advanced-overlay.ts'
import { UnstableMountedComponentAdapter } from './extension/internal/unstable-mount.ts'
import { normalizeInputEvent } from './extension/internal/input-events.ts'
import type { DisplaySubjectSnapshot, MessagePresentationSnapshot, ToolPresentationSnapshot, TuiKeybindingRegistrySnapshot } from './extension/public-types.ts'
import type {
  CompanionPanelFullscreenLease,
  CompanionPanelFullscreenOverlaySpec,
} from './app/companion/plugin-panel-host.ts'
import { computeBodyHeight, ScrollableExtensionViewShell } from './tui/components/scrollable-extension-view.ts'
import type {
  CanonicalTranscriptIndex,
  DisplaySubjectPresentation,
  EditorWorkspaceEntryControl,
  ExitConfirmationTrigger,
  ExpandHint,
  FocusFullscreenViewportIntent,
  FocusProjectionFacts,
  FooterPressGesture,
  FullscreenActionCardRowHit,
  FullscreenDeliverableRowHit,
  FullscreenImageRowHit,
  FullscreenPaintedRow,
  FullscreenRowEntry,
  FullscreenVisualRowHit,
  HistoryOpenScope,
  JobInspectorHandle,
  JobInspectorOpenOptions,
  LeftWorkspaceArm,
  LocalShellEntry,
  MessageComponentEntry,
  ModalPeekState,
  ModalTranscriptGesture,
  NoAnswerNavigationControl,
  OptionalSeatRecord,
  OptionalSeatSpec,
  OwnedRunner,
  PaintedFooterHit,
  PaintedFooterProjection,
  PendingFooterProjection,
  PickerHandle,
  PickerItem,
  PickerOptions,
  PointerGesture,
  PointerGesturePayload,
  QuestionState,
  RenderedTranscriptBlock,
  SaveLocationState,
  ScheduleWorkspaceBindings,
  ScheduleWorkspaceHandle,
  SearchRevealPath,
  SessionWorkspaceHandle,
  SessionWorkspaceOpenOptions,
  SettingsWorkspaceCloseReason,
  SettingsWorkspaceHandle,
  SettingsWorkspaceOpenOptions,
  SideSurfaceTarget,
  StatusData,
  SubagentViewerTarget,
  TaskBrowserHandle,
  TaskBrowserOptions,
  TodoItem,
  TranscriptActionCardHit,
  TranscriptDeliverableHit,
  TranscriptImageHit,
  TranscriptImageOccurrence,
  TranscriptPresentationDiagnostics,
  TranscriptRenderBlock,
  TranscriptSearchCloseReason,
  TranscriptSearchPresentation,
  TranscriptSearchPresentationDiagnostics,
  TranscriptSearchPresentationTarget,
  TranscriptViewportAnchor,
  TranscriptViewportAnchorEdge,
  TranscriptViewportAnchorPoint,
  TranscriptVisualHandle,
  TranscriptVisualHit,
  TuiAppOptions,
  TuiQuestion,
  TuiQuestionAnswer,
  TuiQuestionStatus,
  UserDisclosureHit,
  UserDisclosureTarget,
  WorkPreparingOwner,
  WorkflowAction,
  WorkflowHit,
  WorkspaceLeaseRecord,
} from './tui/app/types.ts'

import {
  EXPAND_RECENT_TURNS,
  isFoldableMessageDisclosure,
  isUserMessageDisclosureCandidate,
} from './tui/app/disclosure.ts'
import {
  MOUSE_SEQUENCE,
  VIEWER_BACK_HIT,
  isProtocolInputChunk,
  mouseChunkKind,
  parseModalWheel,
  retiresPointerGesture,
  viewerBackOwnerId,
} from './tui/app/pointer-gesture.ts'
import {
  InheritedHistoryFoldComponent,
  PendingUserComponent,
  userDisclosureComponentOf,
} from './tui/app/transcript-components.ts'
import {
  COMPACTION_PROGRESS_FRAMES,
  FOCUS_ANCHOR_TOP_PADDING,
  JOB_LOCAL_FIND_RESERVED_KEYS,
  MIN_RECOGNIZABLE_TITLE_CONTENT_CELLS,
  MODAL_INSPECTION_ACTIONS,
  RENDERER_RECONCILE_ATTEMPTS,
  TODO_CLICK_COALESCE_MS,
  USER_MESSAGE_COMPACT_THRESHOLD_ROWS,
  USER_MESSAGE_HEAD_ROWS,
  USER_MESSAGE_TAIL_ROWS,
  minMeaningfulTitleWidth,
  modelFromLabel,
  todoCompactLimit,
} from './tui/app/transcript-format.ts'
import {
  deepFreeze,
  pendingTailRowKey,
  pendingUserDisclosureKey,
  plainSectionEqual,
  safeParseArgs,
  sameSenderLabels,
} from './tui/app/transcript-values.ts'
import { TerminalPresentationController } from './tui/app/terminal-presentation-controller.ts'
import { ThemeAutoThemeController } from './tui/app/theme-auto-theme-controller.ts'
import { InputHistoryController } from './tui/app/input-history-controller.ts'

import {
  editorInputEventOf,
  leaderHint,
  overlayOptionsOf,
  releaseAbortBinding,
  rollbackBlockingPresentation,
  settle,
} from './tui/app/overlay-input-helpers.ts'
import {
  applyRevealOwners,
  blankRowContainerCollapseOwner,
  focusLiveTurnOf,
  rowContainerPath,
} from './tui/app/search-reveal-helpers.ts'
import {
  actionCardRowActionAt,
  deliverableFieldRegionsOf,
  deliverableRowActionAt,
  fullscreenActionCardRowHits,
  fullscreenDeliverableRowHits,
  fullscreenTodoTop,
  isModalInspectionSafeHit,
  nearestRowContainer,
  resolveFullscreenTranscriptCell,
  resolvePaintedActionCardRowHit,
  resolvePaintedDeliverableRowHit,
  resolvePaintedImageRowHit,
  userDisclosureHitAt,
  workflowHitIdentity,
} from './tui/app/transcript-hit-geometry.ts'

export type {
  CompanionPanelFullscreenLease,
  CompanionPanelFullscreenOverlaySpec,
} from './app/companion/plugin-panel-host.ts'

export type {
  FocusFullscreenViewportIntent,
  TranscriptViewportAnchorEdge,
  TranscriptSearchCloseReason,
  TranscriptViewportAnchorPoint,
  TranscriptViewportAnchor,
  WorkflowHit,
  TranscriptSearchPresentationTarget,
  TranscriptSearchPresentation,
  TranscriptSearchPresentationDiagnostics,
  TranscriptPresentationDiagnostics,
  OwnedRunner,
  SubagentViewerTarget,
  SideSurfaceTarget,
  WorkflowAction,
  DisplaySubjectPresentation,
  TodoItem,
  TuiQuestion,
  TuiQuestionAnswer,
  TuiQuestionStatus,
  PickerItem,
  PickerCategory,
  PickerOptions,
  TaskBrowserOptions,
  PickerHandle,
  JobInspectorOpenOptions,
  JobInspectorHandle,
  SettingsWorkspaceCloseReason,
  SettingsWorkspaceOpenOptions,
  SettingsWorkspaceHandle,
  SessionWorkspaceOpenOptions,
  SessionWorkspaceHandle,
  ScheduleWorkspaceBindings,
  ScheduleWorkspaceHandle,
  NoAnswerNavigationControl,
  EditorWorkspaceEntryControl,
  TaskBrowserHandle,
  StatusData,
  HistoryOpenScope,
  TuiAppOptions,
} from './tui/app/types.ts'

export {
  EXPAND_RECENT_TURNS,
} from './tui/app/disclosure.ts'
export {
  DIFF_PREVIEW_LINES,
  FOCUS_ANCHOR_TOP_PADDING,
  FOLDED_COMMAND_LINES,
  FOLDED_DIFF_LINES,
  RESULT_PREVIEW_LINES,
  TERMINAL_RESULT_TOOLS,
  TODO_COMPACT_LIMIT,
  TODO_SHORT_COMPACT_LIMIT,
  TODO_SHORT_SCREEN_MAX_ROWS,
  XML_ENVELOPE_RESULT_TOOLS,
  subCallResultLines,
  todoCompactLimit,
} from './tui/app/transcript-format.ts'
export { plainSectionEqual } from './tui/app/transcript-values.ts'

/** The compaction lifecycle phase the working row advertises: idle (no
 * compaction), summarizing (compaction/start seen, the summary is being
 * generated), or applying (the summary landed, the compacted surface is
 * being committed). Derived by the runner from compaction/start →
 * compaction/summary → compaction/end (foldCompactionEvent). */
export type { CompactionPhase }

/** One live, ephemeral preview of a tool call whose arguments are still
 * streaming. The canonical owner is `app/surface/streaming-tool-preparing.ts`
 * (TS8-F6); this stable root keeps the type re-export for source
 * compatibility, exactly like {@link CompactionPhase}. */
export type { StreamingToolPreview } from './app/surface/streaming-tool-preparing.ts'

// The submit-gesture contract stays on this facade (TS5 §11.3 packaging
// constraint): `resolveSubmitDelivery` in `app/submission/command-policy.ts`
// exposes it through the PUBLIC declaration surface, and tsdown emits a
// repository-private
// `src/<nested module>.d.ts` region for ANY publicly-referenced declaration that
// is not declared in an allowlisted root module — `scripts/tarball-smoke.mjs`
// rejects such a region as a packaging leak (verified for a pure type-only
// re-export, a value re-export and declared facade aliases alike). The
// dispatcher's type-only import of this facade is erased at runtime, so the
// TUI-internal edge is a compile-time cycle only.
/**
 * The WEB composer submit gestures (DSH `ComposerSubmitGesture`): plain
 * Enter, or the Cmd/Ctrl-accelerated chord. The busy-Enter policy resolves
 * each to a delivery mode — plain Enter to the preferred mode, the
 * accelerated chord to its OPPOSITE — so the chord is never a fixed mode.
 */
export type ComposerSubmitGesture = 'enter' | 'accelerated'

/**
 * One submission request raised at the editor seat. The two gestures are
 * resolved by the busy-Enter policy; `explicit-queue` is the public
 * `queue-draft` action — an explicit delivery command, NOT a gesture: it
 * queues regardless of the preference (and of the agent's liveness).
 */
export type ComposerSubmitRequest = ComposerSubmitGesture | 'explicit-queue'

/** Whether a viewer submit is the empty accelerated queue-steer gesture. */
export function isEmptyAcceleratedViewerSubmit(text: string, gesture: ComposerSubmitRequest): boolean {
  return gesture === 'accelerated' && text.trim() === ''
}

/** A semantic submit from the interactive subagent viewer: non-empty text
 * uses the runner's write path, which is the official `ctx.subagents.prompt(…)` human prompt;
 * an empty accelerated text is the child queue steer-all signal and must not
 * become an empty prompt. Neither path uses `ctx.subagents.sendMessage` or
 * the main-session submit/steer/queue path. */
export interface SubagentViewerSubmit {
  readonly parentSessionId: string
  readonly childSessionId: string
  readonly text: string
  /** The raw submit gesture; the runner resolves it against child activity
   * and the busy-Enter preference before crossing the subagent port. */
  readonly gesture: ComposerSubmitRequest
}

/** Base callbacks every TuiApp host must provide; the external-editor
 * pair is bound on top of this (see {@link TuiAppEvents}). */
export interface TuiAppEventsBase {
  /** The user submitted a line in the editor, with the request it was
   * raised by (the delivery mode is the RUNNER's to resolve — see
   * {@link ComposerSubmitRequest}). */
  onSubmit: (text: string, request: ComposerSubmitRequest) => void
  /**
   * PR2/R5-1: the surface presents again after a stop() window that had
   * parked a draft-restore obligation (a legacy command's failed line whose
   * replay was refused while stopped). The submission owner replays it now,
   * on the writable composer.
   */
  onDeferredDraftRestore?: () => void
  /**
   * PR2: the SYNCHRONOUS submit admission of the live composer. The renderer
   * calls it BEFORE any draft/undo mutation and honors the verdict:
   * `'held'` means the application already started the submission and the
   * composer stays frozen with its document intact (the caller must NOT run
   * its legacy submit path); `'legacy'` lets the caller run its existing
   * pre-clear contract; `'refused'` consumes the gesture silently. Absent
   * keeps the pre-PR2 (clear-first) behavior for compositions that do not
   * provide the admission.
   */
  beginComposerSubmission?: (text: string, request: ComposerSubmitRequest | 'steer') => 'held' | 'legacy' | 'refused'
  /**
   * Clipboard paste with image intake (the paste-media action, plan M3):
   * the host consumed the key and asks the runner to probe the clipboard — an image lands as a draft
   * placeholder, plain text as an editor insert. Optional; absent keeps
   * the pre-pipeline behavior (the key falls through to the editor).
   */
  onClipboardPaste?: () => void
  /**
   * A REAL terminal bracketed paste was inserted into the default host
   * composer as prompt text and may carry one local image file path (a
   * DIFFERENT input source from {@link onClipboardPaste}: the terminal sent
   * the path as text, the OS clipboard was never read). The application
   * intake owner decides whether it is a candidate, reads/stages the image
   * and replaces the exact tracked span; the renderer only forwards the
   * receipt. Optional.
   */
  onTerminalPastedPath?: (receipt: PastedPathReceipt) => void
  /**
   * Whether a submitted line may enter the process recall (and its editor
   * mirror). A multimodal line whose image placeholders die with their drafts
   * must NOT be recalled as text — re-sending it would silently drop the
   * images. Optional; absent keeps the unconditional behavior.
   */
  shouldRememberInput?: (text: string) => boolean
  /**
   * Whether the current draft references a staged image (the image-only
   * submit gate: an empty-text draft with images is NOT empty). Optional —
   * absent means the draft text is the only emptiness authority.
   */
  isImageDraft?: () => boolean
  /** Single Escape while the Host user-shell run is active; aborts only that
   * managed run and never enters the Agent Turn interrupt/rewind path. */
  cancelLocalShellIfRunning?: () => boolean
  /** The user asked to quit after the TUI's same-key keyboard exit
   * confirmation; Ctrl+C additionally clears the draft on its first press. */
  onExit: () => void
  /** Locked companion viewer: the effective exit chords detach the process
   *  instead of being swallowed by the viewer's parent-action guard. */
  lockedViewer?: boolean
  /**
   * M6 UX PR1: the LIVE authoritative activity of the exact current Session
   * for the keyboard exit rule. The default physical Ctrl+C clears an editable
   * draft first. Without one it cancels current work once while `working`,
   * refuses to arm while `unknown`, and confirms exit while `idle`.
   * Optional; absent keeps the historical double-press exit for every state
   * (a composition without a Session authority never claims a busy cancel).
   */
  sessionActivity?: () => ExitSessionActivity
  /** Stop the current activity (the interrupt action, default: Esc — a
   * SINGLE press fires this directly while busy; idle, a double press
   * within the window fires it when the editor is non-empty, and an
   * empty editor opens the rewind picker instead, see
   * {@link onRewind}). The runner's handler interrupts the agent while
   * preserving its queue (web Stop parity). Optional. */
  onCancel?: () => void
  /**
   * Conversation rewind (pi parity): an idle double press of the
   * interrupt key (default: Esc) within the window with an EMPTY editor
   * asks the host to open the rewind picker (fork the conversation from
   * an earlier user turn). A busy press, overlays, autocomplete,
   * replacement editors and a NON-empty draft never reach this (they keep
   * their existing semantics). Optional; absent keeps the historical
   * double-press cancel.
   */
  onRewind?: () => void
  /**
   * Steer with the current draft, possibly empty (the steer action,
   * default: Ctrl+S). The runner gives a payload-bearing draft priority and
   * sends it alone; with no payload it steers semantic `queued` occurrences
   * FIFO. Already-`steering` and `context` placements are not swept.
   * Optional.
   */
  onSteer?: (text: string) => void
  /**
   * A submit from the INTERACTIVE subagent viewer (Enter or the accelerated gesture while
   * viewing a `continuable` child): non-empty text resolves delivery against child activity and reaches
   * the official `ctx.subagents.prompt(…)` human prompt; an empty accelerated submit is the child queue
   * steer-all and never calls prompt. Neither path uses
   * `ctx.subagents.sendMessage` and never the main-session submit/steer/queue
   * path. The draft has ALREADY been cleared by the app; the runner
   * restores it (merged) when the delivery is rejected, through the app's
   * viewer-draft API. Optional.
   */
  onSubagentSubmit?: (request: SubagentViewerSubmit) => void
  /** Fullscreen mode changed (a fullscreen toggle or a settings-panel
   * write — the toggle action has no default key; Ctrl+F is transcript
   * search). Optional. */
  onFullscreenChange?: (fullscreen: boolean) => void
  /** The transcript-search overlay opened; `false` refuses admission. Existing
   * listeners returning void remain compatible. */
  onSearchOpen?: (scope: TranscriptSearchScope) => boolean | void
  /** The active search overlay requested a scope change. */
  onSearchScope?: (scope: TranscriptSearchScope) => void
  /** The transcript-search query changed (the search action opened it). Optional. */
  onSearchQuery?: (query: string) => void
  /** The search's next-match key (fixed overlay contract): jump to the next match. Optional. */
  onSearchNext?: () => void
  /** The search's previous-match key (fixed): jump to the previous match. Optional. */
  onSearchPrev?: () => void
  /** The search was closed with an explicit lifecycle reason. Optional. */
  onSearchClose?: (reason: TranscriptSearchCloseReason) => void
  /**
   * A fullscreen viewport reached the older edge. Returning true means the
   * host replaced the transcript window and consumed the boundary gesture;
   * false leaves the viewport at the edge. Regular mode has no viewport and
   * never invokes this seam.
   */
  onTranscriptMoveOlder?: (source: 'wheel' | 'page' | 'scrollbar') => boolean
  /** A fullscreen viewport reached the newer edge. */
  onTranscriptMoveNewer?: (source: 'wheel' | 'page' | 'scrollbar') => boolean
  /**
   * Prompt-turn navigation (fullscreen Ctrl+Up / Ctrl+Down): move the
   * virtual transcript window exactly one turn older / newer. The host
   * claims the fork's `previousPrompt`/`nextPrompt` keys BEFORE the fork's
   * built-in OSC 133 scan (the DSH transcript emits no OSC 133 markers, so
   * the fork scan is a permanent no-op — host wiring over X028's seam).
   */
  onTranscriptTurnOlder?: () => boolean
  /** @see onTranscriptTurnOlder */
  onTranscriptTurnNewer?: () => boolean
  /** Reset the active transcript window to the live tail. */
  onTranscriptJumpLatest?: () => boolean
  /**
   * The FIRST press of the interrupt key (default: Esc) with no overlay
   * up. The host may consume it (return true) to exit a runner-owned mode
   * (e.g. the subagent viewer) instead of arming the double-press
   * cancel. Optional.
   */
  onSingleEscape?: () => boolean | void
  /** The fullscreen subject bar's `‹ back` pointer entry. */
  onViewerBack?: () => void
  /** Toggle between the main conversation and the latest side conversation. */
  onSideToggle?: () => void
  /**
   * Cycle the permission preset (the permission-cycle action, default:
   * Shift+Tab; read-only → workspace-write → danger-full-access). The host
   * applies the switch and refreshes the footer. Optional.
   */
  onCyclePermission?: () => void
  /**
   * The TUI-only recall-all action (default: Alt+↑): remove every queued
   * message occurrence and pull its content into the editor draft. The host
   * clears the inbox and the draft lands via {@link TuiApp.setDraft}. This is
   * not the official in-place queue edit operation. Optional.
   */
  onDequeue?: () => void
  /**
   * PR-Q: open the per-occurrence queued-message manager (the Dock `Manage`
   * affordance, a Dock row click, `/queue` or the `app.queue.open` action).
   * `initialItemId` is the clicked Host occurrence (a preselection hint only);
   * the application-level manager re-reads the live projection and validates
   * it before any write. Optional.
   */
  onOpenQueue?: (initialItemId?: string) => void
  /**
   * A2: whether one child session's read-only queue authority is currently
   * verified for the interactive direct-child viewer (the host resolves the
   * viewer's published queue subject; absent/refused fails closed).
   */
  canInspectViewerQueue?: (childSessionId: string) => boolean
  /** Open (or toggle) the Main Session Worktree controls. Optional. */
  onOpenWorktree?: () => void
  /**
   * M6: a plugin keybinding fired (the InputRouter mapped a normalized
   * key to a SEMANTIC action). The host executes the action through its
   * own paths — the plugin never receives raw input or a live object.
   * Optional.
   */
  onExtensionAction?: (action: import('./extension/public-types.ts').TuiAction) => void
  /** M11: extension callback health transitions from the editor seat. */
  onExtensionError?: (record: { slot: string; id: string; error: unknown }) => void
  onExtensionRecovered?: (record: { slot: string; id: string }) => void
  /**
   * Phase 4: the advanced host-state setTheme for a NON-built-in theme
   * name (a registered plugin theme). The runner resolves the palette
   * through the theme registry and applies it; unknown names are a no-op.
   * Optional.
   */
  onAdvancedSetTheme?: (name: string) => void
  /**
   * The session PRESENTATION title changed (the header override via
   * `ui.host.setTitle`, or the advanced setTitle service path) — the
   * runner refreshes the terminal window title policy. Named separately
   * from `onExtensionAction` because the advanced host-state facade is a
   * direct service seam, not a semantic action. Optional.
   */
  onTitleChanged?: () => void
  /**
   * A terminal focus report arrived (`CSI ? 1004` focus reporting:
   * `ESC[I` = focused, `ESC[O` = unfocused). The host's focus tracker
   * (completion notifications) observes the reports; the report itself
   * is consumed HOST-side before the editor in regular mode, and passes
   * through in fullscreen so the viewport listener's FOCUS_OUT
   * selection cleanup runs (X036 × X043). Optional.
   */
  onTerminalFocus?: (focused: boolean) => void
  /**
   * Any REAL terminal input that is NOT a focus report arrived (before
   * the raw stage and plugin routing — even a chunk a capture later
   * consumes still proves the user is operating the terminal). The
   * host's focus tracker restores 'focused' on user activity, so a
   * missed FOCUS_IN can never leave the tracker believing the terminal
   * is unfocused. Optional.
   */
  onUserInput?: () => void
}

/**
 * The application-surface events. The external-editor capability is a
 * BOUND pair declared only in the union: wiring `openExternalEditor`
 * REQUIRES `runOwned` — the external-editor action routes through the
 * owned entry (AGENTS.md), so a host cannot legally wire an editor hook
 * without the runner. Enforced at the type level (union) AND at
 * construction time (runtime check); without the editor hook neither
 * field is needed and the action is a no-op.
 */
export type TuiAppEvents = TuiAppEventsBase & (
  | {
      /** Open the external editor with the current draft (the
       * external-editor action, default: Ctrl+G). The TUI stops before
       * the call and restarts after it resolves; return the new text. */
      openExternalEditor: (draft: string) => Promise<string>
      runOwned: OwnedRunner
    }
  | { openExternalEditor?: undefined; runOwned?: OwnedRunner }
)

/**
 * The interactive surface: header, transcript, editor, footer. Owns the
 * TUI lifecycle, mode switching, folding, approval dialogs, and settings
 * overlay; input routing and rendering decisions live here so they are
 * testable without a real terminal.
 */

/** The ONE SIXEL-backed trust port projection: Direct SIXEL or Zellij. */
function sixelScreenPortOf(graphics: ImageGraphics | undefined): DirectSixelScreenPort | undefined {
  if (graphics === undefined) return undefined
  if (graphics.mode === 'sixel') return graphics.screen
  if (graphics.mode === 'zellij-negotiated') return graphics.sixelScreen
  return undefined
}

export class TuiApp {
  private readonly terminal: Terminal
  /** Terminal progress/cwd presentation owner (its state was extracted from
   *  this class by the controller extraction; `terminal` stays host-owned). */
  private readonly terminalPresentation: TerminalPresentationController
  /** Theme selection/auto-theme state machine (owned state and logic were
   *  extracted from this class; palette install/repaint/env reads stay host). */
  private readonly themeController: ThemeAutoThemeController
  /** Input-history recall mirror and History panel/lease owner (extracted
   *  state/logic; the History transaction, chrome measurement and clipboard
   *  settlement stay host-retained). */
  private readonly inputHistory: InputHistoryController
  /**
   * The ONE managed graphics owner of this physical terminal (Image-7A native /
   * Image-7B-A tmux virtual / Image-8 Direct SIXEL / Image-8 I8-5 Zellij
   * negotiated). `undefined` on every
   * terminal that admitted no transport: those consumers keep the legacy fork
   * `Image`/text path.
   */
  private readonly graphics: ImageGraphics | undefined
  /** The ONE startup protocol preference every media consumer reuses. */
  private readonly imageProtocolPreference: ImageProtocolPreference
  /**
   * The image protocol every Alt Screen must use for this app's managed Native
   * route. A Zellij live `OK` can admit the Kitty transport while the fork's
   * static capability is still `null`/`iterm2`; the Alt screen's clear/redraw
   * and release strategy must follow the MANAGED transport, while whether
   * pixels may be painted stays `graphics.canPaint()`. A negotiated Zellij
   * screen is constructed with `'kitty'` lifecycle semantics while pending
   * (no pixels can paint yet), and switches to `'sixel'` only when SIXEL was
   * already selected before construction. `undefined` keeps the fork's
   * existing static capability (including legacy iTerm2 and tmux virtual).
   */
  private get altScreenImageProtocol(): ImageProtocol | 'sixel' | undefined {
    if (this.graphics === undefined) return undefined
    if (this.graphics.mode === 'sixel') return 'sixel'
    if (this.graphics.mode === 'zellij-negotiated') {
      // A screen constructed BEFORE the negotiation settles must keep the
      // legacy Kitty cleanup protocol: no pixels can paint while pending, and
      // a later Kitty selection would otherwise lose its placement cleanup.
      // Once SIXEL is actually selected, new screens use SIXEL semantics.
      return this.graphics.selectedProtocol() === 'sixel' ? 'sixel' : 'kitty'
    }
    return this.graphics.mode === 'native' ? 'kitty' : undefined
  }

  /**
   * Point the Direct SIXEL readiness projection at the screen that owns the
   * terminal NOW (Image-8 / I8-2A).
   *
   * A screen swap is the only place the three verified facts can become stale
   * (a new screen parses its own `CSI 6;h;w t`, owns its own OSC 11 probe, and
   * has its own clip); a resize re-samples because the device-pixel cell size
   * can change with the font. Nothing here queries from a render.
   */
  private syncSixelObservation(): void {
    const graphics = this.graphics
    if (graphics === undefined || (graphics.mode !== 'sixel' && graphics.mode !== 'zellij-negotiated')) return
    if (!this.terminalPresentation.isPresentationActive()) {
      // The app does not own the physical terminal right now (suspended for
      // $EDITOR, a workspace transition, or stopped): a readiness query written
      // by a screen nobody started would be answered into the OTHER owner's
      // input chain and never reach us. Detach instead, so the resume re-binds
      // and re-observes from scratch. (RFL-015.)
      graphics.observeScreen(undefined, this.terminal.columns, this.terminal.rows)
      return
    }
    // The screen that OWNS the terminal answers the facts: a leased Job/Settings
    // workspace replaces the return surface for the whole lease, so binding the
    // stopped return screen would query a screen nobody reads from.
    const screen: SixelScreenObservation =
      this.workspaceLeaseHost.currentWorkspaceLease()?.screen
      ?? this.workspaceLeaseHost.currentJobWorkspace()?.screen
      ?? this.fullscreen
      ?? this.tui
    graphics.observeScreen(screen, this.terminal.columns, this.terminal.rows)
  }
  /** The extension surface host (M2), when the runner attached one. */
  private readonly extensionHost: SurfaceHost | undefined
  /** The unified status projection store (M0): the footer's single input.
   * The runner's store when wired; an internal projection otherwise. */
  private readonly statusStore: StatusStore
  /** The app-owned live Focus timer (presentation-only ephemeral state).
   * Per-surface, never a process global: one app owns one run-phase
   * timeline, and a fresh surface must not inherit another's pause
   * windows. */
  private readonly focusTiming = new FocusTimingStore()
  /** The store-notify render subscription (M0/M5): the unified footer
   * render path. Disposed with the surface so a long-lived EXTERNAL store
   * never retains a dead TuiApp's listener. */
  private statusStoreUnsubscribe: (() => void) | undefined
  /**
   * The last `permissionPreset` value THIS legacy status writer installed
   * (M3-4 PR4 §6.4). The writer owns what it wrote: a later absent legacy
   * permission clears that value, while a value the SEMANTIC owner
   * (the status projection) installed is never touched — the legacy field is
   * not the permission authority on the Remote branch.
   */
  private legacyPermissionValue: string | undefined
  /** The builtin/footer item registry (M1): the composer's catalog. */
  private readonly footerItemRegistry: FooterItemRegistry
  /** User-owned custom definitions. The active composer reads this source;
   * unsaved configurator drafts use a layered catalog instead. */
  private readonly footerCustomItems: FooterCustomItemCatalog
  /** PR D: the committed custom command item cache (id → the first
   * non-empty sanitized output line). The async runtime commits through
   * setFooterCommandItemValue; the catalog's value source reads it
   * SYNCHRONOUSLY during render — the render path never spawns. */
  private readonly footerCommandItemValues = new Map<string, string>()
  /**
   * The footer command runtime (TS5 §13.4): the ONE owner of the whole-footer
   * runner, the per-item runners, the status subscription that refreshes them
   * and their disposal. The application settings owner calls the narrow
   * capabilities below; it never constructs these TUI resources itself.
   */
  private readonly footerRuntime: FooterRuntime = createFooterRuntime({
    snapshot: () => this.statusStore.snapshot(),
    width: () => this.getTerminalWidth(),
    height: () => this.getTerminalHeight(),
    subscribeStatus: (listener) => this.statusStore.subscribe(listener),
    onCommandOutput: (rows) => { this.setFooterCommandRows(rows) },
    onCommandItemValue: (id, value) => { this.setFooterCommandItemValue(id, value) },
    onNotifyOnce: (message) => { this.notify(message, 'error') },
    effectiveLayout: () => this.getEffectiveFooterLayout(),
  })
  /** The footer composer (M1): renders the active layout against the
   * snapshot. */
  private readonly footerComposer: FooterComposer
  private readonly tui: TuiMainScreen
  private readonly editor: TuiEditor
  /** The short-lived paste-range leases of the default host composer: the
   *  only identity an async image read may replace. */
  private readonly pasteRanges = new PasteRangeTracker()
  /** The REAL editor state before the current input event. The one splice it
   *  caused is proven from this anchor — the tracker never infers a position
   *  from a text diff (two different edits can produce the same text). */
  private pasteEditAnchor: { text: string; cursor: number } | undefined
  /** @see TuiAppOptions.terminalPastedPath — the application intake owner. */
  private readonly terminalPastedPath: PastedImageIntakePort | undefined
  /**
   * The surface GENERATION: incremented only when a genuinely NEW surface
   * attaches (a fresh TuiApp / SurfaceHost), never by start/stop, fullscreen
   * toggles, or the external-editor stop/start round-trip. Async work that
   * outlives the surface (extension callbacks, pending promises) captures
   * the generation at dispatch time and becomes a benign no-op when it no
   * longer matches — the stale-generation contract (M0).
   */
  private generation = 1
  /** Latched by dispose(): after the final teardown, interactive
   * capabilities fail benignly instead of touching a dead terminal. */
  private disposed = false
  /** The read-only physical terminal ownership observation (see options). */
  private readonly onTerminalOwnership: ((owned: boolean) => void) | undefined
  private readonly restoreTerminalTitle: (() => void) | undefined
  /** Re-vendor lifecycle follow-up P3: whether this surface currently
   * holds the process's single live-TUI slot (claimed at the first
   * successful start, released only by the FINAL dispose — never by
   * stop(); see start()/dispose()). */
  private processTuiSlotClaimed = false
  /** Re-vendor lifecycle follow-up P3 (review P2): the app's CURRENT
   * effective editor submit keys (the builtin default until the
   * HostKeybindingManager's construction callback populates them). The
   * onEditorSubmitSync callback only caches here; committing to the
   * process-global fork keybindings requires owning the process slot
   * (see syncForkEditorSubmitKeys). */
  private editorSubmitKeys: KeyId[] = ['enter']
  /**
   * The editor's SEAT (kimi's editorContainer): holds the editor normally,
   * the QuestionFrame while a question flow is active — so the dialog
   * renders in the editor's row position (full width, above the footer)
   * instead of a centered modal that covered the transcript. The mount is
   * NON-OWNING (re-vendor lifecycle follow-up P1): it only projects the
   * current occupant — the EditorSeatHolder owns the replacement editor /
   * compiled component lifecycle, the question flow state owns the
   * QuestionFrame. Replacing the occupant never disposes it.
   */
  private readonly editorSeat: EditorSeatMount
  private readonly header: Text
  /** The child-viewer SUBJECT BAR: one pinned physical line directly under
   * the header while the committed display subject is a viewed child,
   * zero rows on the main subject (viewer UX plan §4.1/§4.2). Its text is
   * the pure `renderViewerSubjectBar` projection of the committed
   * StatusSnapshot. */
  private readonly viewerSubjectBar: Text
  /** The bar text currently installed (the no-churn guard: an identical
   * re-projection never invalidates the component or requests a frame). */
  private viewerSubjectBarText = ''
  /** The painted `‹ back`/`‹` hit cells of the CURRENT bar line (`0` when the
   *  bar is absent or the glyph was clipped away) — the fullscreen back-click
   *  target, produced by the same formatting pass as `viewerSubjectBarText`. */
  private viewerSubjectBarNavigationCells = 0
  private readonly messagesView: Container
  private readonly footer: Text
  /** The M4 widget zones (extension widgets around the editor seat). */
  private readonly widgetsAbove: Text
  private readonly widgetsBelow: Text
  /**
   * Phase 3B / B4-A: the first-party Task Quick accessory below the editor
   * seat and ABOVE the public widget zone (B4-B: focusable on demand —
   * `focused` is the only visibility authority). It owns no task data: the
   * surface Task Runtime publishes its projected rows through
   * {@link TuiApp.setQuickTaskItems}.
   */
  private readonly taskQuick: TaskQuickAccessory
  /**
   * B4-B: the typed selection callback the surface composition injects
   * (`onQuickTaskSelect` — a first-party internal option, never a Stable
   * Extension API member). Invoked AFTER the accessory has already left
   * Quick; it routes the stable row value to the current Task Runtime
   * authority (`openQuickTaskItem`).
   */
  private readonly quickTaskSelect: ((value: string) => boolean) | undefined
  /** The Full Task Center route for Quick's typed open-full navigation target. */
  private readonly quickTaskOpenFull: (() => void) | undefined
  /** PR6: Session Hub Quick probe hooks (first-party internal options). */
  private readonly quickTaskProbe: ((mode: 'active' | 'probe', onSettled?: (found: boolean) => void) => void) | undefined
  private readonly quickTaskLeave: (() => void) | undefined
  private readonly canProbeQuickTerminals: (() => boolean) | undefined
  /** PR3: the first-party footer navigation entries (see TuiAppOptions). */
  private readonly footerModelOpen: (() => void) | undefined
  private readonly footerModelAvailable: (() => boolean) | undefined
  private readonly footerTasksOpen: (() => void) | undefined
  private readonly footerTasksAvailable: (() => boolean) | undefined
  /** PR-D: the measured protected pinned chrome height the CURRENT fullscreen
   * widget grant was derived from (undefined on the regular surface, whose
   * grants are fixed). A change means the grant is stale — the widget rows
   * are the lowest-priority pinned decoration, so a live chrome height change
   * (a multi-line draft, an expanded Todo panel, queue/goal/working rows)
   * must re-derive the zones before the next paint instead of pushing the
   * footer out of the viewport. */
  private lastWidgetBudgetChromeRows: number | undefined
  private readonly events: TuiAppEvents
  /**
   * The approval interaction owner (TS5 §8.3): the FIFO prompt queue, the ONE
   * prompt on screen, its abort binding, the mount/rebind, the fixed-key
   * ownership, the exactly-once settlement and the next-item scheduling. The
   * host members below are the EXISTING TuiApp coordination primitives — the
   * runtime holds no duplicate overlay/editor/focus truth.
   */
  private readonly approvals: ApprovalRuntime = new ApprovalRuntime({
    isDisposed: () => this.disposed,
    routeSettlementFailure: (label, error) => this.routeTerminalSettlementFailure(label, error),
    cancelActiveSaveLocation: () => this.cancelSaveLocationPrompt(),
    clearFullscreenPointerGestures: () => this.clearFullscreenPointerGestures(),
    cancelLeader: () => this.keybindings.cancelLeader(),
    projectActivity: () => this.projectActivity(),
    requestRender: () => this.requestRender(),
    notify: (message, kind) => this.notify(message, kind),
    terminalSize: () => ({ columns: this.terminal.columns, rows: this.terminal.rows }),
    mountApprovalFrame: (pending) => this.mountApprovalSeat(pending),
    releaseApprovalFrame: (pending) => this.releaseApprovalSeat(pending),
    resumeApprovalSuspension: (pending) => this.resumeApprovalSuspension(pending),
    rollbackApprovalFrame: (pending) => this.rollbackApprovalSeat(pending),
    approvalSeatRows: (expanded) => this.approvalSeatRows(expanded),
    approvalMouseEnabled: () => this.activeScreen.mode === 'fullscreen',
    copyApprovalArguments: (text) => this.copyWorkspaceText(text),
    isApprovalPeekMode: (): boolean => this.modalPeek?.kind === 'approval'
      && this.modalPeek.owner === this.approvals.activeFrame(),
    toggleApprovalPeek: () => this.toggleModalPeek(),
    copyApprovalMarkdown: () => this.copyActiveModalMarkdown(),
    // Phase 3A / PR-B: the approval is a BLOCKING owner for the optional seat
    // tenant. `beforeApprovalMount` runs AFTER the pending prompt was
    // logically committed as active and BEFORE any focus/mount callback, so
    // the tenant is already PARKED when a plugin `onBlur` re-enters.
    beforeApprovalMount: () => this.parkOptionalSeat(),
    // ... and the tenant may only come back once the WHOLE queue drained (a
    // queued A→B approval must never restore it between the two prompts).
    afterApprovalQueueDrained: () => this.maybeRestoreOptionalSeat(),
    // Phase 3A / PR-B: a failed approval park abandons the presentation — the
    // seat must project the live owner again (a retired tenant never stays
    // painted/focused) and the frame repaints.
    rollbackApprovalPark: () => {
      // Same per-step contract as the Question / Save rollback: a throwing
      // mount/focus setter must not skip the independent seat publish and
      // repaint.
      runSyncDisposalSteps('approval park rollback', [
        () => this.mountSeatChild(),
        () => this.publishFocusSeat(),
        () => this.requestRender(),
      ])
    },
  })
  /** The active user-questions flow, if any (one on screen at a time). */
  private activeQuestions: QuestionState | undefined
  /** Fullscreen-only collapsed one-line Peek owner for a live Question/Approval. */
  private modalPeek: ModalPeekState | undefined
  /** The ONE active fullscreen press latch (idle = undefined). */
  private pointerGesture: PointerGesture | undefined
  /**
   * Split-Client only: the ONE modal-safe no-answer navigation entry (Alt+W),
   * installed by the composition root after the `/sessions` registration
   * settled. Absent on Direct and on a renderer mount without a TuiApp, where
   * Alt+W stays inert.
   */
  private noAnswerNavigation: NoAnswerNavigationControl | undefined
  /**
   * M5-U-E: the ONE PiTUI Host Editor `←←` composition control, installed by
   * the composition root after the `/sessions` registration settled. Absent on
   * a TSP mount (no TuiApp) and inert without a registered entry.
   */
  private editorWorkspaceEntry: EditorWorkspaceEntryControl | undefined
  /** The transient first-Press latch of {@link EditorWorkspaceEntryControl}. */
  private leftWorkspaceArm: LeftWorkspaceArm | undefined
  /**
   * M3-3B final-answer enrichment: the authoritative settled answers of one
   * timed `ask_user_question` call (the `userQuestions.settled` projection),
   * keyed by the card's `callId`. A timed-out call's own tool result records
   * the timeout, so the FINAL (possibly late) answers come from here.
   */
  private settledQuestionAnswers: ((callId: string) => readonly { id: string; selected: string[]; custom?: string }[] | undefined) | undefined
  /** PR3: the transient footer click provenance. The pending projection is
   * the last COMPOSED footer (waiting for its frame commit); the painted
   * projection describes the frame the user actually saw; the press gesture
   * is the one-shot release latch. None of them is persisted or transmitted. */
  private footerProjectionRevision = 0
  private footerProjectionKey: string | undefined
  private footerPendingProjection: PendingFooterProjection | undefined
  private footerPaintedProjection: PaintedFooterProjection | undefined

  /** Read the active gesture payload for one kind without consuming it. */
  private pointerGestureOf<K extends PointerGesture['kind']>(
    kind: K,
  ): PointerGesturePayload<K> | undefined {
    const slot = this.pointerGesture
    return slot?.kind === kind ? slot.gesture as PointerGesturePayload<K> : undefined
  }

  /** Clear the slot only when its active kind is one of `kinds`. */
  private clearPointerGestureIf(...kinds: PointerGesture['kind'][]): void {
    const slot = this.pointerGesture
    if (slot !== undefined && kinds.includes(slot.kind)) this.pointerGesture = undefined
  }

  /** Invalidate every fullscreen press/release latch at an ownership or
   * surface boundary. A gesture captured by one owner must never be
   * interpreted by a later modal, session, or screen. */
  private clearFullscreenPointerGestures(): void {
    this.pointerGesture = undefined
    this.worktreeDock?.clearPointerGesture()
  }

  /** Flows waiting behind the active one (FIFO; shown on settle). */
  private readonly questionQueue: QuestionState[] = []
  /** The active Save Location prompt, if any (one on screen at a time). */
  private activeSaveLocation: SaveLocationState | undefined
  /**
   * The single OPTIONAL editor-seat tenant (Phase 3A / PR-B): 0 or 1 valid
   * records owned by a private Client-local caller. The three BLOCKING owners
   * above outrank it; it only ever occupies the seat while none of them is
   * live, and it is PARKED (never closed, never re-created) across them.
   */
  private optionalSeat: OptionalSeatRecord | undefined
  /**
   * Monotonic request revision: the transient supersession fence for a
   * SYNCHRONOUSLY re-entrant `create()` / previous-owner `close()`. It is not
   * a second tenant slot and not a session authority — a request whose
   * revision is no longer the newest must abandon its candidate instead of
   * installing over the newer request.
   */
  private optionalSeatRevision = 0
  /** The raw transcript window as delivered by the runtime; `messages` is the
   * active Side display projection of this same window. */
  private rawTranscriptMessages: readonly TranscriptMessage[] = []
  private inheritedHistoryFacts: TranscriptInheritedHistoryFacts | undefined
  private inheritedHistoryFolded = false
  private lastCommittedInheritedFolded = false
  /** Live-only tool-call previews; never part of the folded transcript or
   * Focus activity state. The runner replaces this snapshot on each coalesced
   * transcript repaint. */
  private streamingToolPreviews: readonly StreamingToolPreview[] = []
  /** Monotonic display order captured at the accepted Shell gesture. */
  private localShellAcceptedOrder = 0
  /** The latest todo/write snapshot; rendered as a panel when visible. */
  private todoItems: readonly TodoItem[] = []
  /** Ctrl+T: whether the todo panel between transcript and editor is shown. */
  private todoPanelVisible = false
  /** Fullscreen click on the todo panel (or the panel's own expand verb):
   * whether the panel shows the FULL list or the compact five rows. */
  private todoExpanded = false
  /** Until this timestamp, todo-target clicks are coalesced into the
   * previous gesture (see {@link TODO_CLICK_COALESCE_MS}); a click on
   * any OTHER target resets it. */
  private todoClickCoalesceUntil = 0
  /** The todo panel Text; empty when hidden. */
  private readonly todoPanel: Text
  /**
   * The persistent dock strip directly above the todo panel: the todo
   * summary. Empty lines drop out entirely.
   */
  private readonly dock: Text
  /**
   * The goal line between the todo panel and the queue pane: `goal ● …`
   * rendered only while a goal is set (display-only).
   */
  private readonly goalLine: Text
  /** Job records retained for the footer/runtime compatibility mirror. */
  private dockTasks: readonly { id: string; label: string; status: string; kind?: string }[] = []
  /** Live child subagents (continuable or running one-shot) for the footer badge (never jobs records). */
  private dockAgents: readonly { id: string; label: string; activity: string }[] = []
  /**
   * The queued-input pane below the todo panel: a border rule plus one
   * `❯ text` row per pending message and a dim hint. Renders nothing while
   * the queue is empty.
   */
  private readonly queuePane: DockQueue
  /** Main-only Worktree Dock directly above the extension/todo Dock. */
  private readonly worktreeDock: DockWorktree
  /** The semantic queued pending-input occurrences for the active subject. */
  private queueItems: readonly QueueItem[] = []
  /** The cached Queue layout/model signature (zero-churn geometry sync). */
  private lastQueueLayoutKey = ''
  /** True once the constructor has created every chrome component the Queue
   * layout measures (guards early keybinding/editor callbacks). */
  private queueLayoutReady = false
  /** Activity of the same pending-input subject shown in queueItems. */
  private queueRunning = true

  /** Whether any job/subagent is running/stopping. */
  private tasksActive = false
  /**
   * Parked human-required Question attention (M3-3B addendum §11): a hidden
   * actionable Question must arm the Task Center trigger and keep the keyboard
   * reopen path (`↓` Quick / `/tasks` Full) reachable even when no Job or
   * Subagent is running. It is deliberately NOT part of the active-work count.
   */
  private questionAttentionCount = 0
  /** Active Schedules bound to the Main Session; independent of tasksActive. */
  private scheduledTaskCount = 0
  /** Independent Task Center counts; footer consumes this through status. */
  private taskSummary: TaskBrowserSummary = {
    runningAgents: 0,
    totalAgents: 0,
    runningJobs: 0,
    totalJobs: 0,
    failedAttention: 0,
    failedTotal: 0,
  }
  /** Legacy direct setters have no terminal totals; production runtime sets this. */
  private taskSummaryRich = false

  /**
   * The seat currently owning keyboard focus, derived from the ACTUAL
   * focused capturing surface (follow-up P1): any capturing overlay — not
   * just question/approval — reports 'overlay' while it owns the screen.
   * `none` means nothing captures input (a stopped surface or a focus
   * that belongs to no seat).
   */
  private focusSeat: 'editor' | 'overlay' | 'editor-panel' | 'none' = 'editor'
  /** The seat value the snapshot last published (mutation guard for the
   * microtask-coalesced publish below). */
  private publishedFocusSeat: 'editor' | 'overlay' | 'editor-panel' | 'none' = 'editor'
  /** A focus-seat change publishes through one coalesced microtask so a
   * burst of mount/close calls in one tick delivers ONE snapshot update. */
  private focusSeatPublishScheduled = false
  /** Re-entrancy guard for syncSurfaceGeometry (review finding 4): a
   * resize callback can fire while a width change is already being
   * applied; the nested call is dropped. */
  private syncingSurfaceGeometry = false
  /** M5: the last width the command surface was refreshed for. */
  private lastCommandWidth = 0
  /** M5: the terminal-resize callback (the command surface refresh). */
  private readonly onTerminalResize: (() => void) | undefined
  /** PR2: the semantic Workflow card action sink (member open / scoped
   * agent browse), resolved by the HOST. */
  private readonly onWorkflowAction: ((action: WorkflowAction) => void) | undefined

  /** Whether the Ctrl+O expansion master switch is on. */
  isTranscriptDetailExpanded(): boolean {
    return this.transcriptDisclosure.isTranscriptDetailExpanded()
  }

  /** Reveal the pending plan-review card when the projection switches back to
   * the regular surface (moved with the projection commit in Phase 2B). */
  private revealPlanReviewCardIfPending(): void {
    if (!this.planReviewRevealPending || this.fullscreen !== undefined) return
    const planState = this.activeQuestions
    if (planState === undefined || !this.questionFlowIsLive(planState) || !planState.flow.isPlanReviewFlow()) {
      this.planReviewRevealPending = false
    } else {
      this.revealPlanReviewCardOnRegular(planState, false)
    }
  }

  /** Render the transcript chrome rows (window hint + transient notice) into
   * messagesView on a structural rebuild, or report the committed height. */
  private renderTranscriptChrome(mount: boolean): number {
    let chromeHeight = this.transcriptChromeHeight
    if (mount) {
      chromeHeight = 0
      if (this.transcriptWindowHint !== '') {
        const hintText = color.textDim(this.transcriptWindowHint)
        const hint = new TranscriptGutterComponent(new Text(hintText, 0, 0, undefined, layoutSelectionRowsForText(hintText)))
        this.messagesView.addChild(hint)
        chromeHeight += hint.render(this.terminal.columns).length
      }
      if (this.notifyText !== '') {
        // The notice text is caller/Host-supplied (a Task Browser Stop or a
        // Subagent interrupt settlement embeds the official Job/Subagent
        // label, and an Error.message may carry arbitrary bytes), so it
        // crosses ONE display boundary here — before the theme's own
        // styling — and is projected to a single SAFE physical row. The
        // STORED notice (`notifyText` / `currentNotice()`) stays the
        // caller's raw string: this is the render projection, never a
        // rewrite of the notice or of `notify()`'s public semantics.
        const noticeText = sanitizedPhysicalLine(this.notifyText)
        const line = this.notifyKind === 'info'
          ? color.textDim(`ℹ ${noticeText}`)
          : color.error(`✗ ${noticeText}`)
        const notice = new TranscriptGutterComponent(new Text(line, 0, 0, undefined, layoutSelectionRowsForText(line)))
        this.messagesView.addChild(notice)
        chromeHeight += notice.render(this.terminal.columns).length
      }
    }
    this.transcriptChromeHeight = chromeHeight
    return chromeHeight
  }

  setTranscriptDetailExpanded(expanded: boolean): void {
    if (this.transcriptDisclosure.isTranscriptDetailExpanded() === expanded) return
    this.transcriptViewport.clearFocusLiveHeightState()
    this.transcriptDisclosure.setTranscriptDetailExpanded(expanded)
    this.transcriptProjection.rebuildMessages('focus-disclosure')
    this.refreshSettingsWorkspaceFacts()
    this.requestRender()
  }

  /** Fullscreen (alt-screen) instance; absent in regular mode. */
  private fullscreen: TuiAltScreen | undefined
  private fullscreenTransitionDepth = 0
  /** The fullscreen mouse-wheel step (transcript lines per wheel event).
   * A Client runtime preference: the fork's `wheelScrollLines` is a
   * constructor-time alt-screen option, so this value feeds the NEXT
   * TuiAltScreen mount — a change while fullscreen is active applies on
   * the next fullscreen re-entry (v1 semantics, never a private-field
   * hack on the live alt screen). */
  private wheelScrollLines = 1
  /** Per-screen scheme-report registrations, rebuilt on screen switches. */
  private schemeDisposers: (() => void)[] = []
  /** The transcript content height (welcome card + rows + hint/notify) measured
   * by the LAST rebuild/remeasure. `scrollToSearchTarget` reads it instead of
   * re-rendering the whole mounted view for every ordinary search jump. */
  private transcriptContentHeight = 0
  /** The window-hint + notify chrome rows as of the last rebuild. */
  private transcriptChromeHeight = 0
  /** Test-only structural/content invalidation counters. */
  private readonly transcriptPresentationDiagnostics: TranscriptPresentationDiagnostics = {
    setCalls: 0,
    structuralCommits: 0,
    contentCommits: 0,
    noopCommits: 0,
    dirtyBlocks: 0,
    mountReplacements: 0,
    rowMapRefreshes: 0,
    structuralFallbacks: 0,
    searchOwnerResolutions: 0,
  }
  /** Opt-in scroll-frame profiler (`DSH_TUI_SCROLL_PROFILE=1`, diagnosis
   * only). The mutable fields below accumulate one coalesced scroll frame;
   * every write is gated by `enabled`, so the disabled path is one boolean
   * check per stage. */
  private readonly scrollProfiler = createScrollRenderProfiler()
  private scrollFramePending = false
  private scrollFrameStart = 0
  private scrollFrameWriteMs = 0
  private scrollFrameBytes = 0
  private scrollFrameRowsRewritten = 0
  private scrollFrameRemeasureMs = 0
  /** The pre-wrap `terminal.write` (diagnostic builds only): restored in
   * dispose() so the opt-in instrumentation never outlives the app. */
  private scrollProfileOriginalWrite: ((data: string) => void) | undefined
  /** Read-only facade: the live History panel is owned by InputHistoryController;
   *  preserves the existing test cast reads of app.historyPanel without a field. */
  private get historyPanel(): HistoryPanel | undefined {
    return this.inputHistory.currentHistoryPanel()
  }
  private readonly historySearchRead: unknown
  private readonly historySearchDiag: Diag | undefined
  private readonly historySeatFactory: unknown
  /** Phase 3B / B3-B: the ONE History currentness bridge — the same closure the
   *  runner injected, invoked once per Ctrl+R open (never a stored scope). */
  private readonly captureHistoryScope: (() => HistoryOpenScope) | undefined
  /** M8: the overlay stacking graph (extracted from TuiApp — plan §13).
   * The broker owns the modal-stacking + question-suspension rules; the
   * host keeps the physical screen mounts. */
  private readonly overlayBroker: OverlayBroker
  /** Ordered geometry-sync hooks for the hosted overlays (Phase 1A). */
  private readonly hostedOverlayRegistry: HostedOverlayRegistry
  /** Narrow mount/host adapter passed to every hosted overlay/picker host. */
  private readonly overlayMountHost: OverlayMountHost
  private readonly actionCardsHost: ActionCardsHost
  private readonly sessionHubHost: SessionHubOverlayHost
  private readonly dockOverlays: DockOverlaysHost
  private readonly pickersHost: PickersHost
  /** Single owner of the temporary workspace screen lease and lifecycle. */
  private readonly workspaceLeaseHost: WorkspaceLeaseHost
  /** Job / Settings / Session / Schedule workspace launchers + tracked editors. */
  private readonly workspaceLaunchers: WorkspaceLaunchers
  /** Image / SVG / Output viewer launches and the SVG viewer source fence. */
  private readonly mediaViewersHost: MediaViewersHost
  /** Phase 2A: pure transcript message/tool-body renderers over the narrow
   *  host seam declared below. */
  private readonly transcriptMessageRenderer: TranscriptMessageRenderer
  /** Phase 2B: transcript disclosure, projection, and viewport owners. */
  private readonly transcriptDisclosure: TranscriptDisclosureStore
  private readonly transcriptProjection: TranscriptProjectionController
  private readonly transcriptViewport: TranscriptViewportAnchorController
  /** Phase 2C: transcript search lifecycle, presentation, and geometry owner. */
  private readonly transcriptSearch: TranscriptSearchController
  private get expandedOverride(): Map<TranscriptMessage, boolean> {
    return this.transcriptDisclosure.expandedOverrides()
  }
  private get subCallExpanded(): Set<string> {
    return this.transcriptDisclosure.subCallExpandedValues()
  }
  private get collapsedOccurrences(): Map<TranscriptMessage, Set<number>> {
    return this.transcriptDisclosure.collapsedOccurrences()
  }
  private get workflowDisclosure(): Map<string, WorkflowRunDisclosureState> {
    return this.transcriptDisclosure.workflowDisclosures()
  }
  private get messages(): readonly TranscriptMessage[] {
    return this.transcriptProjection.messages
  }
  private get localMessages(): LocalShellEntry[] {
    return this.transcriptProjection.localMessages
  }
  private get messageComponents(): Map<TranscriptMessage, MessageComponentEntry> {
    return this.transcriptProjection.messageComponents
  }
  private get mountedTranscriptBlocks(): readonly RenderedTranscriptBlock[] {
    return this.transcriptProjection.mountedTranscriptBlocks
  }
  private get visualFigureHandles(): Map<TranscriptMessage, Map<string, TranscriptVisualHandle>> {
    return this.transcriptProjection.visualFigureHandles
  }
  private get visualAssistantBodies(): Map<TranscriptMessage, TranscriptVisualBodyRecord> {
    return this.transcriptProjection.visualAssistantBodies
  }
  private get visualSelection(): { readonly message: TranscriptMessage; readonly ref: string } | undefined {
    return this.transcriptProjection.visualSelection
  }
  private get workflowHitsByMessage(): Map<TranscriptMessage, TranscriptWorkflowHits> {
    return this.transcriptProjection.workflowHitsByMessage
  }
  private get transcriptWelcomeHeight(): number {
    return this.transcriptProjection.transcriptWelcomeHeight
  }
  /** M8: still-owned plugin overlay leases (closed by the final dispose —
   * plan §13.3: leases are generation-scoped). */
  private readonly extensionOverlayLeases = new Set<import('./extension/public-types.ts').TuiOverlayHandle>()
  /** Phase 2: still-owned ADVANCED interactive overlay leases (closed by
   * the final dispose; re-mounted across fullscreen screen swaps). */
  private readonly advancedOverlayLeases = new Set<import('./extension/advanced-types.ts').AdvancedOverlayLease & { _remount(): void; _recompile(): void }>()
  /** Owned fullscreen companion panel overlay leases and their shells. */
  private readonly companionPanelOverlayLeases = new Set<CompanionPanelFullscreenLease>()
  private readonly companionPanelOverlayShells = new Set<ScrollableExtensionViewShell>()
  /** Physical remount callbacks per stable managed handle: a fullscreen swap
   * rebinds every remountable node by looking its callback up here. The ORDER
   * comes from the broker's CURRENT logical z-order, never a creation
   * ordinal. */
  private readonly overlayRemounts = new Map<OverlayHandle, () => void>()

  /**
   * The ONE registration authority for a remountable overlay's remount callback
   * (Phase 3A / PR-B). Registering it is not enough when the node's projection was
   * already detached. A fullscreen swap that runs INSIDE a node's own mount (a
   * plugin focus/blur callback) must therefore already SEE that node's remount
   * callback: `showOverlayOnHost` registers it from the ownership parameter
   * (`remount`) right after `prepareMount` minted the stable logical handle and
   * BEFORE the fork's physical mount, so the swap's own back→front remount pass
   * re-creates the projection in the CURRENT logical order. Recovering after the
   * fact is not equivalent: a projection created later can only be appended on
   * top of the overlays that are logically above it.
   */
  private registerOverlayRemount(handle: OverlayHandle, remount: () => void): void {
    this.overlayRemounts.set(handle, remount)
  }
  /** Phase 2: the live ADVANCED overlay wrappers (recompiled on terminal
   * resize so the plugin's render(ctx) sees the new geometry). */
  private readonly advancedOverlayWrappers = new Set<import('./extension/internal/advanced-overlay.ts').AdvancedOverlayComponent>()
  /** Phase 2: the ADVANCED normalized input capture route (wired by the
   * runner; consulted after host capturing flows + reserved keys). */
  private readonly advancedInputRoute: ((data: string) => 'consumed' | 'passed') | undefined
  /** Phase 3: the UNSTABLE raw input route (wired by the runner; consulted
   * BEFORE Host semantic routing — after the terminal pipeline has
   * reassembled and normalized the input; see UnstableRawInputEvent). */
  private readonly unstableInputRoute: ((data: string, surfaceId: string) => import('./extension/internal/unstable-input.ts').UnstableRawRouteResult) | undefined
  /** Phase 3: whether any raw capture is live (arms the fail-safe). */
  private readonly unstableInputsLive: (() => boolean) | undefined
  /** Phase 3: the raw capture registry revision (stale-press invalidation
   * for the fail-safe tracker). */
  private readonly unstableInputsRevision: (() => number) | undefined
  /** Phase 3: the Host emergency fail-safe release (triple-Esc). */
  private readonly unstableFailSafeRelease: (() => void) | undefined
  /** Phase 3: the fail-safe Esc-press stamps (timestamp + capture-session
   * revision; triple-Esc within the window at the SAME revision triggers
   * the release). */
  private unstableEscPresses: { at: number; revision: number }[] = []
  /** Phase 3: still-owned UNSTABLE mount leases (closed by the final
   * dispose; re-mounted across fullscreen screen swaps). */
  private readonly unstableMountLeases = new Set<import('./extension/unstable-types.ts').UnstableMountLease>()
  /** Phase 3: the UNSTABLE mount lease id counter. */
  private unstableMountCounter = 0
  // M8: the overlay graph (handles/dependents) lives in the broker — the
  // host reads it through the accessors below. The old private sets were
  // removed; every use now goes through this.overlayBroker.
  /** Footer state. */
  private status: StatusData = { model: '', cwd: '', branch: '', turns: 0, steps: 0 }
  /** Plan-mode badge state; appended to the header and footer when active. */
  private planMode = false
  /** The editor's normal border style, restored when plan mode ends. */
  private readonly editorBorder: (text: string) => string
  /** Welcome card shown above the transcript; renders nothing without facts. */
  private readonly welcomeCard = new WelcomeCard()
  /** Transient error line shown under the transcript; cleared by the next
   * repaint or after {@link TuiApp.NOTIFY_DURATION_MS}, whichever comes first. */
  private notifyText = ''
  /** Lightweight, persistent transcript-window hint; empty in latest mode. */
  private transcriptWindowHint = ''
  /** The last installed slash-command rows (host catalog + client command
   * contributions) — the headless-test read of the `/` menu source. */
  private installedCommandCompletions: readonly SlashCommand[] = []
  /** the inline attachment stager the command plane supplies
   * (read + stage through the ONE Client-local intake). `undefined` on an
   * assembly without an attachment plane — an inline acceptance then only
   * edits text, exactly like an inline skill reference. */
  private inlineAttachmentStager: import('./tui/interaction/autocomplete/inline-attachment.ts').InlineAttachmentStager | undefined
  /** Monotonic EDIT epoch of the host editor (bumped by every onChange —
   *  typing, deletion, paste, Undo, programmatic restore). An inline
   *  attachment acceptance captures it and re-checks it before any store
   *  write, so an edit+Undo round trip that restores the same text/cursor
   *  can never pass an equality-only fence (ABA). */
  private editorEditEpoch = 0
  /** The latest window metadata, retained so remapped key hints stay live. */
  private transcriptWindow: (TranscriptWindowState & { firstTurn?: number; lastTurn?: number; hasOlder?: boolean; hasNewer?: boolean }) | undefined
  /** Styling of the current notify line: info (default) is dim with a ℹ,
   * errors are red with a ✗. */
  private notifyKind: 'error' | 'info' = 'info'
  /** The pending auto-clear for {@link notifyText}, while one is armed. */
  private notifyTimer: NodeJS.Timeout | undefined
  /** How long a notify line stays before it auto-clears, in ms. */
  private static readonly NOTIFY_DURATION_MS = 8000
  /** The notify auto-clear window; injectable so tests stay fast. */
  private readonly notifyDurationMs: number
  /** Timestamp of the last Esc press, for the IDLE double-Esc cancel (a
   * busy agent cancels on a single Esc — pi parity). */
  private lastEscapeAt: number | undefined
  /** Idle double-Esc window in ms. */
  private static readonly ESCAPE_CANCEL_WINDOW_MS = 400
  /** M5-U-E: the two-press Host Editor `←←` window, measured from the FIRST
   *  eligible press with the monotonic clock. No timer is armed for it. */
  private static readonly LEFT_WORKSPACE_WINDOW_MS = 600
  /**
   * The agent-busy state pushed by the runner at turn/compaction
   * boundaries (pi parity): while busy, a SINGLE Esc stops the current
   * activity instead of arming the double-Esc cancel.
   */
  private busy = false
  /** Context compaction in flight: the working row shows "Compacting
   * context…" (summarizing) or "Applying compacted context…" (applying)
   * in place of the Working label until the matched compaction/end. */
  private compactionPhase: CompactionPhase = 'idle'
  /** The working row's turn-derived activity (setWorking input). */
  private workingActive = false
  /** Local submit acknowledgement (app/submission/ack.ts, plan D): the submission
   * work between the editor clearing and the FIRST authoritative DSH event
   * ('submit' → Submitting…, 'queued' → Queued…). A status driver for the
   * working row — never a synthetic transcript row. */
  private submitPendingDetail: SubmitPendingDetail | undefined
  /** Phase 4: the plugin working-message override (advanced host state). */
  private workingMessageOverride: string | undefined
  /** The effective key whose keyboard exit confirmation is armed. */
  private exitConfirmTrigger: ExitConfirmationTrigger | undefined
  /** Timestamp at which the current keyboard exit confirmation was armed. */
  private exitConfirmAt: number | undefined
  /** The keyboard exit-confirmation window in ms. A too-short window silently
   * misses a human-paced double press (0.6–1s apart), which reads as "the
   * confirmation doesn't work"; 3s allows time to read the footer prompt
   * before confirming. */
  private static readonly EXIT_CONFIRM_WINDOW_MS = 3000
  /** Issue #8: the effective exit window (injectable for tests). */
  private readonly exitConfirmWindowMs: number
  /** Issue #8: the footer instruction reflects the armed effective trigger
   * label while armed, and the instruction's
   * lifetime is EXACTLY the exit window (one shared timer, never a
   * lingering notify). */
  private exitConfirmTimer: NodeJS.Timeout | undefined
  /** Session workspace root for path relativization (Web relativizeToCwd). */
  private workspaceRoot: string | undefined
  /** The tool presentation bridge, wired by the runner to the live registry. */
  private readonly present: ToolPresenter | undefined
  /**
   * M6: the plugin keybinding resolver. Maps a RAW input sequence to a
   * plugin SEMANTIC action via the InputRouter's normalization — a plugin
   * never sees raw terminal data, only the normalized key → action. Wired
   * by the runner from the M5 KeybindingRegistry; undefined = no plugin
   * keybindings (the surface runs exactly as before).
   */
  private readonly pluginActionFor: ((key: import('./extension/public-types.ts').NormalizedKey) => import('./extension/public-types.ts').TuiAction | undefined) | undefined
  private readonly pluginActionIdFor: ((key: import('./extension/public-types.ts').NormalizedKey) => string | undefined) | undefined
  /** M6: the host-owned input precedence router (normalization + rules). */
  private readonly inputRouter: InputRouter
  /** The user-orchestrable keybinding manager (M0–M6): the semantic
   * action resolver + leader machine. Built by the constructor when the
   * runner did not inject one. */
  private readonly keybindings: HostKeybindingManager
  /** True only while the modal router feeds the leader machine; the callback
   * uses this narrow scope to reject non-inspection completions. */
  private modalInspectionLeader = false
  /** The semantic action → host method router (plan §9). */
  private readonly actionDispatcher: AppActionDispatcher
  /** M7: the transcript/tool renderer registry (optional). */
  private readonly renderers: RendererRegistry | undefined
  /** M9: the editor registry (optional). */
  private readonly editorRegistry: EditorRegistry | undefined
  /** Issue #7: the client-local clipboard delivery for fullscreen drag
   * selection — the shared independent-legs policy (terminal-client OSC 52
   * plus native/platform compatibility); undefined keeps the vendor's raw
   * OSC 52 write. */
  private readonly copySelection: ((text: string) => Promise<boolean>) | undefined
  private readonly onDeliveredFileDiagnostic: ((message: string, error: unknown) => void) | undefined
  private worktreePointerGeometryRevision = 0
  private readonly openExternalUrl: ((url: string) => void) | undefined
  private readonly readClipboardText: (() => Promise<string | undefined>) | undefined
  /**
   * P1-1: the renderer registry revision observed by the LAST render pass.
   * When the registry revision moves (a renderer registered/unloaded —
   * HMR, dynamic registration), the transcript message cache MUST be
   * rebuilt on the next render: the cache identity embeds the revision
   * (componentForMessage), but a plain repaint reuses the old cached
   * components. The check is O(1) per render (revisionOf()), and the
   * rebuild only re-runs renderers for entries whose identity changed.
   */
  private lastRendererRevision = -1
  /** The renderer-revision reconcile re-entrancy guard: `rebuildMessages()`
   * ends with `requestRender()`, and a renderer may bump the registry revision
   * inside `render()` — without this guard the two would recurse synchronously
   * until the stack overflowed. While set, a nested request only schedules the
   * physical frame. */
  private reconcilingRendererRevision = false
  /** M9: the editor seat holder (the atomic handoff + current occupant). */
  private readonly editorSeatHolder: EditorSeatHolder
  /** The durable-image loader (plan M8): optional, wired by the runner. */
  private readonly imageLoader: import('./client/media/image/loader.ts').ImageLoader | undefined
  /** PR-D: the Client-local SVG raster cache (optional; text fallback without it). */
  private readonly svgRasterLoader: SvgRasterLoader | undefined
  /** @see TuiAppOptions.draftImageStoreForTest — headless-test seam only. */
  readonly draftImageStoreForTest: import('./client/media/image/draft-store.ts').DraftImageStore | undefined
  /** @see TuiAppOptions.draftFileStoreForTest — headless-test seam only. */
  readonly draftFileStoreForTest: import('./client/media/attachment/file-draft.ts').DraftFileStore | undefined
  /** @see TuiAppOptions.draftImagePreviewSource — the production preview source. */
  private readonly draftImagePreviewSource: import('./client/media/image/types.ts').DraftImagePreviewSource | undefined
  /** @see TuiAppOptions.draftImagePreviewLiveDraft — live-draft reader. */
  private readonly draftImagePreviewLiveDraft: ((read: () => string) => void) | undefined
  /** @see TuiAppOptions.draftImagePreviewReserve — the synchronous pre-clear
   *  bridge reservation. */
  private readonly draftImagePreviewReserve: ((text: string) => (() => void) | undefined) | undefined
  /** @see TuiAppOptions.draftImagePreviewUndo — Store-owned undo leases. */
  private readonly draftImagePreviewUndo: import('./client/media/image/draft-store.ts').DraftImageUndoLeasePort | undefined
  /** The ONE first-party composer draft-image preview band. */
  private readonly draftImagePreview: DraftImagePreview
  /** Expanded preview-text cache (raw body + mode → wire text). */
  private draftPreviewTextCache: { raw: string; mode: string; text: string; hasPasteMarker: boolean } | undefined
  /** Occurrence cache for the exact expanded text (no per-frame re-scan). */
  private draftPreviewOccurrenceCache: { text: string; occurrences: readonly DraftImageOccurrence[] } | undefined
  /** Decision for the previewed LAST occurrence when a paste marker hides
   *  same-id occurrences (canRemove + raw-last mapping). */
  private draftPreviewRemovalCache: {
    raw: string
    expanded: string
    imageId: number
    startOffset: number
    endOffset: number
    canRemove: boolean
    lastVisible: boolean
  } | undefined
  /** The thumbnail fallback theme (plan M9): optional, wired by the runner. */
  private readonly imageTheme: ImageThumbnailTheme | undefined
  private readonly imageScope: (() => unknown) | undefined
  /** The busy indicator row directly above the editor border; idle renders nothing. */
  private readonly working: WorkingIndicator
  /** The structural icon palette (emoji | symbols | minimal). The runtime
   * source of truth — mutated ONLY through {@link setIconStyle}, never a
   * per-render settings read. */
  private iconStyle: IconStyle
  /** The fullscreen transcript ScrollView, for click hit-testing offsets. */
  private fullscreenScroll: ScrollView | undefined
  /**
   * The shared DisplayState derives Focus when its preset is `focus`; while
   * active, the transcript projection replaces each turn's intermediate
   * activity with a live Thought block (see tui/transcript/focus-projection.ts). The
   * WorkingIndicator is NEVER hidden by Focus — the two surfaces are
   * independent.
   */
  private readonly displayState: DisplayState
  /**
   * Members of every Work span the CURRENT projection really emitted as an
   * open container. Recomputed once per projection from the final blocks, not
   * from the canonical all-expanded structure: a raw row the projection emits
   * directly (a post-committed-answer Context, a disjoint fail-open row) is
   * never full-revealed by a Work it does not currently render inside. The
   * regular surface full-reveals these rows (no mouse ⇒ no per-card fold
   * affordance), so `Ctrl+O` can never be advertised as a card's expand key
   * while it actually collapses the Work span.
   */
  private openWorkRunMembers: ReadonlySet<TranscriptMessage> = new Set()
  /**
   * The CURRENT Focus projection's row ownership, published once from the final
   * blocks: materialized rows, independent raw rows, root-owned rows and the
   * Work owner of each nested row. It is a derived presentation index, never a
   * second transcript model, disclosure owner or durable state.
   */
  private focusProjectionFacts: FocusProjectionFacts | undefined
  /** Memoized Ctrl+O process/user boundaries for the current window + master. */
  private expandBoundaryMemo: { readonly messages: readonly TranscriptMessage[]; readonly master: boolean; readonly boundary: number } | undefined
  private userExpandBoundaryMemo: { readonly messages: readonly TranscriptMessage[]; readonly master: boolean; readonly boundary: number } | undefined
  /**
   * The Work owners effectively open in the CURRENT projection: manual owners,
   * the regular master's recent-turn bulk, and (regular Focus) the Work nested
   * in an effectively expanded Thought root. Recomputed once per projection so
   * rendering and the Preparing pass read an O(1) set; the temporary search
   * reveal is layered separately by {@link workSpanExpanded}.
   */
  private openWorkOwners: ReadonlySet<TranscriptMessage> = new Set()
  /** Increments on every committed transcript publication. Presentation memos
   * that read the whole window are keyed by it (the array identity alone is not
   * enough: a fold may mutate original row objects in place). */
  private transcriptPublicationEpoch = 0
  /** Rendered row heights per transcript block, for mouse hit-testing.
   * Message rows carry their message + attachment spans; Focus activity
   * rows carry the activity (the whole collapsed Thought block — and the
   * expanded header — is the toggle hit area, plan §17.1). */
  private messageRows: ReadonlyArray<FullscreenRowEntry> = []
  /** The terminal geometry of the LAST PAINTED frame (fullscreen only):
   * a zero-row probe rides the fullscreen layout root, and the fork
   * renders every layout child on EVERY frame, so these fields record
   * the geometry the screen actually shows — the paint-accurate
   * stale-frame reference for the destructive blank-row click (plan
   * §23.8; the question frame records its own render geometry the same
   * way). A click whose terminal geometry differs from the last paint
   * resolves against a frame the user never saw and is dropped —
   * regardless of rebuilds, which only SCHEDULE the paint. */
  private lastPaintColumns = 0
  private lastPaintRows = 0
  /** Model version stamped by the fullscreen paint probe for the Worktree Dock. */
  private lastPaintWorktreeVersion = -1
  /** The zero-row paint probe: mounted in the fullscreen layout root, so
   * every fork frame (all layout children render per frame) re-stamps
   * `lastPaintColumns`/`lastPaintRows` at the geometry the frame is
   * drawn with. */
  private readonly paintProbe: Component = {
    render: (width: number): string[] => {
      this.lastPaintColumns = width
      this.lastPaintRows = this.terminal.rows
      this.lastPaintWorktreeVersion = this.worktreeDock.modelVersion()
      return []
    },
    invalidate: () => {},
  }
  /** The last-painted fullscreen frame snapshot (mouse parity): committed
   * at the fork's onFramePainted boundary — the END of every painted
   * frame, after the layout pass has committed — so the press path can
   * resolve a click against the geometry the user actually SAW, never
   * re-measured live state (a re-measure between paint and press would
   * hand the click to a target the user never saw). The snapshot keeps
   * STABLE values only (heights, scroll state, per-row semantic
   * identities) — never references to objects that a later rebuild can
   * mutate. */
  private fullscreenPaintSnapshot:
    | {
        columns: number
        termRows: number
        /** The pinned chrome rows ABOVE the transcript: the header PLUS the
         * viewer subject bar. The name predates the subject bar (viewer UX
         * plan §4.3 keeps it to avoid churning the existing consumers); the
         * VALUE is the combined transcript-top offset. */
        headerHeight: number
        welcomeHeight: number
        footerHeight: number
        editorHeight: number
        workingHeight: number
        queueHeight: number
        worktreeDockHeight: number
        goalHeight: number
        todoHeight: number
        dockHeight: number
        /** PR-D: the painted footprint of the two widget zones. They are
         * pinned rows around the seat, so every bottom-anchored hit test
         * (the seat frame and the Todo/dock block) must subtract them. */
        widgetAboveHeight: number
        widgetBelowHeight: number
        /** Image UX PR1: the composer draft-image preview band's painted
         * height and last-painted `×` hit. The band is pinned between the
         * above widget zone and the editor seat; bottom-anchored hit tests
         * subtract it exactly like the other pinned chrome. */
        draftPreviewHeight: number
        /** The preview component's last-painted absolute top. The pinned
         * band can include a leading blank row, so the removal hit row must
         * be anchored to the component's own painted box, not reconstructed
         * from sibling heights. */
        draftPreviewTop: number
        /** The component's own painted hit-map height. */
        draftPreviewHitHeight: number
        draftPreviewRemoves: readonly DraftPreviewRemoveHit[] | undefined
        /** B4-A: the painted footprint of the first-party Task Quick band. It
         * is pinned BETWEEN the editor seat and the below widget zone, so every
         * bottom-anchored hit test must subtract it exactly like the widget
         * zones — otherwise the Todo/dock block and the Question frame bounds
         * shift by its height whenever the band is non-empty. */
        taskQuickHeight: number
        scrollTop: number
        viewportHeight: number
        /** The painted transcript projection: per-block semantic identity
         * + painted height + the per-row SEMANTIC hit identity (the
         * stable values the press-time identity record needs — the live
         * messageRows entries are mutable). The hit identity names the
         * row's actual action target (card toggle / PTC sub-call /
         * workflow run-phase-member / attachment / Focus owner collapse),
         * so a repaint that reinterprets the pressed row can never pass
         * the release fence. */
        rows: ReadonlyArray<FullscreenPaintedRow>
        /** The PAINTED viewer subject bar band (viewer UX plan §6.2): the bar's
         * own 0-based screen row and the navigation hit cells `[0, cells)`
         * exactly as drawn in THIS frame, plus the viewer subject/generation
         * they belong to. `undefined` on the main subject (zero rows). The
         * fullscreen `‹ back` gesture resolves ONLY against this band — the
         * subject bar is pinned chrome, never a transcript row hit. */
        viewerBack:
          | { top: number; cells: number; subjectId: string; generation: number }
          | undefined
      }
    | undefined

  /** Whether transcript geometry may have changed since the last fullscreen
   * paint-snapshot commit (perf plan §19 candidate 1). Raised by the only two
   * writers of the row map (`updateTranscriptGeometry` / `refreshMessageRows`),
   * by the async image-settle seam (a thumbnail invalidates without either),
   * and by a terminal resize (detected at the commit). A frame that only
   * scrolls or repaints chrome keeps the flag clear and reuses the committed
   * `rows` verbatim; chrome heights and scroll state are re-read fresh every
   * commit. The click-time live re-checks
   * (`handleFullscreenClick` / `completeQuestionTranscriptInspection`) still
   * call `refreshMessageRows` themselves, so the stale-frame release fence
   * keeps measuring live state exactly as before. */
  private fullscreenRowsDirty = true
  /** ONE exclusive terminal ownership at a time ($EDITOR or `/terminals`
   * attach): set synchronously at launch, cleared in the launch's `finally`
   * (success, failure or cancellation). */
  private exclusiveTerminalInFlight = false
  /** The active screen has completed its exclusive handoff and the external
   * terminal user holds the PTY. Physical screen stops must wait until the
   * exclusive operation settles and live presentation resumes. */
  private exclusiveTerminalHandoffCompleted = false
  /**
   * PR2/F1: set when a submission attempt settles while the external editor
   * is open. The editor's write-back is then STALE (the attempt settled the
   * composer) and must be discarded instead of resurrecting content.
   */
  private externalEditorStale = false
  /**
   * PR2/RFL009: an attempt ACCEPTED while the surface was stopped. The FULL
   * physical accepted commit — the recall/history bookkeeping AND the draft
   * clear — is deferred to the next start(): a stopped screen is never
   * cleared or repainted, but the accepted document must not survive the
   * restart as a live, submittable draft, and its recall row must exist
   * exactly once like any live acceptance.
   */
  private deferredAcceptedSettle: { readonly text: string; readonly remember: boolean } | undefined
  /**
   * The surface was STOPPED through the public lifecycle (stop/start), as
   * opposed to the external editor's temporary presentation suspension: only a
   * real stop makes the renderer inert for good.
   */
  private surfaceStopped = false
  /** The live session's auto-generated title, shown in the header when set. */
  private sessionTitleText = ''
  /** The mode-aware subagent viewer: while set, the editor bar shows the
   * child's draft (continuable) or a read-only placeholder (one-shot), the
   * editor border switches to the accent color, and the header-adjacent
   * viewer subject bar carries the child identity/activity — the transient
   * notify line is not the only signal. The SUBJECT BAR itself reads the
   * committed StatusSnapshot, never this field. */
  private viewerMode: SubagentViewerTarget | undefined
  /** The active side conversation surface (strictly exclusive with viewerMode). */
  private sideMode: SideSurfaceTarget | undefined
  /** The MAIN session's real draft, preserved while the viewer covers the
   * editor bar (restored on exit). Never written by viewer editing. */
  private mainDraftBeforeViewer: string | undefined
  /** Per-child unsent drafts (`childSessionId → text`): isolated from the
   * main draft, retained across viewer open/close cycles. */
  private subagentDrafts = new Map<string, string>()
  /** Per-side unsent drafts (`sideSessionId → text`). */
  private sideDrafts = new Map<string, string>()
  /** Bumped on every viewer open / close / child switch. Async viewer-
   * bound work (follow-up sends) captures it at start and refuses to
   * touch the surface once it changed. */
  private viewerGeneration = 0
  /** The display-subject PRESENTATION projection (M3-5 PR1): while a child
   * viewer is the display subject, the Session-owned presentation facts that
   * are otherwise durable MAIN state (todo list, session title, session
   * identity) are projected from the resolved child SessionStatus. The main
   * durable state stays untouched behind the projection and reappears with
   * its LATEST values when the projection is cleared. */
  private displaySubjectPresentation: DisplaySubjectPresentation | undefined
  /** The MAIN session identity the welcome card committed (restored as the
   * effective extension identity when no display-subject projection is set). */
  private mainSessionIdText: string | undefined
  private mainWorkspaceRootText: string | undefined

  constructor(terminal: Terminal, events: TuiAppEvents, options: TuiAppOptions = {}) {
    // The external-editor capability is a BOUND pair: the external-editor
    // action flow
    // routes through the owned-task entry, so an editor hook without the
    // runner would silently swallow the key. The type union already
    // forbids it at compile time; this catches runtime violations (plain
    // JS hosts, casts) loudly instead of failing silently.
    if (events.openExternalEditor !== undefined && events.runOwned === undefined) {
      throw new Error('openExternalEditor requires runOwned (the owned-task entry — AGENTS.md)')
    }
    // Resize-aware terminal wrapper (follow-up P1): the fork consumes the
    // terminal's resize callback INTERNALLY (its own requestRender), so
    // `app.requestRender` — where syncSurfaceGeometry lives — never fires
    // on a resize. The wrapper captures the onResize hook at start() and
    // funnels it through the app's geometry mirror, so a width change
    // re-bakes the width-budgeted outlets (dock/footer) and re-merges the
    // chrome immediately instead of keeping the old segment set baked at
    // the stale width.
    //
    // Receiver fidelity (review finding 3): callable members are bound to
    // the TARGET — `this.terminal` consumers (both TuiMainScreen and
    // TuiAltScreen) and any captured-method callback must observe the
    // implementation's own `this`, never the Proxy receiver. Getter-only
    // members (columns/rows) read through the target.
    const resizeAware: Terminal = new Proxy(terminal, {
      get: (target, prop, receiver) => {
        if (prop === 'start') {
          return (onInput: (data: string) => void, onResize: () => void): void => {
            target.start(onInput, () => {
              // The app may be disposed before the terminal stops.
              if (!this.disposed) {
                // The grant changed: the Exit Choice's last-painted action set
                // no longer describes the viewport. No option may be confirmed
                // until the next paint recomputes the real operability.
                this.pickersHost.invalidateActionsOnResize()
                this.syncSurfaceGeometry()
              }
              onResize()
            })
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    // The managed graphics handle is created ONCE per physical terminal, from
    // the real terminal the screens will write through, and both screens plus
    // every first-party graphics consumer share the SAME facade/Core. The
    // startup `PI_IMAGE_PROTOCOL` preference chooses the candidate ORDER
    // exclusively; each candidate still applies its own real admission, and an
    // explicit preference never becomes a fabricated capability. Invalid
    // configuration throws here, before any graphics owner exists.
    //
    // auto:    Native Kitty -> ONE Zellij negotiated -> native tmux SIXEL ->
    //          tmux virtual Kitty -> Direct SIXEL (the existing order).
    // kitty:   Native Kitty -> Zellij negotiated -> tmux virtual Kitty.
    // sixel:   Zellij negotiated -> native tmux SIXEL -> Direct SIXEL, and the
    //          Zellij handle sends no Kitty probe.
    // iterm2:  no managed handle; a Direct terminal keeps the legacy path.
    // none:    no managed handle and every consumer paints text.
    this.imageProtocolPreference = imageProtocolPreference(process.env)
    let graphics: ImageGraphics | undefined
    switch (this.imageProtocolPreference) {
      case 'none':
      case 'iterm2':
        break
      case 'kitty':
        graphics = createNativeKittyGraphics(resizeAware)
          ?? createZellijNegotiatedGraphics(
            resizeAware,
            process.env,
            () => this.requestRender(),
            () => this.settleThumbnailRender(),
          )
          ?? createTmuxKittyGraphics(resizeAware, {}, process.env, () => this.requestRender())
        break
      case 'sixel':
        graphics = createZellijNegotiatedGraphics(
          resizeAware,
          process.env,
          () => this.requestRender(),
          () => this.settleThumbnailRender(),
        )
          ?? createTmuxSixelGraphics(resizeAware, process.env, () => this.settleThumbnailRender())
          ?? createDirectSixelGraphics(resizeAware, process.env, () => this.settleThumbnailRender())
        break
      case 'auto':
        graphics = createNativeKittyGraphics(resizeAware)
          // ONE Zellij candidate handle decides Kitty > SIXEL > text from the
          // live pane answers. It must come before both tmux and every other
          // SIXEL factory so two Zellij writers can never compete.
          ?? createZellijNegotiatedGraphics(
            resizeAware,
            process.env,
            () => this.requestRender(),
            () => this.settleThumbnailRender(),
          )
          // Native tmux SIXEL owns the pane's own DCS before the tmux virtual
          // Kitty factory gets a chance: a real Sxl client outranks a pending
          // U1 probe, while a live known-U1 Kitty/Ghostty facility keeps its
          // fixed precedence inside the factory (which then returns undefined).
          ?? createTmuxSixelGraphics(resizeAware, process.env, () => this.settleThumbnailRender())
          ?? createTmuxKittyGraphics(resizeAware, {}, process.env, () => this.requestRender())
          // Direct SIXEL is the LAST candidate and never a fallback: a managed
          // Kitty handle keeps precedence even while its own admission is
          // pending/denied, and a statically excluded topology returns no
          // handle at all (no DA1 subscription, no encoder, no output).
          // The SIXEL owner's settle is a PIXEL settle: it changes the body
          // height of the cards that own the raster, so it goes through the
          // SAME seam the loader settles use (mark the fullscreen row map
          // dirty, then repaint).
          ?? createDirectSixelGraphics(resizeAware, process.env, () => this.settleThumbnailRender())
        break
    }
    this.graphics = graphics
    this.terminal = graphics?.terminal ?? resizeAware
    // A revoked tmux admission refuses a whole managed physical batch from
    // inside `Terminal.write()` (the fork screens call it from a render timer,
    // where a throw would become an uncaughtException and kill the process).
    // This boundary covers the virtual Kitty facade and the native tmux SIXEL
    // write gate; both throw the same precise `TmuxGraphicsRevokedError`, which
    // it converts into one safe text frame: the admission is already latched
    // revoked, so every consumer's next render sees
    // `effectiveImageProtocol() === null` and repaints text instead of
    // placeholders. The refused batch itself wrote nothing managed, and any
    // OTHER write error keeps propagating unchanged.
    if (graphics?.mode === 'tmux-virtual' || (graphics?.mode === 'sixel' && isTmuxSixelTerminal(graphics.terminal))) {
      const virtual = graphics.terminal as Terminal & { write: (data: string) => void }
      const facadeWrite = virtual.write.bind(virtual)
      virtual.write = (data: string): void => {
        try {
          facadeWrite(data)
        } catch (error) {
          if (!(error instanceof TmuxGraphicsRevokedError)) throw error
          // The refused batch wrote no managed command, and the component
          // caches were already dropped by the latching admission, so the next
          // frame paints text. It must be a FORCED full repaint: the refused
          // write threw inside `doRender()`, before the screen committed this
          // frame's lines, so a differential retry would diff against a frame
          // the terminal never received. Scheduled on the next tick because the
          // screen is still inside `doRender()` here.
          process.nextTick(() => this.requestRender(true))
        }
      }
    }
    // Scroll profiler (diagnostic, DSH_TUI_SCROLL_PROFILE=1): time write
    // calls and count the per-frame rewrite volume on the SAME terminal
    // instance both screens write through. Disabled builds never wrap.
    if (this.scrollProfiler.enabled) {
      const profiled = this.terminal as Terminal & { write: (data: string) => void }
      const originalWrite = profiled.write.bind(profiled)
      this.scrollProfileOriginalWrite = originalWrite
      profiled.write = (data: string): void => {
        const start = performance.now()
        originalWrite(data)
        this.scrollFrameWriteMs += performance.now() - start
        this.scrollFrameBytes += Buffer.byteLength(data, 'utf8')
        let erases = 0
        for (let index = 0; index < data.length; index += 1) {
          if (data.charCodeAt(index) === 0x1b && data.startsWith('\x1b[2K', index)) erases += 1
        }
        this.scrollFrameRowsRewritten += erases
      }
    }
    this.events = events
    this.displayState = options.displayState ?? { preset: 'full' }
    this.iconStyle = options.iconStyle ?? 'emoji'
    // The terminal presentation controller owns the progress/cwd protocol
    // state. `this.terminal` is final above, while the status store is
    // assigned below: construction stores the host/config references only and
    // invokes no query, write or observer callback; the first controller use
    // is the first immediate constructor call path (buildActionHost).
    this.terminalPresentation = new TerminalPresentationController(
      {
        isDisposed: () => this.disposed,
        currentPhase: () => this.statusStore.snapshot().activity.phase,
        compactionPhase: () => this.compactionPhase,
        taskActivity: () => this.taskSummaryRich
          ? { runningJobs: this.taskSummary.runningJobs, runningAgents: this.taskSummary.runningAgents }
          : undefined,
        agentInputWaitActive: () => this.agentInputWaitActive(),
      },
      {
        terminal: this.terminal,
        ternTerminal: options.ternTerminal === true,
        initialProgressActive: options.initialTerminalProgress === true,
        initialMode: options.terminalProgressMode ?? DEFAULT_TERMINAL_PROGRESS_MODE,
        onProgramStatus: options.onProgramStatus,
      },
    )
    // The theme/auto-theme controller owns the theme selection/observation
    // state. Construction stores the host queries and field defaults only:
    // every adapter below is a lazy live read, so nothing is queried, cached
    // or written before the status store and screen exist.
    this.themeController = new ThemeAutoThemeController({
      isDisposed: () => this.disposed,
      isSurfaceStopped: () => this.surfaceStopped,
      activeScreen: () => this.activeScreen,
      usesSharedBackgroundProbe: () => {
        const graphics = this.graphics
        return graphics !== undefined && (graphics.mode === 'sixel' || graphics.mode === 'zellij-negotiated')
      },
      startOwnedAutoThemeFlight: () => this.startOwnedAutoThemeFlight(),
      applyDetectedTheme: (theme) => this.applyTheme(theme),
      autoThemeEnvironment: () => ({ optOut: themeOptOut(), colorFgBgTheme: detectThemeFromColorFgBg() }),
      installedTheme: () => currentPalette === darkColors ? 'dark' : currentPalette === lightColors ? 'light' : undefined,
    })
    this.onTerminalOwnership = options.onTerminalOwnership
    this.restoreTerminalTitle = options.restoreTerminalTitle
    this.extensionHost = options.extensionHost
    this.onTerminalResize = options.onTerminalResize
    this.onWorkflowAction = options.onWorkflowAction
    // B4-B: the typed Quick task and Full Center routes (see field docs).
    this.quickTaskSelect = options.onQuickTaskSelect
    this.quickTaskOpenFull = options.onQuickTaskOpenFull
    this.quickTaskProbe = options.onQuickTaskProbe
    this.quickTaskLeave = options.onQuickTaskLeave
    this.canProbeQuickTerminals = options.canProbeQuickTerminals
    this.footerModelOpen = options.onFooterModelOpen
    this.footerModelAvailable = options.footerModelAvailable
    this.footerTasksOpen = options.onFooterTasksOpen
    this.footerTasksAvailable = options.footerTasksAvailable
    // M0: the unified status projection store. The runner passes its own
    // store; without one the app keeps an internal projection so the
    // footer always composes from a snapshot (headless tests drive it
    // through setStatus).
    this.statusStore = options.statusStore ?? new StatusStoreImpl(initialStatusSnapshot('0.0.0'))
    // The shared display state is the authority even for an externally
    // supplied store; seed its interaction section before the first frame.
    this.statusStore.update({ interaction: { displayPreset: this.displayState.preset } })
    // M0/M5: the store notify IS the footer's render path — every
    // ACCEPTED projection (activity, surface, view, host facts) re-renders
    // the composer. The old per-caller `projectActivity(); renderFooter()`
    // pairing left gaps (the P2 approval-open/close path mutated activity
    // WITHOUT a paired render, so run-state went stale until an unrelated
    // event repainted); the store's no-churn discipline keeps this
    // event-driven (a same-value refresh never notifies, never renders).
    // The viewer subject bar rides the SAME listener and the SAME committed
    // snapshot (viewer UX plan §4.2): the bar and the footer can never
    // describe different subjects, and no second subscription or state
    // machine is introduced.
    // The disposer is kept so dispose() drops the listener (a long-lived
    // externally supplied store must not retain the dead surface).
    this.statusStoreUnsubscribe = this.statusStore.subscribe(() => {
      this.renderViewerSubjectBar()
      // The composer's plan-mode hint follows the committed collaboration
      // fact (the same projection the footer badge reads): event-driven and
      // hydration commits both land here, so a pending selection from the
      // official plan projection is never mistaken for a committed mode.
      this.applyComposerPlanHint()
      // B4-B: the hidden-entry grant preflights the complete Footer with
      // `↓ view` enabled, so the grant does not depend on the Footer's
      // currently committed height. No post-compose convergence is needed.
      this.renderFooter()
    })
    this.footerItemRegistry = createBuiltinFooterRegistry()
    // M4: the extension host's configurable footer items join the catalog
    // as a live external source (resolved on demand — replace()/dispose()
    // show up on the next compose).
    this.footerItemRegistry.setExternalSource(this.extensionHost === undefined ? undefined : {
      ids: () => this.extensionHost!.footerItemIds(),
      definition: (id) => this.extensionHost!.footerItemDefinition(id),
    })
    // PR C: user-owned definitions use the ordinary item registry and
    // composer path. The source is replaced atomically by
    // setFooterCustomItems(), so a malformed settings entry cannot reach the
    // render callback. PR D: command items render ONLY the committed cache
    // (the runtime's onValue sink) — no cache, no placeholder, no spawn.
    this.footerCustomItems = new FooterCustomItemCatalog()
    this.footerCustomItems.setCommandValueSource({
      value: (id) => {
        const text = this.footerCommandItemValues.get(id)
        return text === undefined ? undefined : { kind: 'value', text }
      },
    })
    this.footerItemRegistry.setCustomSource(this.footerCustomItems)
    this.footerComposer = new FooterComposer(this.footerItemRegistry)
    // F-17: an invalidation batch re-bakes the outlets; the host then
    // re-merges its chrome rows so the new content reaches the screen.
    this.extensionHost?.setChromeRefresher(() => this.refreshChrome())
    this.notifyDurationMs = options.notifyDurationMs ?? TuiApp.NOTIFY_DURATION_MS
    this.exitConfirmWindowMs = options.exitConfirmWindowMs ?? TuiApp.EXIT_CONFIRM_WINDOW_MS
    this.workspaceRoot = options.workspaceRoot
    this.present = options.present
    this.pluginActionFor = options.pluginActionFor
    this.pluginActionIdFor = options.pluginActionIdFor
    this.advancedInputRoute = options.advancedInputRoute
    this.unstableInputRoute = options.unstableInputRoute
    this.unstableInputsLive = options.unstableInputsLive
    this.unstableInputsRevision = options.unstableInputsRevision
    this.unstableFailSafeRelease = options.unstableFailSafeRelease
    this.inputRouter = new InputRouter()
    // The keybinding manager (M0–M6): the app ALWAYS builds it (the
    // runner configures it afterwards through keybindingsManager() — user
    // overrides, safe mode, plugin rules), so the surface callbacks
    // (repaint, which-key footer, leader dispatch) are never lost. The
    // builtin defaults keep the surface behavior identical without any
    // runner wiring.
    this.keybindings = new HostKeybindingManager({
      // A keymap rebuild (user remap / safe mode / plugin sync) must
      // refresh BOTH the cached transcript fold hints (their RENDERED
      // key strings are baked into the components) and the footer/which-
      // key copy — a plain repaint reuses the cached components (review
      // finding). Guarded: the initial manager build runs before
      // messagesView exists.
      onInvalidate: () => {
        // A keymap rebuild changes the effective trigger identity; never
        // allow a confirmation armed under the old map to carry over. The same
        // rule applies to the transient Host Editor `←←` first-Press latch.
        this.clearExitConfirmation()
        this.clearLeftWorkspaceArm()
        if (this.messagesView !== undefined) {
          this.refreshTranscriptWindowHint()
          this.transcriptProjection.rebuildMessages('theme-keymap')
        }
        // The footer copy is DERIVED from the effective keymap too (the
        // `↓ view` affordance gate), so a rebuild must RECOMPOSE it here —
        // a plain repaint would keep the previous text until some unrelated
        // geometry or status change. Guarded: the initial manager build runs
        // before the footer text exists.
        if (this.footer !== undefined) this.renderFooter()
        if (this.worktreeDock !== undefined) this.renderWorktreePane()
        this.syncQueueLayout(this.terminal.columns, this.terminal.rows)
        this.clearPointerGestureIf('worktree-dock')
        this.worktreeDock?.clearPointerGesture()
        this.requestRender()
      },
      onLeaderStateChange: () => this.renderFooter(),
      onLeaderActivate: (action, key) => {
        // Phase 3B / B1-B: while a Job workspace owns the physical screen, the
        // EFFECTIVE Find action is a JOB-LOCAL Find. It is consumed HERE, before
        // any modal-inspection/viewer guard and BEFORE `dispatchResolvedAction`,
        // so the global Transcript search handler is never entered (and no
        // fork search overlay is opened) — the leader completion is not a
        // "dispatch then repair" path.
        const jobWorkspace = this.workspaceLeaseHost.currentJobWorkspace()
        if ((action === 'app.transcript.search' || action === 'app.transcript.search.view')
          && jobWorkspace !== undefined) {
          jobWorkspace.panel.openFind()
          return true
        }
        // A response modal may arm the shared leader machine, but only the
        // explicit inspection plane can complete there. Return consumed=true
        // for blocked actions so their completion key cannot become answer
        // text or a Question/Approval response after this callback returns.
        if (this.modalInspectionLeader
          && !MODAL_INSPECTION_ACTIONS.includes(action as AppKeybindingId)) {
          return true
        }
        // M6: a leader sequence must never bypass the viewer's
        // parent-action guard — a `<leader>X` binding of a parent action
        // (e.g. app.input.steer) is inert inside the continuable viewer,
        // exactly like the direct key (plan §1.2/M1).
        const target = this.viewerMode
        if (target !== undefined
          && isViewerAccessInteractive(resolveViewerAccess(target.mode, target.access))
          && VIEWER_BLOCKED_PARENT_ACTIONS.has(action as AppKeybindingId)) {
          return true
        }
        // A leader completion is another TRIGGER of the same semantic
        // action and MUST obey the action's context predicate — never a
        // predicate bypass (convergence §4.7: `<leader>t` opens the task
        // browser only when the direct ↓ affordance would). A
        // predicate-failed completion is reported as NOT consumed so the
        // completing key falls through (never fires the action out of
        // context).
        if (!this.keybindings.canActivate(action as AppKeybindingId, this.keybindingContext())) {
          return false
        }
        // The dispatch result propagates to the feed consumer: an action
        // that DECLINES (pasteMedia without a handler, unbound history
        // search) must fall through like a direct key — the completing
        // key is NOT consumed by the sequence (review finding).
        const leaderKey = this.keybindings.leaderMachine()?.leaderKey
        const trigger = action === 'app.exit.request' && leaderKey !== undefined
          ? {
              identity: `leader:${leaderKey}:${key}`,
              key,
              label: formatLeaderSequence(key),
              leaderKey,
              clearsDraft: key === 'ctrl+c',
            }
          : undefined
        return this.dispatchResolvedAction(action as AppKeybindingId, '', key, trigger)
      },
      // A user remap/disable of app.input.submit must REALLY move/remove
      // the editor's submission: the fork editor routes the submit key
      // through its OWN tui.editor.submit binding (X037 — deliberately NOT
      // tui.input.submit: keybindings are process-global and a remap there
      // would leak into every plain Input — search boxes, question
      // free-text, pickers), so we sync the effective keys there. Empty =
      // the action is disabled (no key submits; plain Enter becomes inert).
      // tui.input.submit is reset to its builtin default in the same write:
      // a pre-X037 instance (or test) may have left a remap behind.
      onEditorSubmitSync: (keys) => {
        // Re-vendor lifecycle follow-up P3 (review P2): the callback only
        // COMPUTES the app's effective submit keys. Committing them to
        // the PROCESS-GLOBAL fork keybindings is restricted to the owner
        // of the process slot — a mere CONSTRUCTED app must be
        // read/compute-only, or the constructor of a second TuiApp would
        // repaint the singleton (builtin 'enter') under a running app
        // BEFORE the start() guard rejects it.
        if (this.disposed) return
        this.editorSubmitKeys = [...keys]
        if (!this.processTuiSlotClaimed) return
        this.syncForkEditorSubmitKeys()
      },
    })
    this.actionDispatcher = new AppActionDispatcher(this.buildActionHost())
    this.renderers = options.renderers
    this.editorRegistry = options.editorRegistry
    this.copySelection = options.copySelection
    this.onDeliveredFileDiagnostic = options.onDeliveredFileDiagnostic
    this.openExternalUrl = options.openExternalUrl
    this.readClipboardText = options.readClipboardText
    this.hostedOverlayRegistry = new HostedOverlayRegistry()
    this.overlayBroker = new OverlayBroker({
      question: () => this.activeQuestions,
      saveLocation: () => this.activeSaveLocation,
      approval: () => this.approvals.activeSuspension(),
      // The close path re-derives the final seat from the LIVE surface: a
      // restored dependent capturing overlay keeps keyboard ownership; the
      // editor owns it only when no capturing overlay remains.
      reconcileFocusSeat: () => {
        this.publishFocusSeat()
        // A suppressed/covered projection skips the resize rebind; the broker's
        // close/reveal reconciliation is the LAST post-transition point, so a
        // projected overlay that just became frontmost gets its live geometry
        // here even though the reveal only requested a fork frame repaint.
        this.hostedOverlayRegistry.syncAllGeometries()
      },
      focusSeatOwner: () => this.focusSeatOwner(),
    })

    this.tui = new TuiMainScreen(
      this.terminal,
      undefined,
      undefined,
      sixelScreenPortOf(this.graphics),
    )
    // The host default editor is the TuiEditor subclass: kimi parity for
    // `@dir/` mention completion (Tab-accepting a directory reopens the
    // dropdown at its children; Esc closes it without re-triggering). Its
    // render requests route through TuiApp.requestRender so the editor's
    // own state changes — above all the ASYNC autocomplete commit, which
    // fires long after the keystroke that started it — always repaint the
    // CURRENTLY ACTIVE screen (the captured main screen is stopped in
    // fullscreen; routing there left a hidden-but-active dropdown).
    this.editor = new TuiEditor(this.tui, editorTheme, {
      requestRender: (force) => this.requestRender(force),
    })
    this.editor.onVisualLayoutRendered = (layout) => {
      const previous = this.quickHintLastEditorLayout
      const downHintOwnerEligible = this.keybindings.keysFor('app.tasks.open').includes('down')
        && this.quickDownOwnerEligible()
      // The candidate the paint must track is the ROUTE's own admission, not
      // the raw visual-line boundary: the Editor publishes its classifier
      // answer with every render (`downEligible`), so an editor-internal flip
      // that leaves the boundary unchanged (returning from history browse to
      // the draft) still reads as a candidate change and recomposes the Footer.
      const previousCandidateEligible = previous?.downHintOwnerEligible === true
        && previous.downEligible === true
      const candidateEligible = downHintOwnerEligible && layout.downEligible
      const candidateChanged = previousCandidateEligible !== candidateEligible
      const renderedGeometryChanged = previous !== undefined
        && (previous.physicalWidth !== layout.physicalWidth
          || previous.layoutWidth !== layout.layoutWidth
          || previous.editorRows !== layout.editorRows)
      const boundaryMismatch = downHintOwnerEligible
        && this.taskQuickPaintedBoundary !== layout.onLastVisualLine
      this.quickHintCurrentEditorLayout = layout
      this.quickHintLastEditorLayout = { ...layout, downHintOwnerEligible }
      this.taskQuickPaintedBoundary = layout.onLastVisualLine
      if (this.footerCompositionInProgress) return
      if (candidateChanged || renderedGeometryChanged || boundaryMismatch) {
        this.scheduleQuickHintCompose({
          physicalWidth: layout.physicalWidth,
          onLastVisualLine: layout.onLastVisualLine,
        })
      }
    }
    // X063 events publish post-transition boundary facts. A navigation event
    // only needs a Footer compose when the raw boundary flips; transient mode
    // reasons always compose because they can change Down ownership without
    // moving the cursor. Text edits invalidate the rendered snapshot; the next
    // Editor render republishes the exact layout boundary.
    this.editor.onVisualLineBoundaryChanged = (reason, onLastVisualLine) => {
      this.editor.consumePointerBrowseExit(reason)
      if (reason === 'navigation' && onLastVisualLine === this.taskQuickPaintedBoundary) return
      this.taskQuickPaintedBoundary = onLastVisualLine
      this.quickHintCurrentEditorLayout = undefined
      if (this.quickHintLastEditorLayout !== undefined) {
        this.quickHintLastEditorLayout = {
          ...this.quickHintLastEditorLayout,
          onLastVisualLine,
          // The event's boundary is a FRESH fact, so re-ask the ONE classifier
          // (the same call the admission predicate makes, with this boundary
          // known) and keep the candidate baseline in step with it — otherwise
          // the next render would report a transition the Footer already
          // painted and compose a second time for it.
          downEligible: this.editor.canEnterTaskQuickFromDown(this.terminal.columns, onLastVisualLine),
        }
      }
      this.scheduleQuickHintCompose({
        physicalWidth: this.terminal.columns,
        onLastVisualLine,
      })
    }
    this.editorBorder = this.editor.borderColor
    // The SCOPED submit bridge: the fork acquires the host reservation before
    // its clear (onBeforeSubmitClear) and runs the returned release in a
    // finally after the synchronous clear + onSubmit dispatch. The host keeps
    // no array/counter of these — one gesture, one release.
    this.editor.onMaySubmit = (text) => {
      // The ONE refusal that must land BEFORE the fork clears: a pasted image
      // path whose attachment read is still in flight. No clear, no Undo
      // retirement, no history/ack/writer; the draft stays editable and the
      // user retries after the read settles.
      if (this.terminalPastedPath?.blocksDelivery(text) === true) {
        this.notify(PASTE_PENDING_NOTICE, 'info')
        return false
      }
      // PR2: the SYNCHRONOUS admission runs while the fork still holds the
      // document. A `'held'` verdict proves the application registered the
      // attempt and started the delivery itself — returning false keeps the
      // fork from clearing the draft (its Undo history and paste registry
      // stay usable until the accepted settlement). `'legacy'` proceeds to
      // the fork's own pre-clear submit exactly as before; `'refused'`
      // consumes the gesture silently.
      const serialized = serializeEditorInput(this.editor.getInputMode(), text)
      const admission = this.admitComposerGesture(serialized, 'enter')
      if (admission === 'held') {
        // Fresh input supersedes any transient notice, exactly like the
        // legacy onSubmit path (whose post-clear ordering this branch skips).
        this.clearNotify()
        this.requestRender()
        return false
      }
      if (admission === 'refused') return false
      return true
    }
    this.editor.onBracketedPasteCommitted = (commit) => { this.acceptHostPastedText(commit) }
    this.editor.onInputStart = (state) => { this.pasteEditAnchor = { text: state.text, cursor: state.cursor } }
    this.editor.onInputEnd = () => { this.pasteEditAnchor = undefined }
    this.editor.onBeforeSubmitClear = (text) => this.draftImagePreviewReserve?.(text)
    this.editor.onSubmit = (text) => {
      const gesture: ComposerSubmitGesture = 'enter'
      // Enter is a fresh submit attempt, including an empty no-op attempt.
      this.clearExitConfirmation()
      // The shell-editor-mode boundary: the editor buffer holds the bare
      // command body, so the wire form is re-serialized here — the shell
      // dispatch (shellModeOf) must keep receiving the exact same text as
      // before the mode feature. The mode is read at submit time (the
      // fork clears the editor BEFORE onSubmit fires) and reset to the
      // prompt afterwards; a rejected submission restores the serialized
      // text through setEditorText, which decodes the mode back.
      // HOST EXECUTION MODE (review round 23): this callback is owned by
      // the HOST editor, and the text IS the host editor's body — so the
      // wire form is serialized from the HOST editor's own mode, NEVER
      // from the visible seat's mode. A replacement editor in the seat
      // (the declined-key Enter fallback) has no mode: serializing with
      // the visible-seat semantics would collapse `!!pwd` into a plain
      // `pwd` and turn a local-only command into a normal prompt submit.
      const serialized = serializeEditorInput(this.editor.getInputMode(), text)
      // P0 (empty-submission semantics): an EMPTY serialized wire form is
      // a no-op — no session creation, no followup/steer,
      // no queue mutation. Emptiness is judged on the WIRE form: a bare
      // `!` / `!!` shell mode has an empty BODY but serializes to a
      // non-empty prefix, so it passes exactly like the literal prefix
      // did before the mode feature. An image-bearing draft is not empty
      // either: the placeholder markers are editor text (so the wire form
      // is non-empty whenever referenced images are staged), and the
      // SYNTHETIC image-only case (isImageDraft — the runner's gate over
      // app.getDraft()) must pass EXACTLY like submitDraft decides it:
      // the two host-owned submit paths must never drift on what counts
      // as a payload.
      if (!serializedDraftHasPayload(serialized) && this.events.isImageDraft?.() !== true) return
      // DEFENSE IN DEPTH: the app-level guard consumes Enter while a
      // continuable viewer is up, so the host editor's own onSubmit never
      // fires there — but a replacement editor's submit routes through
      // submitDraft anyway, and this branch keeps a stray host submit from
      // ever landing in the PARENT session while viewing. Viewer
      // submissions are deliberately NOT remembered in the shared editor
      // history: an ↑ recall in the MAIN editor would otherwise resend a
      // child-scoped follow-up to the parent.
      const target = this.viewerMode
      if (target !== undefined && isViewerAccessInteractive(resolveViewerAccess(target.mode, target.access))) {
        this.submitInteractiveViewerDraft(target, serialized, gesture)
        return
      }
      if (this.sideMode === undefined) this.rememberInput(serialized)
      // Fresh user input supersedes any transient notice (a stale error
      // from the previous submission must not outlive the next one).
      this.clearNotify()
      // The mode resets BEFORE the dispatch: a SYNCHRONOUS rejection
      // (e.g. the transition fence) restores the serialized text through
      // setEditorText, which decodes the mode back — an async rejection
      // does the same later. Resetting after the dispatch would clobber a
      // synchronous restore.
      this.resetEditorMode()
      // The host editor's clear already retired its undo history and the
      // scoped bridge holds the submitted images until this dispatch returns;
      // the business owner (runReservedSubmit/dispatchViaSession) takes its own
      // synchronous attachment reservation inside this call.
      this.events.onSubmit(serialized, 'enter')
    }
    this.editor.onChange = () => {
      // FIRST: exact browse lifecycle. A recalled-row setText is the ONLY
      // mutation that keeps the host draft bookmark; every real edit,
      // programmatic replacement, completion splice or submit/cancel clear
      // exits the base editor's browse privately, so the bookmark must die
      // there (text equality cannot stand in for state).
      if (!this.editor.consumeHistoryRecallChange()) this.editor.clearHistoryBrowseDraft()
      // The Host Editor `←←` first-Press latch dies with ANY document
      // mutation — typing, deletion, paste, Undo, history recall or a
      // programmatic restore — even when the text ends up identical (ABA).
      this.clearLeftWorkspaceArm()
      // The paste range leases consume the input's EXACT splice before
      // any external callback (undo retention, seat subscribers) can act on a
      // stale offset. No common-prefix/suffix guess is made here.
      this.observePasteMutation()
      // Ordinary editor input is an intervening action, so it disarms a
      // pending exit confirmation. Ctrl+C clear-draft arms again after its
      // own setText mutation completes.
      this.clearExitConfirmation()
      // An INLINE ATTACHMENT acceptance in flight binds to this epoch: any
      // edit (including the Undo that restores identical text) invalidates it.
      this.editorEditEpoch += 1
      // The host editor's REAL Undo snapshots are the authority for what can
      // still come back: converge the store's undo leases to them after every
      // mutation (typing, deletion, paste, Undo, programmatic restore). An
      // image that is still live stays ACTIVE; one that left the draft while
      // an older snapshot still contains it becomes retention-only under the
      // bounded budget. Idempotent, and cheap when the snapshot references
      // did not change.
      this.reconcileDraftImageUndo()
      // A text edit invalidates the prior rendered-layout snapshot and any
      // pending X063 fact. The Editor's next render publishes its already
      // computed boundary; only a hint-relevant layout change composes Footer.
      this.quickHintCurrentEditorLayout = undefined
      this.quickHintComposeBoundary = undefined
      // PR-D (review F1): a live draft height change (the editor grows or
      // shrinks with its content) never reaches TuiApp.requestRender — the
      // fork repaints the screen itself — so the fullscreen widget grant is
      // re-derived from the LIVE chrome height here, before that repaint.
      this.syncQueueLayout(this.terminal.columns, this.terminal.rows)
      this.syncLiveWidgetBudget()
      // The visible editor IS the child draft while a continuable viewer
      // is up: mirror every change into the per-child slot (the runner's
      // restore and stale guards read the slot, not the live component).
      // The slot stores the SERIALIZED wire form (mode + body), so a
      // shell-mode draft round-trips through the viewer with its mode.
      const viewer = this.viewerMode
      if (viewer !== undefined && isViewerAccessInteractive(resolveViewerAccess(viewer.mode, viewer.access))) {
        // Paste markers must not outlive the live registry: a submit
        // between mirror and restore clears it, orphaning the marker text
        // (same class as the external-editor round-trip).
        const draftSeat = this.seatEditor()
        this.subagentDrafts.set(
          viewer.childSessionId,
          this.serializeSeatDraft(draftSeat.getExpandedText?.() ?? draftSeat.getText()),
        )
      } else if (this.sideMode !== undefined) {
        const draftSeat = this.seatEditor()
        this.sideDrafts.set(
          this.sideMode.sideSessionId,
          this.serializeSeatDraft(draftSeat.getExpandedText?.() ?? draftSeat.getText()),
        )
      }
      // P1-11: every HOST-driven editor mutation notifies the seat
      // holder's subscribers (the fork Editor's own typing/editing flows
      // through onChange — the plugin subscription protocol must observe
      // host-driven draft/cursor changes).
      this.editorSeatHolder.notifyChanged()
    }
    // M9: the editor seat holder — the atomic handoff + current occupant.
    // The host default editor is the adapter source; a plugin editor
    // (single-winner from the editor registry) can replace it.
    this.terminalPastedPath = options.terminalPastedPath
    this.imageLoader = options.imageLoader
    this.imageScope = options.imageScope
    this.draftImageStoreForTest = options.draftImageStoreForTest
    this.draftFileStoreForTest = options.draftFileStoreForTest
    this.draftImagePreviewSource = options.draftImagePreviewSource
    this.draftImagePreviewLiveDraft = options.draftImagePreviewLiveDraft
    this.draftImagePreviewReserve = options.draftImagePreviewReserve
    this.draftImagePreviewUndo = options.draftImagePreviewUndo
    // The store's ACTIVE/retention accounting follows the REAL expanded
    // draft: an Undo-restored placeholder is a live attachment again, and an
    // image in a viewer-covered composer draft is still live (the preview is
    // merely hidden there). Never retention-evict a visible occurrence.
    this.draftImagePreviewLiveDraft?.(() => this.draftImageLiveText())
    // The HOST fork Editor is the ONE Undo-history owner whose snapshots can be
    // inspected and trimmed. It is registered with the Store (which owns the
    // bytes/budget), so an eviction trims the RIGHT editor's history even if
    // the seat has moved on since. The store never consults `seatEditor()`.
    if (this.draftImagePreviewUndo !== undefined) {
      const undo = this.draftImagePreviewUndo
      undo.registerUndoOwner(this.editor, placeholder => this.editor.retireDraftImageFromUndo(placeholder))
      // A REAL undo-history retirement (submit clear) releases this owner's
      // leases immediately; backend acceptance is irrelevant to the history.
      this.editor.onUndoHistoryRetired = () => {
        this.pasteRanges.retireAll()
        this.pasteEditAnchor = undefined
        undo.releaseUndoForOwner(this.editor)
      }
    }
    this.imageTheme = options.imageTheme
    this.svgRasterLoader = options.svgRasterLoader
    // The injected process memory is the ONE recall authority: this renderer
    // owns only the disposable editor mirror, so a same-PID HMR replacement
    // re-projects the SAME store through the new editor stack.
    this.inputHistory = new InputHistoryController({
      isDisposed: () => this.disposed,
      editor: () => this.editor,
      rememberAllowed: (text) => this.events.shouldRememberInput?.(text) !== false,
      optionalSeatIsLiveFor: (panel) => {
        const record = this.optionalSeat
        return record !== undefined && record.component === panel
          && record.phase === 'active' && !record.finalized && record.isCurrent()
      },
    }, { memoryRecall: options.inputRecall })
    if (this.inputHistory.hasMemoryRecall()) {
      // First projection happens before any deliverable input can arrive.
      this.inputHistory.restoreEditorRecall(false)
    }
    // The currentness capture is resolved at panel-open time: a session switch
    // must make the next history search the NEW session/Remote scope.
    this.captureHistoryScope = options.captureHistoryScope
    this.historySearchRead = options.historySearchRead
    this.historySearchDiag = options.historySearchDiag
    this.historySeatFactory = options.historySeatFactory
    this.editorSeatHolder = new EditorSeatHolder({
      hostAdapter: () => this.hostEditorAdapter(),
      surfaceId: `tui-${Date.now().toString(36)}`,
      generation: () => this.generation,
      // PR2/RFL011: the public EditorHost.replaceText seam shares the ONE
      // composer write admission with every other draft writer.
      writeAdmitted: () => this.draftWriteAdmitted(),
      // Round-2 P1: a plugin editor's invalidate() recompiles its view and
      // swaps the child in the seat (the M4 compiler caches at
      // construction — a live plugin view needs a recompile to repaint).
      // Re-vendor lifecycle follow-up P1: THE CAPTURE FENCE — while a
      // question flow owns the seat, invalidate() may update the HOLDER's
      // latest compiled component (state may update while captured) but
      // must never touch the PHYSICAL seat (a remount would evict the
      // QuestionFrame mid-flow; the latest component mounts on settle).
      // An approval does NOT occupy the physical seat (it is a host
      // overlay), so it is deliberately not fenced here — the ownership
      // graph, not a blanket condition, decides (plan §2.4).
      viewSwap: (component) => {
        if (this.disposed) return
        // Re-vendor lifecycle follow-up P1 + Phase 3A / PR-B: the holder may
        // ALWAYS update its latest compiled component, but the PHYSICAL seat
        // belongs to the live projection owner. One predicate covers every
        // owner: the Question and Save Location frames and an ACTIVE optional
        // tenant must never be evicted by a plugin recompile/HMR swap (the
        // latest component mounts when that owner settles). An approval never
        // occupies the physical seat, so it deliberately does NOT block the
        // swap by itself.
        if (!this.seatEditorOwnsProjection()) return
        this.editorSeat.replace(component)
        this.requestRender()
      },
      actionSink: (action) => {
        // The sink routes through the HOST-OWNED paths (round-1 finding
        // 2): submit/queue-submit go through submitDraft (history +
        // notify clear + seat draft clear, exactly like a normal Enter),
        // steer through the host steer, external editor through the
        // owned entry. The plugin never bypasses submission/session
        // safety.
        switch (action) {
          case 'submit': {
            // Emptiness is judged on the SERIALIZED (marker-expanded) wire
            // form: a bare `!` / `!!` shell mode has an empty BODY but a
            // non-empty wire form, and must reach the existing protocol
            // like the literal prefix did before the mode feature.
            if (!serializedDraftHasPayload(this.expandedSeatWireDraft())) return false
            this.submitDraft('enter')
            return true
          }
          case 'queue-submit': {
            if (!serializedDraftHasPayload(this.expandedSeatWireDraft())) return false
            this.submitDraft('explicit-queue')
            return true
          }
          case 'steer': {
            // The shell-editor-mode boundary, like the Ctrl+S path: the
            // wire form leaves the app (identity for a plugin editor,
            // whose document IS the wire form; defensive for a host seat).
            // Paste markers are EXPANDED — the steer wire never carries
            // registry-bound marker text.
            const serialized = this.expandedSeatWireDraft()
            // A pending pasted image path refuses the steer BEFORE its clear.
            if (this.blocksPastedPathDelivery(serialized)) return true
            // PR2: the same composer admission as the submit gestures. A
            // held/refused verdict means the application owns the gesture —
            // the draft stays and no second dispatch runs.
            const steerAdmission = this.admitComposerGesture(serialized, 'steer')
            if (steerAdmission === 'held' || steerAdmission === 'refused') {
              this.requestRender()
              return true
            }
            // Same scoped bridge as the Ctrl+S action: the clear's retention
            // reconcile must not evict an image the steer dispatch needs.
            // Feature History PR2-A (Split Client only): a real, deliverable
            // MAIN-composer steer draft is a user input exactly like the
            // legacy Enter path above — record it ONCE, under the same
            // remember admission, BEFORE the clear. The empty queue sweep
            // delivers no draft and records nothing. A child viewer is NOT the
            // main composer: its steer is rejected/restored by the business
            // owner, and its child-scoped text must never become a parent
            // recall entry (an ↑ in the parent would resend it).
            if (this.inputHistory.hasMemoryRecall()
              && this.viewerMode === undefined
              && this.sideMode === undefined
              && serializedDraftHasPayload(serialized)) {
              this.rememberInput(serialized)
            }
            const bridgeRelease = this.draftImagePreviewReserve?.(serialized)
            try {
              // Same undo-retiring clear as the Ctrl+S action; a queue-only
              // empty gesture leaves the editor history alone.
              if (serializedDraftHasPayload(serialized)) this.clearSubmittedDraft()
              else {
                this.seatEditor().setText('')
                this.editorSeatHolder.notifyChanged()
              }
              this.resetEditorMode()
              this.events.onSteer?.(serialized)
            } finally {
              bridgeRelease?.()
            }
            return true
          }
          case 'open-external-editor': {
            if (this.events.openExternalEditor === undefined || this.exclusiveTerminalInFlight) return false
            this.events.runOwned('external editor', () => this.launchExternalEditor(), {
              onError: (error: unknown) => {
                this.notify(`external editor failed: ${safeErrorMessage(error)}`, 'error')
              },
            })
            return true
          }
        }
      },
      notifyError: (message) => this.notify(`editor failed: ${message}`, 'error'),
      recordError: (id, message) => {
        try { this.events.onExtensionError?.({ slot: 'editor', id, error: message }) } catch {}
      },
      clearError: (id) => {
        try { this.events.onExtensionRecovered?.({ slot: 'editor', id }) } catch {}
      },
    })
    // M9: the editor seat holder's host adapter + view swap were built
    // above; the seat child mounts later (editorSeat is created below).
    this.header = new Text('🐋  dsh-pi-tui', 0, 0)
    this.viewerSubjectBar = new Text('', 0, 0)
    this.messagesView = new Container()
    this.dock = new Text('', 0, 0)
    this.todoPanel = new Text('', 0, 0)
    this.goalLine = new Text('', 0, 0)
    this.queuePane = new DockQueue({ open: itemId => { this.dockOverlays.openQueueEntry(itemId) } })
    this.worktreeDock = new DockWorktree({ requestRender: () => this.requestRender() })
    // Phase 1A: compose the hosted overlay/picker hosts after the shared
    // screen/broker/dock primitives exist. The narrow mount adapter is the
    // ONLY host contract passed to them (never `this`).
    this.overlayMountHost = {
      isDisposed: () => this.disposed,
      activeScreen: () => this.activeScreen,
      terminalSize: () => ({ columns: this.terminal.columns, rows: this.terminal.rows }),
      overlayBroker: () => this.overlayBroker,
      showOverlayOnHost: (component, overlayOptions, ownership) => this.showOverlayOnHost(component, overlayOptions, ownership),
      rebindOverlayRaw: (handle, component, overlayOptions) => this.rebindOverlayRaw(handle, component, overlayOptions),
      deleteOverlayRemount: (handle) => { this.overlayRemounts.delete(handle) },
      requestRender: (force) => { this.requestRender(force) },
    }
    this.actionCardsHost = new ActionCardsHost(this.overlayMountHost, {
      actionCardPort: options.actionCards,
      mainSessionId: () => this.mainSessionIdText,
      isMainSessionMode: () => this.viewerMode === undefined && this.sideMode === undefined,
      isFullscreen: () => this.fullscreen !== undefined,
      runOwned: () => this.events.runOwned,
      notify: (text, kind) => this.notify(text, kind),
      rebuildMessages: () => this.transcriptProjection.rebuildMessages(),
      clearFullscreenPointerGestures: () => this.clearFullscreenPointerGestures(),
      resetTextSelection: () => { this.fullscreen?.resetTextSelection() },
      transcript: {
        messages: () => this.messages,
        turnActivities: () => this.transcriptProjection.turnActivities,
        identityToken: target => this.identityToken(target),
      },
    })
    this.sessionHubHost = new SessionHubOverlayHost(this.overlayMountHost, {
      copySelection: () => this.copySelection,
      runOwned: () => this.events.runOwned,
      notify: (text, kind) => this.notify(text, kind),
      isFullscreen: () => this.fullscreen !== undefined,
    })
    this.pickersHost = new PickersHost(this.overlayMountHost, {
      hasActiveApprovalOrQuestion: () => this.approvals.isActive() || this.activeQuestions !== undefined,
      routeTerminalSettlementFailure: (label, error) => this.routeTerminalSettlementFailure(label, error),
    })
    this.dockOverlays = new DockOverlaysHost({
      host: this.overlayMountHost,
      deliveredFiles: {
        capability: options.deliveredFiles,
        preview: options.deliveredFilePreview,
        reportDiagnostic: (message, error) => this.onDeliveredFileDiagnostic?.(message, error),
        copySelection: this.copySelection,
        runOwned: () => this.events.runOwned,
        isFullscreen: () => this.fullscreen !== undefined,
        resetTextSelection: textSelectionOptions => { this.fullscreen?.resetTextSelection(textSelectionOptions) },
      },
      queue: {
        inspectorData: () => ({
          items: this.queueItems,
          running: this.queueRunning,
          subjectLabel: this.viewerMode?.label ?? 'main',
        }),
        viewer: () => this.viewerMode,
        canInspectViewerQueue: childSessionId => this.events.canInspectViewerQueue?.(childSessionId) === true,
        hasBlockingModalOrWorkspace: () => this.workspaceLeaseHost.hasActiveWorkspace()
          || this.activeQuestions !== undefined || this.approvals.isActive() || this.activeSaveLocation !== undefined,
        hasOpenModelPicker: () => this.pickersHost.hasOpenModelPicker(),
        onOpenQueue: initialItemId => this.events.onOpenQueue?.(initialItemId),
        matchesQueueToggle: data => this.keybindings.matches(data, 'app.queue.open'),
      },
      worktree: {
        dock: this.worktreeDock,
        keyHint: () => this.keybindings.keyHint('app.worktree.open'),
        refreshDock: () => this.rebuildWorktreeDock(),
        fullscreenScreen: () => this.fullscreen,
        pointerGeometryRevision: () => this.worktreePointerGeometryRevision,
        lastPaintVersion: () => this.lastPaintWorktreeVersion,
        setPointerGesture: gesture => { this.pointerGesture = { kind: 'worktree-dock', gesture } },
        takePointerGesture: () => {
          const pressed = this.pointerGestureOf('worktree-dock')
          this.clearPointerGestureIf('worktree-dock')
          return pressed
        },
        onOpenWorktree: () => this.events.onOpenWorktree,
      },
      timeline: {
        toggleKeyHint: () => this.keybindings.keyHint('app.todo.toggle'),
        matchesToggle: data => this.keybindings.matches(data, 'app.todo.toggle'),
        dismissTodoPanel: () => {
          if (this.todoPanelVisible || this.todoExpanded) {
            this.todoPanelVisible = false
            this.todoExpanded = false
            this.renderTodoPanel()
          }
        },
        refreshChrome: () => {
          this.syncExtensionState()
          this.renderDock()
          this.renderFooter()
        },
        renderDock: () => { this.renderDock() },
        rebuildMessages: () => { this.transcriptProjection.rebuildMessages('other') },
        displayTodos: () => this.displayTodos(),
      },
      notify: (text, kind) => this.notify(text, kind),
    })
    // Fixed production geometry-sync traversal order (Phase 1A plan):
    // deliveredFiles -> actionCard -> autoResume -> sessionHub -> worktree ->
    // timeline -> queueInspector.
    this.hostedOverlayRegistry.registerGeometrySync('deliveredFiles', () => this.dockOverlays.syncDeliveredFilesOverlayGeometry())
    this.hostedOverlayRegistry.registerGeometrySync('actionCard', () => this.actionCardsHost.syncActionCardOverlayGeometry())
    this.hostedOverlayRegistry.registerGeometrySync('autoResume', () => this.actionCardsHost.syncAutoResumeOverlayGeometry())
    this.hostedOverlayRegistry.registerGeometrySync('sessionHub', () => this.sessionHubHost.syncSessionHubOverlayGeometry())
    this.hostedOverlayRegistry.registerGeometrySync('worktree', () => this.dockOverlays.syncWorktreeOverlayGeometry())
    this.hostedOverlayRegistry.registerGeometrySync('timeline', () => this.dockOverlays.syncTimelineOverlayGeometry())
    this.hostedOverlayRegistry.registerGeometrySync('queueInspector', () => this.dockOverlays.syncQueueInspectorOverlayGeometry())
    // The busy indicator repaints through a callback, not a captured screen:
    // the MAIN screen stops rendering while the alt screen (fullscreen) is
    // active, so a captured TuiMainScreen would freeze the animation at the
    // first frame. app.requestRender routes to the ACTIVE screen.
    this.working = new WorkingIndicator(() => this.requestRender(), {
      ...(options.workingIntervalMs === undefined ? {} : { intervalMs: options.workingIntervalMs }),
      isEmbedded: () => this.editorSeatHolder.currentEditor().id === 'host',
    })
    // The startup icon style decides the default animation frames (the
    // guard keeps any explicit custom frames untouched).
    this.working.setIconStyleFrames(workingFramesFor(this.iconStyle))
    this.footer = new Text('', 0, 0)
    // The M4 widget zones: bounded rows above and below the editor seat,
    // fed by the extension widget outlets. Host-owned Text components — a
    // plugin can never touch the editor seat or the root layout.
    this.widgetsAbove = new Text('', 0, 0)
    this.widgetsBelow = new Text('', 0, 0)
    const quickTaskOpenFull = this.quickTaskOpenFull
    // The Task Quick accessory: a first-party, non-focusable pinned row band
    // UNDER THE WHOLE FOOTER (B4-B, Owner revision 2026-10-15) —
    // the frame's last visible region. Its grant is derived from the LIVE
    // frame (terminal rows, the measured pinned chrome including the footer
    // and one visible transcript row) and never borrows a row from the
    // editor, the footer, the public widget zones or the transcript floor.
    this.taskQuick = new TaskQuickAccessory({
      geometry: {
        columns: () => this.terminal.columns,
        rows: () => this.terminal.rows,
        chromeRows: (width) => this.taskQuickChromeRows(width),
      },
      onRequestRender: () => this.requestRender(),
      // B4-B host callbacks: Up-at-first/Esc leave (the host restores the
      // seat owner's focus), Enter/click commit AFTER leaving, an ACTIVE
      // empty projection exits.
      onExit: () => this.leaveTaskQuick(),
      onActivate: (value) => {
        this.leaveTaskQuick('select')
        try {
          this.quickTaskSelect?.(value)
        } finally {
          this.quickTaskLeave?.()
        }
      },
      onOpenFull: quickTaskOpenFull === undefined ? undefined : () => {
        // Commit HIDDEN and restore the live editor seat before the Full
        // browser can synchronously install its overlay/focus owner.
        this.leaveTaskQuick()
        quickTaskOpenFull()
      },
      onEmpty: () => {
        // Fired only while the accessory really holds focus (the component
        // guards it) — a HIDDEN empty commit never re-enters this path.
        this.leaveTaskQuick()
      },
      // B4-B: the first frame is the earliest point where the ↓ classifier's
      // painted-frame guard is live. Recompose the footer hint ONLY when a
      // Quick projection was committed before that frame (a cold publish —
      // setQuickTaskItems before start — composed against the default layout
      // width and its hint is stale). An idle no-task session must compose
      // nothing here: the painted frame stays exactly as the pre-B4-B
      // composition painted it.
      onFirstPaint: () => {
        if (this.taskQuick.getItems().length > 0) this.renderFooter()
      },
    })
    // Phase 1B: compose the workspace lease kernel and its two surface hosts
    // after the shared screen, presentation, theme, overlay and task-quick
    // primitives exist. Neither host receives `this`; both get narrow callbacks.
    this.workspaceLeaseHost = new WorkspaceLeaseHost({
      terminal: this.terminal,
      tui: this.tui,
      fullscreen: () => this.fullscreen,
      activeScreen: () => this.activeScreen,
      altScreenImageProtocol: () => this.altScreenImageProtocol,
      sixelScreenPort: () => sixelScreenPortOf(this.graphics),
      copySelection: () => this.copySelection,
      wheelScrollLines: () => this.wheelScrollLines,
      isDisposed: () => this.disposed,
      blockingModalActive: () => this.activeQuestions !== undefined || this.approvals.isActive() || this.activeSaveLocation !== undefined,
      taskQuick: {
        focused: () => this.taskQuick.focused,
        leave: () => this.leaveTaskQuick(),
      },
      closeTransientOverlays: () => {
        this.dockOverlays.closeWorktreeControllerOverlay()
        this.dockOverlays.closeTimelineControllerOverlay()
        this.dockOverlays.closeQueueInspector()
      },
      clearFullscreenPointerGestures: () => this.clearFullscreenPointerGestures(),
      presentation: {
        leave: () => this.terminalPresentation.leaveTerminalPresentation(),
        enter: () => this.terminalPresentation.enterTerminalPresentation(),
        invalidateAutoThemeObservation: () => this.themeController.invalidateAutoThemeObservation(),
        isTrackingTerminalTheme: () => this.themeController.isTrackingTerminalTheme(),
        completeScreenHandoff: () => this.themeController.completeScreenHandoff(),
        refreshSchemeRegistrations: () => this.refreshSchemeRegistrations(),
      },
      requestRender: (force) => this.requestRender(force),
      routeInput: (data) => this.routeInput(data),
      protocolSinkFence: (data) => this.protocolSinkFence(data),
      routeTerminalSettlementFailure: (label, error) => this.routeTerminalSettlementFailure(label, error),
      currentNotice: () => this.currentNotice(),
      runOwned: () => this.events.runOwned,
      notify: (text, kind) => this.notify(text, kind),
    })
    this.workspaceLaunchers = new WorkspaceLaunchers({
      workspaceHost: this.workspaceLeaseHost,
      terminal: this.terminal,
      tui: this.tui,
      fullscreen: () => this.fullscreen,
      activeScreen: () => this.activeScreen,
      altScreenImageProtocol: () => this.altScreenImageProtocol,
      sixelScreenPort: () => sixelScreenPortOf(this.graphics),
      copySelection: () => this.copySelection,
      wheelScrollLines: () => this.wheelScrollLines,
      isDisposed: () => this.disposed,
      blockingModalActive: () => this.activeQuestions !== undefined || this.approvals.isActive() || this.activeSaveLocation !== undefined,
      taskQuick: {
        focused: () => this.taskQuick.focused,
        leave: () => this.leaveTaskQuick(),
      },
      closeTransientOverlays: () => {
        this.dockOverlays.closeWorktreeControllerOverlay()
        this.dockOverlays.closeTimelineControllerOverlay()
        this.dockOverlays.closeQueueInspector()
      },
      clearFullscreenPointerGestures: () => this.clearFullscreenPointerGestures(),
      presentation: {
        leave: () => this.terminalPresentation.leaveTerminalPresentation(),
        enter: () => this.terminalPresentation.enterTerminalPresentation(),
        invalidateAutoThemeObservation: () => this.themeController.invalidateAutoThemeObservation(),
        isTrackingTerminalTheme: () => this.themeController.isTrackingTerminalTheme(),
        completeScreenHandoff: () => this.themeController.completeScreenHandoff(),
        refreshSchemeRegistrations: () => this.refreshSchemeRegistrations(),
      },
      requestRender: (force) => this.requestRender(force),
      routeInput: (data) => this.routeInput(data),
      protocolSinkFence: (data) => this.protocolSinkFence(data),
      runOwned: () => this.events.runOwned,
      notify: (text, kind) => this.notify(text, kind),
      resolveKey: data => this.keybindings.resolve(data, this.keybindingContext()),
      keysFor: action => this.keybindings.keysFor(action),
      leaderKeysFor: action => this.keybindings.leaderKeysFor(action),
      leaderKey: () => this.keybindings.leaderMachine()?.leaderKey,
    })
    // Phase 2B: transcript disclosure / projection / viewport owners. The
    // host seams are narrow composition adapters; the containers themselves
    // (messagesView / welcomeCard) remain root children mounted below.
    this.transcriptViewport = new TranscriptViewportAnchorController({
      fullscreenScroll: () => this.fullscreenScroll,
      terminalColumns: () => this.terminal.columns,
      welcomeHeight: () => this.welcomeCard.render(this.terminal.columns).length,
      refreshMessageRows: () => this.transcriptProjection.refreshMessageRows(),
      renderedTranscriptContentHeight: width => this.renderedTranscriptContentHeight(width),
      requestRender: () => this.requestRender(),
      messageRows: () => this.messageRows,
      focusExpandedTurns: () => this.transcriptDisclosure.focusExpandedTurns(),
      searchTargetTurn: () => this.transcriptSearch.searchTargetTurn(),
      planInspectionTurn: () => this.planInspectionTurn(),
      displayPreset: () => this.displayState.preset,
      isFullscreen: () => this.fullscreen !== undefined,
      transcriptWindow: () => this.transcriptWindow,
      inheritedHistoryFacts: () => this.inheritedHistoryFacts,
      isInheritedHistoryFoldedActive: () => this.isInheritedHistoryFoldedActive(),
      rawTranscriptMessages: () => this.rawTranscriptMessages,
    })
    this.transcriptDisclosure = new TranscriptDisclosureStore({
      displayPreset: () => this.displayState.preset,
      isFullscreen: () => this.fullscreen !== undefined,
      fullscreenScroll: () => this.fullscreenScroll,
      messages: () => this.messages,
      turnActivities: () => this.transcriptProjection.turnActivities,
      pendingTailRows: () => this.transcriptProjection.pendingTailRows(),
      localMessages: () => this.localMessages,
      canonicalStructureIndex: () => this.canonicalStructureIndex(),
      focusProjectionFacts: () => this.focusProjectionFacts,
      focusProjectionExpandedTurns: () => this.focusProjectionExpandedTurns(),
      focusProjectionExpandedTurnsBase: () => this.focusProjectionExpandedTurnsBase(),
      openWorkRunMembers: () => this.openWorkRunMembers,
      workSpanExpanded: span => this.workSpanExpanded(span),
      workSpanTemporarilyRevealed: span => this.workSpanTemporarilyRevealed(span),
      contextClusterExpanded: cluster => this.contextClusterExpanded(cluster),
      contextClusterDefaultExpanded: () => this.contextClusterDefaultExpanded(),
      localShellEntryInCurrentWindow: entry => this.localShellEntryInCurrentWindow(entry),
      searchTarget: () => this.transcriptSearch.currentSearchTarget(),
      searchRevealedMessage: () => this.transcriptSearch.searchRevealedMessage(),
      searchTargetTurn: () => this.transcriptSearch.searchTargetTurn(),
      searchTargetPhaseKey: () => this.transcriptSearch.searchTargetPhaseKey(),
      searchForcesWorkflowRunOpen: runId => this.transcriptSearch.searchForcesWorkflowRunOpen(runId),
      searchForcesWorkflowPhaseOpen: (runId, phaseKey) => this.transcriptSearch.searchForcesWorkflowPhaseOpen(runId, phaseKey),
      searchForcesMessageExpanded: message => this.transcriptSearch.searchForcesMessageExpanded(message),
      searchForcesSubCall: subCallId => this.transcriptSearch.searchForcesSubCall(subCallId),
      searchRevealsWork: owner => this.transcriptSearch.searchRevealsWork(owner),
      searchRevealsCluster: owner => this.transcriptSearch.searchRevealsCluster(owner),
      planInspection: () => this.planInspection,
      planInspectionTurn: () => this.planInspectionTurn(),
      planRevealsWork: owner => this.planRevealsWork(owner),
      planRevealsCluster: owner => this.planRevealsCluster(owner),
      suppressSearchReveal: () => { this.transcriptSearch.suppressSearchReveal() },
      suppressSearchSubCall: subCallId => { this.transcriptSearch.suppressSubCall(subCallId) },
      revokePlanInspectionLease: () => { this.revokePlanInspectionLease() },
      forcesMessageExpandedTemporarily: message => this.forcesMessageExpandedTemporarily(message),
      isHostUserDisclosure: message => this.isHostUserDisclosure(message),
      userMessageCompactsAtCurrentWidth: message => this.userMessageCompactsAtCurrentWidth(message),
      pendingUserCompactsAtCurrentWidth: row => this.pendingUserCompactsAtCurrentWidth(row),
      messageFoldDisclosureAvailable: () => this.messageFoldDisclosureAvailable(),
      thinkingDisclosureAvailable: () => this.thinkingDisclosureAvailable(),
      userFoldHint: () => this.userFoldHint(),
      ordinaryFoldHint: () => this.ordinaryFoldHint(),
      deliveredFilesMasterOwned: () => this.deliveredFilesMasterOwned(),
      deliveredFilesPointerOwned: () => this.deliveredFilesPointerOwned(),
      deliveredFilesEntryAvailable: () => this.deliveredFilesEntryAvailable(),
      displayWorkspaceRoot: () => this.displayWorkspaceRoot(),
      hasActionCardTail: message => this.actionCardsHost.actionCardTailProposal(message) !== undefined,
      hasActionCardPort: () => this.actionCardsHost.hasActionCardPort,
      expandBoundary: () => this.expandBoundary(),
      userExpandBoundary: () => this.userExpandBoundary(),
      isInsideExpandedFocus: (message, boundary) => this.isInsideExpandedFocus(message, boundary),
      clearFocusLiveHeightState: () => this.transcriptViewport.clearFocusLiveHeightState(),
      rebuildMessages: (reason, projectionExpanded, blocks) => this.transcriptProjection.rebuildMessages(reason, projectionExpanded, blocks),
      applyFullscreenFollowEndViewport: () => this.transcriptViewport.applyFullscreenFollowEndViewport(),
      applyFullscreenPreserveViewport: top => this.transcriptViewport.applyFullscreenPreserveViewport(top),
      applyFullscreenFocusTurnAnchor: turn => this.transcriptViewport.applyFullscreenFocusTurnAnchor(turn),
      captureTranscriptViewportAnchor: () => this.captureTranscriptViewportAnchor(),
      restoreTranscriptViewportAnchor: (anchor, edge) => this.restoreTranscriptViewportAnchor(anchor, edge),
      topmostVisibleExpandedFocusTurn: () => this.transcriptViewport.topmostVisibleExpandedFocusTurn(),
      requestRender: () => this.requestRender(),
    })
    this.transcriptProjection = new TranscriptProjectionController({
      terminalColumns: () => this.terminal.columns,
      messagesView: () => this.messagesView,
      welcomeCard: () => this.welcomeCard,
      displayPreset: () => this.displayState.preset,
      isFullscreen: () => this.fullscreen !== undefined,
      sideSessionId: () => this.sideMode?.sideSessionId,
      transcriptWindow: () => this.transcriptWindow,
      setTranscriptWindow: window => { this.transcriptWindow = window },
      transcriptWindowHint: () => this.transcriptWindowHint,
      refreshTranscriptWindowHint: () => { this.refreshTranscriptWindowHint() },
      setRawTranscriptMessages: messages => { this.rawTranscriptMessages = messages },
      inheritedHistoryFacts: () => this.inheritedHistoryFacts,
      setInheritedHistoryFacts: facts => { this.inheritedHistoryFacts = facts },
      lastCommittedInheritedFolded: () => this.lastCommittedInheritedFolded,
      setLastCommittedInheritedFolded: value => { this.lastCommittedInheritedFolded = value },
      isInheritedHistoryFoldedActive: () => this.isInheritedHistoryFoldedActive(),
      inheritedHistoryFolded: () => this.inheritedHistoryFolded,
      computeDisplayedMessages: () => this.computeDisplayedMessages(),
      streamingToolPreviews: () => this.streamingToolPreviews,
      setStreamingToolPreviews: previews => { this.streamingToolPreviews = [...(previews ?? [])] },
      revealPlanReviewCardIfPending: () => { this.revealPlanReviewCardIfPending() },
      observeFocusTimingAndClearPauseWindows: () => {
        if (this.observeFocusTiming()) this.focusTiming.clearPauseWindows()
      },
      updateWorkflowDisclosure: messages => this.transcriptDisclosure.updateWorkflowDisclosure(messages),
      applySearchPresentation: presentation => this.transcriptSearch.applySearchPresentation(presentation),
      focusProjectionExpandedTurns: () => this.focusProjectionExpandedTurns(),
      pruneTranscriptContainerDisclosuresToWindow: () => this.transcriptDisclosure.pruneTranscriptContainerDisclosuresToWindow(),
      reconcileVisualViewerFence: () => { this.mediaViewersHost.reconcileVisualViewerFence() },
      retireStaleTranscriptOverlays: () => {
        this.dockOverlays.retireStaleDeliveredFiles()
        this.dockOverlays.retireStaleQueueManager()
        this.dockOverlays.retireStaleWorktreeController()
      },
      bumpTranscriptPublicationEpoch: () => { this.transcriptPublicationEpoch += 1 },
      bumpSearchQualificationEpoch: () => { this.transcriptSearch.bumpQualificationEpoch() },
      clearSearchExactState: () => { this.transcriptSearch.clearSearchExactState() },
      searchPresentationDiagnostics: () => this.transcriptSearch.searchDiagnostics(),
      transcriptPresentationDiagnostics: () => this.transcriptPresentationDiagnostics,
      renderedViewSearch: () => this.transcriptSearch.currentRenderedViewSearch(),
      searchTarget: () => this.transcriptSearch.currentSearchTarget(),
      messageRows: () => this.messageRows,
      setMessageRows: rows => { this.messageRows = rows },
      markFullscreenRowsDirty: () => { this.fullscreenRowsDirty = true },
      clearFocusLiveHeightState: () => this.transcriptViewport.clearFocusLiveHeightState(),
      resetFullscreenTextSelection: () => { this.fullscreen?.resetTextSelection() },
      expandBoundary: () => this.expandBoundary(),
      userExpandBoundary: () => this.userExpandBoundary(),
      projectedBlocks: projectionExpanded => this.projectedBlocks(projectionExpanded),
      applyWorkPreparing: (blocks, focusExpandedTurns) => this.applyWorkPreparing(blocks, focusExpandedTurns),
      interleaveLocalShellCards: blocks => this.interleaveLocalShellCards(blocks),
      shouldShowInheritedFoldBanner: () => this.shouldShowInheritedFoldBanner(),
      renderTranscriptBlocks: (projectionExpanded, width, blocks) => this.renderTranscriptBlocks(projectionExpanded, width, blocks),
      renderTranscriptBlock: (block, projectionExpanded, boundary, userBoundary, width, resolvedComponent) => this.renderTranscriptBlock(block, projectionExpanded, boundary, userBoundary, width, resolvedComponent),
      componentForTranscriptBlock: (block, projectionExpanded, boundary, userBoundary, width) => this.componentForTranscriptBlock(block, projectionExpanded, boundary, userBoundary, width),
      decorateCurrentOwnerHeader: (renderedBlocks, width) => this.transcriptSearch.decorateCurrentOwnerHeader(renderedBlocks, width),
      remeasureTranscriptBlocks: (blocks, width) => this.remeasureTranscriptBlocks(blocks, width),
      updateRenderedViewSearchGeometry: (renderedBlocks, width, paddingRows) => this.transcriptSearch.updateRenderedViewSearchGeometry(renderedBlocks, width, paddingRows),
      resolveCurrentSearchGeometry: (selection, blockContentRow) => this.transcriptSearch.resolveCurrentSearchGeometry(selection, blockContentRow),
      setCurrentSearchGeometry: (range, segments) => { this.transcriptSearch.setCurrentSearchGeometry(range, segments) },
      renderTranscriptChrome: mount => this.renderTranscriptChrome(mount),
      transcriptChromeHeight: () => this.transcriptChromeHeight,
      setTranscriptContentHeight: height => { this.transcriptContentHeight = height },
      renderTodoPanel: () => { this.renderTodoPanel() },
      requestRender: () => this.requestRender(),
      focusLivePaddingFor: (renderedBlocks, projectionExpanded, width) => this.focusLivePaddingFor(renderedBlocks, projectionExpanded, width),
      focusLivePaddingEnabled: () => this.transcriptViewport.focusLivePaddingEnabled(),
      focusLivePaddingRows: () => this.transcriptViewport.focusLivePaddingRowsMap(),
      mutateTranscriptDisclosure: mutate => this.transcriptDisclosure.mutateTranscriptDisclosure(mutate),
      rekeyExpandedOverride: (previous, next) => { this.transcriptDisclosure.rekeyExpandedOverride(previous, next) },
      deleteExpandedOverride: message => { this.transcriptDisclosure.deleteExpandedOverride(message) },
      occurrenceCollapsed: (message, imageIndex) => this.transcriptDisclosure.occurrenceCollapsed(message, imageIndex),
      rekeyIdentityToken: (previous, next) => {
        const token = this.identityTokens.get(previous)
        if (token === undefined) return
        this.identityTokens.delete(previous)
        this.identityTokens.set(next, token)
      },
      forgetIdentityToken: message => { this.identityTokens.delete(message) },
      present: () => this.present,
      workspaceRoot: () => this.workspaceRoot,
      timelineReceiptDecimals: () => this.dockOverlays.timelineReceiptDecimals(),
      activityPhase: () => this.statusStore.snapshot().activity.phase,
      focusTiming: () => this.focusTiming,
      themeRevision: () => this.themeController.currentThemeRevision(),
      iconStyle: () => this.iconStyle,
      displaySubjectRunning: () => this.displaySubjectRunning(),
      workSpanExpanded: span => this.workSpanExpanded(span),
      imageLoader: () => this.imageLoader,
      imageTheme: () => this.imageTheme,
      imageScope: () => this.imageScope,
      graphics: () => this.graphics,
      imageProtocolPreference: () => this.imageProtocolPreference,
      settleThumbnailRender: () => { this.settleThumbnailRender() },
      scrollProfilerEnabled: () => this.scrollProfiler.enabled,
      addScrollFrameRemeasureMs: ms => { this.scrollFrameRemeasureMs += ms },
    })
    // Phase 2C: transcript search controller over a narrow host seam. The
    // controller owns every search state field and all search lifecycle,
    // presentation, reveal, highlight, proof, and viewport logic.
    this.transcriptSearch = new TranscriptSearchController({
      isDisposed: () => this.disposed,
      isFullscreen: () => this.fullscreen !== undefined,
      fullscreenScreen: () => this.fullscreen,
      mainScreen: () => this.tui,
      activeScreen: () => this.activeScreen,
      fullscreenScroll: () => this.fullscreenScroll,
      fullscreenRowsDirty: () => this.fullscreenRowsDirty,
      fullscreenTransitionDepth: () => this.fullscreenTransitionDepth,
      terminalColumns: () => this.terminal.columns,
      terminalRows: () => this.terminal.rows,
      isTerminalPresentationActive: () => this.terminalPresentation.isPresentationActive(),
      setFullscreen: (enabled, options) => { this.setFullscreen(enabled, options) },
      requestRender: force => this.requestRender(force),
      showOverlayOnHost: (component, options, ownership) => this.showOverlayOnHost(component, options, ownership),
      hasVisibleModalOverlay: () => this.overlayBroker.hasVisibleModalOverlay(),
      hasFocusedOverlay: () => this.overlayBroker.hasFocusedOverlay(),
      isOnlyVisibleOverlay: overlay => this.overlayBroker.isOnlyVisibleModal(overlay),
      hasActiveWorkspace: () => this.workspaceLeaseHost.hasActiveWorkspace(),
      hasActiveQuestions: () => this.activeQuestions !== undefined,
      approvalsHasPending: () => this.approvals.hasPending(),
      hasActiveSaveLocation: () => this.activeSaveLocation !== undefined,
      hasOptionalSeat: () => this.optionalSeat !== undefined,
      isTaskQuickFocused: () => this.taskQuick.focused,
      resolveKeybinding: data => this.keybindings.resolve(data, this.keybindingContext()),
      toggleExpandKeyAvailable: () => this.keybindings.keyHint('app.transcript.toggleExpand') !== '',
      notifySearchQuery: query => { this.events.onSearchQuery?.(query) },
      admitSearchOpen: scope => this.events.onSearchOpen?.(scope),
      requestSearchScope: scope => { this.events.onSearchScope?.(scope) },
      notifySearchClosed: reason => { this.events.onSearchClose?.(reason) },
      displayPreset: () => this.displayState.preset,
      messages: () => this.messages,
      turnActivities: () => this.transcriptProjection.turnActivities,
      mountedTranscriptBlocks: () => this.mountedTranscriptBlocks,
      messageComponents: () => this.messageComponents,
      transcriptPublicationEpoch: () => this.transcriptPublicationEpoch,
      transcriptWelcomeHeight: () => this.transcriptWelcomeHeight,
      transcriptContentHeight: () => this.transcriptContentHeight,
      transcriptRenderWidth: () => this.transcriptRenderWidth(),
      iconStyle: () => this.iconStyle,
      searchSourceRegionsByMessage: message => this.transcriptProjection.searchSourceRegionsByMessage.get(message),
      canonicalStructureIndex: () => this.canonicalStructureIndex(),
      openWorkOwners: () => this.openWorkOwners,
      focusProjectionExpandedTurns: () => this.focusProjectionExpandedTurns(),
      focusMaterializedWorkOwners: projectionExpanded => this.focusMaterializedWorkOwners(projectionExpanded),
      planRevealTarget: () => this.planRevealTarget(),
      expandBoundary: () => this.expandBoundary(),
      userExpandBoundary: () => this.userExpandBoundary(),
      transcriptDisclosureActionAvailable: () => this.transcriptDisclosureActionAvailable(),
      workIsContainerForCurrentPreset: () => this.workIsContainerForCurrentPreset(),
      contextClusterDefaultExpanded: () => this.contextClusterDefaultExpanded(),
      messageFoldDisclosureAvailable: () => this.messageFoldDisclosureAvailable(),
      thinkingDisclosureAvailable: () => this.thinkingDisclosureAvailable(),
      deliveredFilesMasterOwned: () => this.deliveredFilesMasterOwned(),
      deliveredFilesEntryAvailable: () => this.deliveredFilesEntryAvailable(),
      userDisclosureAffordanceAvailable: () => this.userDisclosureAffordanceAvailable(),
      userMessageCompactsAtCurrentWidth: message => this.userMessageCompactsAtCurrentWidth(message),
      isHostUserDisclosure: message => this.isHostUserDisclosure(message),
      expandedContextClusterOwners: () => this.transcriptDisclosure.expandedContextClusterOwners(),
      regularBulkOwnsTurn: turn => this.regularBulkOwnsTurn(turn),
      effectiveMessageExpanded: (message, boundary, userBoundary, includeTemporaryReveal) =>
        this.transcriptDisclosure.effectiveMessageExpanded(message, boundary, userBoundary, includeTemporaryReveal),
      forcesMessageExpandedTemporarily: message => this.forcesMessageExpandedTemporarily(message),
      forcesSubCallExpandedTemporarily: subCallId => this.forcesSubCallExpandedTemporarily(subCallId),
      promoteExpandedOverride: message => this.transcriptDisclosure.promoteExpandedOverride(message),
      promoteWorkOwner: owner => this.transcriptDisclosure.promoteWorkOwner(owner),
      promoteContextClusterOwner: owner => this.transcriptDisclosure.promoteContextClusterOwner(owner),
      promoteFocusTurn: turn => this.transcriptDisclosure.promoteFocusTurn(turn),
      promoteSubCalls: subCallIds => this.transcriptDisclosure.promoteSubCalls(subCallIds),
      promoteWorkflowRun: runId => this.transcriptDisclosure.promoteWorkflowRun(runId),
      promoteWorkflowPhase: (runId, phaseKey) => this.transcriptDisclosure.promoteWorkflowPhase(runId, phaseKey),
      bumpWorkflowDisclosureRevision: () => { this.transcriptDisclosure.bumpWorkflowDisclosureRevision() },
      ensureMessageComponent: message => {
        this.componentForMessage(message, this.expandBoundary(), this.transcriptRenderWidth(), this.userExpandBoundary())
      },
      clearFocusLiveHeightState: () => { this.transcriptViewport.clearFocusLiveHeightState() },
      rebuildMessages: reason => { this.transcriptProjection.rebuildMessages(reason) },
      refreshMessageRows: () => { this.transcriptProjection.refreshMessageRows() },
      isInheritedHistoryFoldedActive: () => this.isInheritedHistoryFoldedActive(),
      clearInheritedHistoryFold: () => { this.inheritedHistoryFolded = false },
      recordSearchOwnerResolution: () => { this.transcriptPresentationDiagnostics.searchOwnerResolutions += 1 },
    }, options.initialSearchCoverage ?? 'loaded-history')
    this.mediaViewersHost = new MediaViewersHost(this.overlayMountHost, {
      workspaceHost: this.workspaceLeaseHost,
      mountedImageOccurrences: () => this.mountedImageOccurrences(),
      mountedImageOccurrence: (message, imageIndex) => this.transcriptProjection.mountedImageOccurrence(message, imageIndex),
      identityToken: target => this.identityToken(target),
      imageLoader: this.imageLoader,
      svgRasterLoader: this.svgRasterLoader,
      graphics: this.graphics,
      imageProtocolPreference: this.imageProtocolPreference,
      imageTheme: this.imageTheme,
      hasBlockingModal: () => this.activeQuestions !== undefined || this.approvals.isActive() || this.activeSaveLocation !== undefined,
      visualSourceCurrent: handle => this.visualSourceCurrent(handle),
      clearVisualSelection: () => { this.transcriptProjection.clearVisualSelection() },
      copyVisualPayload: handle => this.copyVisualPayload(handle),
      notify: (text, kind) => this.notify(text, kind),
      requestRender: (force) => this.requestRender(force),
      taskStopKeyHint: () => this.keybindings.keyHint('tasks.stop'),
    })
    // Phase 2A: compose the pure transcript renderers over a narrow host seam.
    // The shared Maps remain owned by TuiApp until Phase 2B migrates them.
    const transcriptRendererHost: TranscriptRendererHost = {
      messageComponents: this.messageComponents,
      visualFigureHandles: this.visualFigureHandles,
      visualAssistantBodies: this.visualAssistantBodies,
      subCallHitsByMessage: this.transcriptProjection.subCallHitsByMessage,
      workflowHitsByMessage: this.workflowHitsByMessage,
      searchSourceRegionsByMessage: this.transcriptProjection.searchSourceRegionsByMessage,
      messageImageOccurrences: this.transcriptProjection.messageImageOccurrences,
      visualEpoch: () => this.transcriptProjection.visualEpoch,
      isVisualSelected: (message, ref) => this.isVisualSelected(message, ref),
      clearVisualSelectionFor: (message) => { this.transcriptProjection.clearVisualSelectionFor(message) },
      iconStyle: () => this.iconStyle,
      imageTheme: () => this.imageTheme,
      workspaceRoot: () => this.workspaceRoot,
      displayWorkspaceRoot: () => this.displayWorkspaceRoot(),
      isFullscreen: () => this.fullscreen !== undefined,
      imageLoader: () => this.imageLoader,
      svgRasterLoader: () => this.svgRasterLoader,
      graphics: () => this.graphics,
      imageProtocolPreference: () => this.imageProtocolPreference,
      keybindings: () => this.keybindings,
      present: () => this.present,
      renderers: () => this.renderers,
      themeRevision: () => this.themeController.currentThemeRevision(),
      searchPresentationRevision: () => this.transcriptSearch.currentSearchPresentationRevision(),
      subCallExpandedRevision: () => this.transcriptDisclosure.subCallExpandedRevision(),
      actionCardRevision: () => this.actionCardsHost.revision,
      hasActionCardPort: () => this.actionCardsHost.hasActionCardPort,
      timelineReceiptRevision: () => this.dockOverlays.timelineReceiptRevision,
      workflowDisclosureRevision: () => this.transcriptDisclosure.workflowDisclosureRevision(),
      timelineReceiptDecimals: () => this.dockOverlays.timelineReceiptDecimals(),
      transcriptRenderWidth: () => this.transcriptProjection.transcriptRenderWidth(),
      userExpandBoundary: () => this.userExpandBoundary(),
      messageRenderState: (message, boundary, userBoundary) => this.transcriptDisclosure.messageRenderState(message, boundary, userBoundary),
      subCallExpanded: id => this.transcriptDisclosure.subCallExpandedValues().has(id),
      forcesSubCallExpandedTemporarily: id => this.forcesSubCallExpandedTemporarily(id),
      workflowRunOpen: message => this.transcriptDisclosure.workflowRunOpen(message),
      workflowPhaseOpen: (runId, phaseKey, phase) => this.transcriptDisclosure.workflowPhaseOpen(runId, phaseKey, phase),
      searchContextMember: message => this.transcriptSearch.searchContextMember(message),
      actionCardTailProposal: message => this.actionCardsHost.actionCardTailProposal(message),
      withActionCardTail: (body, message, width) => this.actionCardsHost.withActionCardTail(body, message, width),
      deliveredFilesPointerOwned: () => this.deliveredFilesPointerOwned(),
      deliveredFilesEntryAvailable: () => this.deliveredFilesEntryAvailable(),
      contextSenderDisplayNameOf: message => this.contextSenderDisplayNameOf(message),
      expandHint: hint => this.expandHint(hint),
      localShellSubmissionOf: message => this.localShellSubmissionOf(message),
      questionAnswerText: message => this.questionAnswerText(message),
      userDisclosureAffordanceAvailable: () => this.userDisclosureAffordanceAvailable(),
      messageFoldDisclosureAvailable: () => this.messageFoldDisclosureAvailable(),
      userCompactMarker: (hiddenRows, availableWidth, hint) => this.userCompactMarker(hiddenRows, availableWidth, hint),
      renderOwner: () => this,
      capturedImageOccurrences: {
        get: () => this.transcriptProjection.capturedImageOccurrences(),
        set: (value) => { this.transcriptProjection.setCapturedImageOccurrences(value) },
      },
      recordImageOccurrence: (message, imageIndex, ref) => this.transcriptProjection.recordImageOccurrence(message, imageIndex, ref),
      imageThumbnail: (ref, message, imageIndex, collapsedRef) => this.transcriptProjection.imageThumbnail(ref, message, imageIndex, collapsedRef),
      occurrenceCollapsedRef: (message, imageIndex) => this.transcriptProjection.occurrenceCollapsedRef(message, imageIndex),
      settleThumbnailRender: () => this.settleThumbnailRender(),
      copyVisualPayload: handle => this.copyVisualPayload(handle),
      openSvgViewer: handle => this.openSvgViewer(handle),
      onRendererError: record => { this.rendererError?.(record) },
      onRendererRecovered: record => { this.rendererRecovered?.(record) },
    }
    this.transcriptMessageRenderer = new TranscriptMessageRenderer(transcriptRendererHost)
    this.editorSeat = new EditorSeatMount()
    this.editorSeat.replace(this.editor)
    // If a plugin editor already won the registry (registration before
    // the surface), hand off immediately. MUST run after editorSeat
    // exists — the handoff re-mounts the seat child (mountSeatChild
    // replaces this.editorSeat's occupant through the NON-owning mount;
    // the previous occupant is never disposed by the seat).
    this.reconcileEditorWinner()
    // Image UX PR1: the ONE first-party composer draft preview. It projects
    // the EXPANDED composer draft (the submission text); the editor's
    // canonical placeholders stay the submission authority. The band sits
    // directly below the plugin widget zone and above the editor seat on
    // BOTH roots.
    this.draftImagePreview = new DraftImagePreview({
      getDraftText: () => this.draftPreviewText(),
      source: this.draftImagePreviewSource ?? { values: () => [] },
      maxRows: (width) => this.draftImagePreviewMaxRows(width),
      fullscreenMouse: () => this.fullscreen !== undefined,
      removable: (occurrence) => this.draftPreviewCanRemove(occurrence),
      // Image-6B: a settled JPEG/WebP derivation must repaint the mounted
      // surface; the component owns no screen and never paints by itself.
      requestRender: () => this.requestRender(),
      imageProtocolPreference: this.imageProtocolPreference,
      ...(this.graphics === undefined ? {} : { graphics: this.graphics }),
    }, this.imageTheme ?? { fallbackColor: text => color.textDim(text) })
    // The working row sits between the todo panel and the editor seat so it
    // is always the row directly above the editor border (pi's
    // statusContainer). The widget zones sit directly around the editor
    // seat: above between the working row and the seat, below between the
    // seat and the footer. The on-demand Task Quick accessory (B4-B, Owner
    // revision 2026-10-15) is the band UNDER THE WHOLE FOOTER — the last
    // visible region of the frame — so it sits after the footer; unfocused
    // it paints zero rows (no separator, no blank band).
    this.tui.addChild(this.header)
    this.tui.addChild(this.viewerSubjectBar)
    this.tui.addChild(this.messagesView)
    this.tui.addChild(this.worktreeDock)
    this.tui.addChild(this.dock)
    this.tui.addChild(this.todoPanel)
    this.tui.addChild(this.goalLine)
    this.tui.addChild(this.queuePane)
    this.tui.addChild(this.working)
    this.tui.addChild(this.widgetsAbove)
    this.tui.addChild(this.draftImagePreview)
    this.tui.addChild(this.editorSeat)
    this.tui.addChild(this.widgetsBelow)
    this.tui.addChild(this.footer)
    this.tui.addChild(this.taskQuick)
    this.tui.setFocus(this.editor)
    // Input routes through routeInput (see its doc): every screen's input
    // funnels through the app's single dispatch path.
    this.tui.addInputListener((data) => this.routeInput(data))
    // Phase 3A / PR-B: the LAST listener on this screen keeps the host's own
    // terminal protocol chunks away from an optional seat tenant (see
    // protocolSinkFence). Inert while no tenant owns the keyboard, so the
    // pre-existing editor/overlay mouse and focus-report behavior is untouched.
    this.tui.addInputListener((data) => this.protocolSinkFence(data))
    this.editor.setWorkingStatusIndicator(this.working)
    this.queueLayoutReady = true
  }

  /**
   * App-level input routing: every screen's raw input (main + fullscreen)
   * funnels through the app's single dispatch path, so shortcuts, question
   * flows and the editor see one consistent key stream regardless of which
   * screen is active.
   *
   * Repaint ownership (the old autocomplete bridge is GONE): the editor
   * emits a render request for its own visible state at the exact moment it
   * changes — including the ASYNC autocomplete commit, which lands long
   * after the keystroke that started it — and TuiEditor routes that request
   * into {@link TuiApp.requestRender}, which targets the current active
   * screen. The former double-microtask guess ("the provider probably
   * finished within two microtasks of the keystroke") missed every commit
   * that took longer (directory accept's 20ms debounce + fd/fallback
   * discovery) and forced a redundant full redraw on every keystroke while
   * a dropdown was open; the routed render view replaces both behaviors
   * deterministically.
   * @param data - the raw input sequence.
   */
  private routeInput(data: string): TuiInputListenerResult {
    return this.handleInput(data)
  }

  /** Commit the app's CURRENT effective submit keys into the
   * PROCESS-GLOBAL fork keybindings (`getKeybindings().setUserBindings` —
   * X037: the fork editor routes the submit key through its OWN
   * tui.editor.submit binding; `tui.input.submit` is reset to its builtin
   * default in the same write so a pre-X037 instance/test remap cannot
   * leak into every plain Input). Callable only while this surface owns
   * the process slot (review P2: the singleton must never be repainted by
   * a constructed-but-not-started or non-owning TuiApp). */
  private syncForkEditorSubmitKeys(): void {
    const kb = getKeybindings()
    kb.setUserBindings({
      ...kb.getUserBindings(),
      'tui.input.submit': 'enter',
      'tui.editor.submit': this.editorSubmitKeys.length === 0
        ? []
        : this.editorSubmitKeys.length === 1
          ? this.editorSubmitKeys[0]!
          : [...this.editorSubmitKeys],
    })
  }

  /** Enter raw mode and start rendering. Re-vendor lifecycle follow-up
   * P3: starting also CLAIMS the process's single live-TUI slot (the fork
   * keybindings are process-global) — a second concurrently live surface
   * deterministically rejects here instead of silently sharing keybinding
   * state. The slot is claimed on the FIRST start only: stop() does NOT
   * release it (a stopped-but-not-disposed surface still owns the
   * process-global keybinding namespace), so a start/stop round-trip does
   * not re-claim or re-sync the fork submit keys. It is released only after
   * the FINAL dispose() completes its teardown (fail-closed; see
   * tui/process-slot.ts). The external-editor round-trip uses the
   * screen-level suspend/resume pair, never this process slot. */
  start(): void {
    // A disposed surface can never become live again (M0 — dispose is
    // latched). Starting it would claim the process live-TUI slot with no
    // release path left and poison the whole process (a later fresh app
    // would be rejected forever); fail loudly instead of silently "not
    // starting" (re-vendor lifecycle follow-up P3 review finding).
    if (this.disposed) {
      throw new Error('cannot start a disposed TuiApp')
    }
    this.surfaceStopped = false
    // RFL009: complete the FULL accepted commit that settled while the
    // surface was stopped — the recall row first (the text is still
    // in the hold record), then the clear. The screen paints its FIRST
    // post-restart frame below, so the cleared composer is the only frame
    // the user ever sees; the stopped screen itself was never repainted.
    if (this.deferredAcceptedSettle !== undefined) {
      const deferred = this.deferredAcceptedSettle
      this.deferredAcceptedSettle = undefined
      if (deferred.remember && this.inputHistory.hasMemoryRecall()) {
        // The process memory was ALREADY committed at the logical settlement
        // (record-after-callback must not depend on the physical screen).
        // Re-presenting only re-projects that snapshot into the restarted mirror.
        this.inputHistory.restoreEditorRecall(false)
      }
      this.clearSubmittedDraft()
      this.resetEditorMode()
    }
    // R5-1/RFL016: replay a parked restore obligation on EVERY
    // re-presentation — a rejected or indeterminate settlement also parks
    // text while stopped, and a re-presentation with no deferred accepted
    // clear at all must still replay. Runs AFTER any deferred accepted clear,
    // so the restored text is NEW live content, never part of the accepted
    // document.
    this.events.onDeferredDraftRestore?.()
    const firstStart = !this.processTuiSlotClaimed
    if (firstStart) {
      claimProcessTuiSlot(`tui-${Date.now().toString(36)}`)
      this.processTuiSlotClaimed = true
      // Review P2: only NOW — after owning the process slot — may the
      // app commit its effective submit keys into the process-global
      // fork keybindings (the constructor and any pre-start rebuilds
      // only cached them).
      this.syncForkEditorSubmitKeys()
    }
    try {
      this.tui.start()
      // The stopped Fullscreen screen may have replaced terminal rows outside
      // the main screen's differential cache; repaint the restarted main frame.
      if (!firstStart) this.tui.requestRender(true)
    } catch (error) {
      // A throw must never leak the claimed slot (plan §11).
      if (firstStart && this.processTuiSlotClaimed) {
        this.processTuiSlotClaimed = false
        releaseProcessTuiSlot()
      }
      throw error
    }
    // A stop() before this start (a plain stop/start round-trip) cleared the
    // physical progress indicator; re-assert the desired state (plan §7).
    this.terminalPresentation.enterTerminalPresentation()
    // stop() disposed the per-screen scheme registrations: a restarted app must
    // hear Mode 2031 reports again now that its screens are live (the screens
    // themselves re-enable the mode in start()).
    this.refreshSchemeRegistrations()
    // A stop/start round trip is a screen hand-off on the SAME object: the shared completion
    // point re-samples a terminal observation that stop() released, so a restarted surface
    // cannot stay on a stale palette until some later report.
    this.themeController.completeScreenHandoff()
    // The screen is physically live again. This observation is read-only and
    // belongs to the same successful boundary as the presentation re-entry.
    this.onTerminalOwnership?.(true)
  }

  /**
   * The fullscreen right-click paste: read the clipboard through the
   * host's platform policy, then feed the text to the FOCUSED component
   * as a bracketed paste (both the fork Editor and plain Input understand
   * the markers; their paste paths clean newlines). The feed bypasses
   * routeInput deliberately — a synthetic paste is not user input, and
   * the host ladder must not get a chance to consume it as a shortcut.
   */
  private rightClickPasteFromClipboard(): void {
    const read = this.readClipboardText
    if (read === undefined) return
    // Capture the paste TARGET at right-click time (round-2 review P2):
    // the clipboard read is async, and focus may move while it runs (a
    // question closes, the user clicks the editor) — pasting into the
    // CURRENT focus owner would drop the content into the wrong input.
    // The screen identity is fenced too: a fullscreen toggle during the
    // read swaps the active screen entirely.
    const screen = this.activeScreen
    const target = screen.getFocusedComponent()
    if (target === null || target === undefined || target.handleInput === undefined) return
    // Fire-and-forget through the owned-task entry (AGENTS.md hard rule —
    // never a bare `void promise`): a clipboard-read failure is classified
    // and logged, never an unhandled rejection; success feeds the paste.
    this.events.runOwned?.('clipboard paste', async () => {
      let text: string | undefined
      try {
        text = await read()
      } catch {
        return // best-effort: no backend / helper failure is user-invisible
      }
      if (text === undefined || text === '') return
      // The right-click target must still be the focused component on the
      // SAME screen — otherwise the paste is dropped (never misdirected).
      if (this.disposed || this.activeScreen !== screen || screen.getFocusedComponent() !== target) return
      // PR2/F4: the paste is also dropped while a submission attempt owns the
      // composer document — the read may settle after the hold began, and the
      // synthetic handleInput feed deliberately bypasses the key ladder's
      // freeze. The ONE write admission is re-read HERE, at the write.
      if (!this.draftWriteAdmitted()) return
      // Call THROUGH the target — never cache the method: handleInput is a
      // prototype method (TuiEditor/Input/FocusForwardingFrame) that reads
      // `this`; a bare extracted call would run with this === undefined in
      // strict mode and throw on the first access. The `!` is safe: the
      // guard above plus the focus-identity re-check guarantee the method
      // exists on the still-focused component.
      target.handleInput!(`\x1b[200~${text}\x1b[201~`)
      // PR-D (external review P2 / internal F3): this synthetic paste
      // deliberately bypasses routeInput, but it is NOT exempt from the host
      // budget sync. The Save Location prompt clears its suggestion list
      // SYNCHRONOUSLY on input and only calls onChange after the async
      // directory completion resolves — so a taller prompt frame shrinks here
      // while the fullscreen widget grant and the footer capacity are still
      // derived from the old (taller) seat. Go through the host render funnel
      // instead of painting the raw screen.
      this.requestRender()
    }, { onCancel: () => {}, onError: () => {} })
  }

  /**
   * MINIMAL suspend for the external-editor round-trip (Ctrl+G): stops
   * ONLY the active screen — a fullscreen surface is stopped with
   * `preserveScreen` (exit the alt buffer WITHOUT replaying the transcript
   * into the main buffer; $EDITOR takes the terminal over) and its
   * renderer INSTANCE survives, so {@link resumeTerminalSurface} can
   * re-enter the SAME fullscreen surface. This deliberately replaces the
   * old `stop()/start()` pair, which dropped `this.fullscreen` entirely:
   * returning from $EDITOR always landed on the regular screen (P2
   * lifecycle violation — the external-editor round-trip is documented as
   * a temporary transition INSIDE one surface generation). Questions,
   * approvals, the busy indicator and extension registrations all survive
   * the round-trip (they die only with dispose()).
   */
  private suspendTerminalSurface(): void {
    // A workspace (Job OR Settings) leases its OWN terminal screen: $EDITOR
    // must never take the PTY over while that screen is still the physical
    // owner. Leave the workspace first (the SAME close path Esc uses, restoring
    // the surface the user was in), then suspend that surface. The exclusive
    // operation owns the lease freeze across suspend, external work and resume.
    this.workspaceLeaseHost.currentJobWorkspace()?.close()
    if (this.disposed || this.surfaceStopped) return
    this.workspaceLeaseHost.currentWorkspaceLease()?.close()
    if (this.disposed || this.surfaceStopped) return
    this.keybindings.cancelLeader()
    this.clearExitConfirmation()
    this.lastEscapeAt = undefined
    // The stopped screen cannot paint: a latched profiler window would
    // otherwise bill the $EDITOR dwell time to the next post-resume frame.
    this.resetScrollProfileFrame()
    // The PTY is about to belong to $EDITOR: fold the desired progress state
    // only — never write (or keepalive) into the editor's terminal. The
    // observation the screen is running is invalidated BEFORE that physical loss,
    // so its `undefined` can never read as a timeout/fallback.
    this.themeController.invalidateAutoThemeObservation()
    this.terminalPresentation.leaveTerminalPresentation()
    if (this.disposed || this.surfaceStopped) return
    if (this.fullscreen !== undefined) {
      this.fullscreen.stop({ preserveScreen: true })
    } else {
      try {
        this.terminal.write(DISABLE_FOCUS_REPORTING)
      } catch {
        // A broken stdout degrades focus reporting silently.
      }
      if (this.disposed || this.surfaceStopped) return
      this.tui.stop()
    }
    // A synchronous sink on the retirement write may have re-entered with a
    // NEW acquisition (start()); releasing ownership HERE — after the screen is
    // stopped — keeps the latch consistent with the physical screen no matter
    // how the reentry ordered itself. A no-op when nothing re-acquired.
    this.terminalPresentation.leaveTerminalPresentation()
  }

  /**
   * Re-enter the surface {@link suspendTerminalSurface} stopped. Focus
   * is deliberately NOT reassigned: TuiBase keeps its focusedComponent
   * across stop/start on the same instance, so whatever owned focus before
   * the suspend (the seat editor, an active question's QuestionFrame, an
   * Approval action sheet) still owns it — forcing the seat editor here would
   * break a live question's modal focus and IME anchor.
   */
  private resumeTerminalSurface(): void {
    if (this.fullscreen !== undefined) {
      this.fullscreen.start()
      this.fullscreen.requestRender(true)
    } else {
      this.tui.start()
      this.tui.requestRender(true)
    }
    // The suspend stopped the active screen (clearing OSC 9;4 + its
    // keepalive): restore a still-desired busy state (plan §7/§12.7).
    this.terminalPresentation.enterTerminalPresentation()
    // The exclusive terminal may have changed focus-reporting or title modes
    // before restoring them; re-assert the surface-owned presentation facts.
    try {
      this.terminal.write(ENABLE_FOCUS_REPORTING)
    } catch {
      // A broken stdout degrades focus reporting silently.
    }
    // A screen that was STOPPED owned no terminal, so the SIXEL readiness
    // projection must be re-bound and re-observed here: the suspend also released
    // the OSC 11 observation, and a resize processed while $EDITOR held the tty
    // invalidated the cell facts. The scheme fan-out is the same ownership seam
    // every other handoff uses. (RFL-015.)
    this.refreshSchemeRegistrations()
    if (this.graphics?.mode === 'sixel' || this.graphics?.mode === 'zellij-negotiated') this.graphics.resample()
    // The suspend released the observation that screen owned; the resumed SAME screen
    // re-samples once when the latest intent still follows the terminal (the shared
    // hand-off completion point).
    this.themeController.completeScreenHandoff()
    // The screen is physically live again after the editor round-trip.
    this.onTerminalOwnership?.(true)
    if (this.disposed || this.surfaceStopped) return
    try {
      this.restoreTerminalTitle?.()
    } catch {
      // A broken stdout degrades the title update silently.
    }
  }

  /** Leave raw mode and stop rendering. The process live-TUI slot is
   * deliberately NOT released here (review-loop round 2): a stopped-but-
   * not-final-disposed surface is still a valid generation whose host
   * keybinding manager keeps syncing into the PROCESS-GLOBAL fork
   * keybindings — the slot is held until the FINAL dispose() (see
   * tui/process-slot.ts). */
  stop(): void {
    this.surfaceStopped = true
    // The terminal is being released NOW: report the loss before any screen
    // teardown, so an observer never writes into a stopped/foreign terminal.
    this.onTerminalOwnership?.(false)
    // The stop releases the screen's OSC 11 probe and later restarts the SAME
    // screen object: register the lifecycle invalidation BEFORE the physical
    // loss, so the released observation is a cancellation and the restarted
    // surface re-delivers the still-current demand once.
    this.themeController.invalidateAutoThemeObservation()
    this.transcriptSearch.clearTemporarySearchReaderFlags()
    this.workspaceLeaseHost.freezeWorkspaceLeases()
    // The stop is a terminal-ownership transition: NEW workspace leases are
    // refused for its whole duration, so a synchronous callback run by the
    // workspace close below cannot mint a screen that would outlive the stop. The
    // latch is cleared by the LAST step of the batch, so a throwing sibling can
    // never leave the surface permanently unable to lease.
    // From here on this TuiApp no longer owns the terminal for presentation:
    // a status arriving while stopped must only fold the desired state.
    this.terminalPresentation.leaveTerminalPresentation()
    // M3-6 PR3: the stop is ONE ordered non-truncating batch — a throwing
    // teardown step (a scheme disposer, a screen stop) must never skip the
    // later independent resources. The ordinary stop() still does NOT release
    // the process slot and does NOT bump the surface generation.
    const schemeDisposers = this.schemeDisposers
    this.schemeDisposers = []
    runSyncDisposalSteps('tui stop', [
      // The stop boundary is a terminal-ownership boundary: a leased
      // workspace screen (Job OR Settings) is released FIRST (through the same
      // close path Esc uses), so every screen stopped below is the only
      // remaining physical owner and no workspace screen keeps a terminal input
      // handler alive. It is an INDEPENDENT step like every other one here: a
      // throwing workspace close (a throwing observer release / owner
      // notification) must never truncate the terminal release, the modal
      // cancellations or the scheme cleanup. A close that synchronously restores
      // the return surface only re-asserts presentation, which the
      // `leaveTerminalPresentation` closing step below releases again.
      () => this.workspaceLeaseHost.currentJobWorkspace()?.close(),
      () => this.workspaceLeaseHost.currentWorkspaceLease()?.close(),
      () => this.closeTranscriptSearch('surface-change'),
      () => this.clearNotify(),
      // Issue #8: the exit-confirmation timer dies with the surface — a stopped
      // TUI must never fire a stale disarm into a dead footer.
      () => this.clearExitConfirmation(),
      // A stop/start cycle is a fresh surface lifecycle: a PENDING leader
      // sequence must be cancelled (its timeout must never fire into the
      // stopped surface) and the interrupt double-action window must not
      // survive the restart (a post-start interrupt must not read as the
      // second press of a pre-stop one — convergence findings).
      () => this.keybindings.cancelLeader(),
      () => { this.lastEscapeAt = undefined },
      // A stop/start cycle may keep the instance but swap the physical screen:
      // the transient Host Editor `←←` latch never crosses that boundary.
      () => this.clearLeftWorkspaceArm(),
      () => this.working.dispose(),
      // Every pending question flow settles rejected: a stopped TUI must
      // not leave askQuestions promises hanging forever.
      () => this.cancelQuestionFlows(),
      // The same for an active Save Location prompt: a stopped TUI must not
      // leave askSaveLocation promises hanging forever.
      () => this.cancelSaveLocationPrompt(),
      // Each scheme disposer is an INDEPENDENT step: one plugin's teardown
      // throw cannot strand its siblings.
      ...schemeDisposers.map(dispose => () => dispose()),
      () => this.transcriptViewport.clearFocusLiveHeightState(),
      () => this.clearRenderedViewSearch(),
      () => this.resetScrollProfileFrame(),
      () => { if (!this.exclusiveTerminalHandoffCompleted) this.tui.stop() },
      () => { if (!this.exclusiveTerminalHandoffCompleted) this.fullscreen?.stop() },
      () => { this.fullscreen = undefined },
      () => { this.fullscreenScroll = undefined },
      // A synchronous sink on the retirement write (or on a screen stop) may
      // have re-entered with a NEW acquisition. A lifecycle operation that ends
      // by stopping the screen must end with ownership RELEASED, so the latch
      // can never claim a terminal whose screen this stop just killed (and a
      // live record can never outlive it). Independent cleanup above is never
      // truncated; a no-op when nothing re-acquired.
      () => this.terminalPresentation.leaveTerminalPresentation(),
      // The transition is over (the batch attempted every sibling even when one
      // threw): a later start()/round-trip may lease a workspace again.
      () => { this.workspaceLeaseHost.unfreezeWorkspaceLeases() },
    ])
  }

  /**
   * Project the terminal-local Session cwd onto Tern as OSC 7. Delegates to
   * {@link TerminalPresentationController.setTerminalCwd}.
   */
  setTerminalCwd(cwd: string | undefined): void {
    this.terminalPresentation.setTerminalCwd(cwd)
  }

  /**
   * Project the authoritative main-Agent running truth and settled outcome onto
   * the terminal. Delegates to
   * {@link TerminalPresentationController.setTerminalProgress}.
   */
  setTerminalProgress(active: boolean, outcome?: TerminalProgressOutcome): void {
    this.terminalPresentation.setTerminalProgress(active, outcome)
  }

  /**
   * Atomically fail-close terminal progress after a Remote loss or
   * progress-stream failure. Delegates to
   * {@link TerminalPresentationController.failClosedTerminalProgress}.
   */
  failClosedTerminalProgress(): void {
    this.terminalPresentation.failClosedTerminalProgress()
  }

  /**
   * The protocol selection this surface really applies right now. Delegates to
   * {@link TerminalPresentationController.currentTerminalProgressMode}.
   */
  currentTerminalProgressMode(): TerminalProgressMode {
    return this.terminalPresentation.currentTerminalProgressMode()
  }

  /**
   * Apply the persisted "Terminal progress" protocol selection live. Delegates
   * to {@link TerminalPresentationController.setTerminalProgressMode}.
   */
  setTerminalProgressMode(mode: TerminalProgressMode): void {
    this.terminalPresentation.setTerminalProgressMode(mode)
  }

  /**
   * Whether the interaction currently owning the response surface is a wait the
   * main Agent is BLOCKED on. A CONTINUED (late-answer) Agent question and every
   * Client-local flow are `false`: the phase alone cannot tell them apart, so the
   * fact is supplied by the caller that owns the lifecycle and carried by the
   * presented flow itself.
   */
  private agentInputWaitActive(): boolean {
    if (this.activeQuestions?.agentInputWait === true) return true
    return this.approvals.activeAgentInputWait() === true
  }

  /**
   * FINAL surface disposal: the last lifecycle boundary (M0). Idempotent;
   * detaches the surface so old-generation callbacks become benign no-ops;
   * cancels every still-owned interactive resource (question flows, notify
   * timer, overlay graph, terminal-theme tracking). An ordinary `stop()`
   * (external-editor round-trip, mode switches) is NOT disposal — the
   * surface generation survives stop/start, so extension registrations stay
   * valid across the round-trip.
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearModalPeekState()
    // No automatic observation survives the surface: the running flight's
    // disposed check refuses every commit, and the tenure/pending facts retire.
    this.themeController.retireForDispose()
    this.transcriptSearch.clearTemporarySearchReaderFlags()
    this.pasteRanges.retireAll()
    this.pasteEditAnchor = undefined
    // M3-6 PR3: the final teardown is ONE ordered non-truncating batch. Every
    // independent resource is attempted even when a sibling throws; the
    // process live-TUI slot stays CLAIMED unless the WHOLE batch settles
    // (review-loop round 2 fail-closed contract — see the tail).
    // One-shot release slots are retired BEFORE their callback runs (D2), so a
    // throwing teardown cannot leave a live callback behind a latched
    // `disposed` surface.
    const scrollProfileRestore = this.scrollProfileOriginalWrite
    this.scrollProfileOriginalWrite = undefined
    const statusStoreUnsubscribe = this.statusStoreUnsubscribe
    this.statusStoreUnsubscribe = undefined
    const extensionLeases = [...this.extensionOverlayLeases]
    const advancedLeases = [...this.advancedOverlayLeases]
    const companionPanelLeases = [...this.companionPanelOverlayLeases]
    const unstableLeases = [...this.unstableMountLeases]
    const brokerSettles = [...this.pendingBrokerSettles]
    // Phase 3B / B3-A: the History panel is the optional seat tenant, so its
    // teardown below (`optionalSeat.close()`) is the ONE release path; the seat
    // identity is dropped with it.
    this.inputHistory.retireHistoryLease()
    // D0: pre-retire the retained /model and /preset picker slots before the
    // final disposal batch runs (their components die in D5).
    this.pickersHost.preRetireForDispose()
    // Phase 3A / PR-B: pre-retire the optional seat tenant BEFORE any modal
    // settlement below can run its restore path — the identity is dropped and
    // the latch is committed here, the caller's cleanup rides the SAME
    // non-truncating batch (so a throwing tenant cleanup can never skip the
    // Approvals/Question/Save/Holder teardown, and vice versa).
    const optionalSeat = this.optionalSeat
    this.optionalSeat = undefined
    if (optionalSeat !== undefined) optionalSeat.finalized = true
    runSyncDisposalSteps('tui dispose', [
      // The transient Host Editor `←←` latch dies with the surface.
      () => this.clearLeftWorkspaceArm(),
      // Delivered files (PR1): the retained panel is released BEFORE the
      // broker's physical unmount, so its recorded hit map can never survive
      // into a dying surface.
      () => this.closeDeliveredFiles(),
      () => this.closeQueueManager(),
      () => this.dockOverlays.closeQueueInspector(),
      () => this.closeWorktreeOverlay(),
      () => this.dockOverlays.detachWorktreeController(),
      () => this.closeTimelineOverlay(),
      () => this.dockOverlays.detachTimelineController(),
      () => this.closeAutoResumeOverlay(),
      () => { this.quickProbeEpoch += 1; this.quickProbePending = false; this.quickTaskLeave?.() },
      // Phase 3B / B1-A / B2-A: the leased workspace screen (Job OR Settings) is
      // released FIRST — through the SAME close path Esc uses, so its owner
      // notification still runs exactly once, its temporary alt screen never
      // keeps a terminal input handler into the dying surface, and the overlay
      // teardown below never meets a foreign physical owner. `disposed` is
      // already latched, so the close deliberately skips the screen restore.
      () => this.workspaceLeaseHost.currentJobWorkspace()?.close(),
      () => this.workspaceLeaseHost.currentWorkspaceLease()?.close(),
      // The optional tenant is released FIRST (its identity is already gone):
      // no later settlement, projection or focus path in this batch may touch
      // it, and no stale surface callback can survive the teardown.
      ...(optionalSeat === undefined ? [] : [() => optionalSeat.close()]),
      // Release the composer preview's short-lived Image/base64 caches with
      // the surface (the component is non-owning in the shared roots).
      () => this.draftImagePreview.dispose(),
      // The host Editor's undo leases die with this surface: a re-created
      // surface must never act on a retired editor's history.
      () => this.releaseDraftPreviewUndoLeases(),
      // The diagnostic scroll-profiler instrumentation dies with the app: the
      // write-wrap is unwrapped first and any latched frame window discarded.
      () => this.resetScrollProfileFrame(),
      () => {
        if (scrollProfileRestore !== undefined) {
          (this.terminal as Terminal & { write: (data: string) => void }).write = scrollProfileRestore
        }
      },
      // The keybinding manager dies FIRST: every later teardown callback
      // (approval settles, extension/editor disposal) could rebuild the
      // keymap and schedule rendering — the disposed manager makes those
      // rebuilds inert (PR review finding).
      () => this.keybindings.dispose(),
      // Restore the fork's global submit bindings to the builtin defaults:
      // the fork keybindings are PROCESS-GLOBAL, and a disposed surface
      // must not leak its remap/disable into a LATER TuiApp instance (PR
      // review finding — remap → stop → new app inherited ctrl+x/inert
      // Enter). The manager's constructor re-syncs the builtin default for
      // a fresh instance too; this covers the no-new-instance case. Both
      // the editor binding (X037) and the plain-Input default are restored.
      () => {
        try {
          const kb = getKeybindings()
          kb.setUserBindings({ ...kb.getUserBindings(), 'tui.input.submit': 'enter', 'tui.editor.submit': 'enter' })
        } catch {
          // Best effort: the global keybindings may already be torn down.
        }
      },
      // The store listener dies with the surface FIRST: the approval/flow
      // settlements below project into the store, and the notify must not
      // render a dead footer (a long-lived external store also stops
      // retaining this instance here).
      () => statusStoreUnsubscribe?.(),
      // Settle every pending approval BEFORE stop(): settling releases the
      // approval seat/sheet and any managed overlay it suspended (hideCursor),
      // and stop() ends with showCursor — the reverse order would leave the
      // user's cursor hidden after exit. Each entry is an INDEPENDENT step, so
      // one rejected prompt cannot strand its siblings' promises.
      ...this.approvals.teardownSettlementSteps(),
      () => this.workspaceLaunchers.disposeTrackedKeybindingEditors(),
      // Every physical overlay unmount happens BEFORE stop(): removing the
      // last overlay writes hideCursor, and stop() ends with showCursor —
      // the reverse order would leave the user's cursor hidden after exit
      // (the same discipline the approval settles above already follow).
      // This covers the plugin/advanced/unstable lease closes, the
      // imperative broker settles and the broker's final disposeAll.
      ...extensionLeases.map(lease => () => lease.close()),
      () => { this.extensionOverlayLeases.clear() },
      // Phase 2: close every still-owned ADVANCED interactive overlay lease
      // (the wrappers die with the surface; the plugin's dispose() runs).
      ...advancedLeases.map(lease => () => lease.close()),
      () => { this.advancedOverlayLeases.clear() },
      () => { this.advancedOverlayWrappers.clear() },
      ...companionPanelLeases.map(lease => () => lease.close()),
      () => { this.companionPanelOverlayLeases.clear() },
      () => { this.companionPanelOverlayShells.clear() },
      // Phase 3: close every still-owned UNSTABLE mount lease (the adapters
      // die with the surface; the plugin's dispose() runs).
      ...unstableLeases.map(lease => () => lease.close()),
      () => { this.unstableMountLeases.clear() },
      // Every lease close drops its own remount callback; drop any straggler
      // (history / model picker / preset picker) so no disposed surface keeps a
      // callback.
      () => { this.overlayRemounts.clear() },
      // Phase 4: settle every still-open imperative broker promise (select/
      // custom) — the picker/overlay dies with the surface; the promises
      // must not hang.
      ...brokerSettles.map(settle => () => settle()),
      () => { this.pendingBrokerSettles.clear() },
      () => this.closeTranscriptSearch('surface-change'),
       // FINAL teardown: physically unmount every still-tracked overlay
      // (disposeOnHide releases the panels — OutputViewer's refresh
      // interval, TaskBrowser's tick — exactly once) instead of merely
      // forgetting the handles. A caller that never invoked its closer must
      // not leave a ref'd interval firing into the disposed surface.
      () => this.overlayBroker.disposeAll(),
      () => this.stop(),
      // Image-7A: the managed graphics Core dies with the physical terminal.
      // The screens already emitted their own release/retire through the same
      // facade, so this only drops the ledger (never a late terminal write).
      () => this.graphics?.dispose(),
      () => { this.generation += 1 },
      () => this.clearNotify(),
      () => {
        if (this.notifyTimer !== undefined) {
          clearTimeout(this.notifyTimer)
          this.notifyTimer = undefined
        }
      },
      () => this.transcriptDisclosure.clearExpandedOverridesForDispose(),
      () => this.transcriptDisclosure.clearPendingUserExpandedForDispose(),
      () => this.clearRenderedViewSearch({ rebuild: false }),
      () => this.transcriptProjection.disposeMessageComponents(),
      () => { this.transcriptProjection.clearLocalMessagesForDispose() },
      () => { this.transcriptProjection.clearPendingTailRows() },
      // The transcript-search overlay dies with the surface: stale handles
      // must never focus() or repaint a dead component.
      () => { this.transcriptSearch.clearHandlesForDispose() },
      // D5: dispose the pre-retired /model and /preset retained components,
      // each attempt independent of the other's throw.
      () => this.pickersHost.disposeComponents(),
      () => { this.status = { model: '', cwd: '', branch: '', turns: 0, steps: 0 } },
      // Detach the extension surface host: its subscriptions and capability
      // set die with the surface (M2 stale-generation contract).
      () => this.extensionHost?.dispose(),
      // P1-12: the editor seat holder's FINAL disposal — every host
      // capability a plugin editor captured (replaceText, dispatch,
      // subscribe, invalidate) becomes inert; a late plugin callback can no
      // longer mutate the seat or dispatch a real submission.
      // The seat holder is non-owning for the permanent host editor, so final
      // surface teardown closes host-only resources explicitly here.
      () => this.editor.disposeHostResources(),
      () => this.editorSeatHolder.dispose(),
    ])
    // Re-vendor lifecycle follow-up P3 (review-loop round 2): release the
    // process slot ONLY after the completed final teardown — the
    // ownership covers the process-global keybinding namespace, which
    // every step above (keybinding manager, extension host, editor
    // holder) still owned while it ran. Deliberately NOT a finally: if
    // the final teardown throws, the slot stays claimed (fail-closed — a
    // half-torn-down surface must never be publicly replaceable by a new
    // one; the process is dying anyway).
    if (this.processTuiSlotClaimed) {
      this.processTuiSlotClaimed = false
      releaseProcessTuiSlot()
    }
  }

  /** The surface generation (M0): stable across start/stop/fullscreen/
   * external-editor round-trips, bumped only by a final dispose. */
  getSurfaceGeneration(): number {
    return this.generation
  }

  /** Whether this surface has been finally disposed (M0). */
  isDisposed(): boolean {
    return this.disposed
  }

  /**
   * Host-owned external URL activation: the SAME Client-local opener seam the
   * fullscreen OSC 8 link clicks use. A surface that owns an explicit user
   * "Open" action (the Settings `Host · Web UI` page) calls this instead of
   * reaching the platform opener itself, so a composition without an opener
   * (a headless/foreign renderer) learns that nothing was requested.
   * @param url - the official http/https URL to hand to the platform opener.
   * @returns `true` when an opener capability exists and the request was
   *          issued; `false` when this composition has none.
   */
  activateExternalUrl(url: string): boolean {
    const open = this.openExternalUrl
    if (open === undefined) return false
    open(url)
    return true
  }

  /**
   * M6: normalize raw terminal input to the public key identity (the ONLY
   * key shape a plugin ever sees). Returns undefined for protocol
   * artifacts (Kitty press/repeat/release), paste bursts and multi-char
   * input.
   * @param data - the raw terminal data.
   */
  normalizeKey(data: string): import('./extension/public-types.ts').NormalizedKey | undefined {
    // Protocol artifacts are filtered by the router FIRST (plan §11.2):
    // press/repeat/release events never reach plugin code.
    if (isKeyRelease(data) || isKeyRepeat(data)) return undefined
    return this.inputRouter.normalize(data)
  }

  /**
   * P1-5: route one raw input through a REPLACEMENT editor as a SEMANTIC
   * event. The replacement hook receives {@link EditorInputEvent} — never
   * raw terminal bytes (the host decoded the protocol in
   * editorInputEventOf). Returning true CONSUMES the event (the plugin
   * owns it); the seat adapter already isolates a throwing handler (the
   * plugin can never crash the host input path).
   *
   * When the replacement DECLINES the event:
   * - `forceEscapeRoute` (the Esc pre-route): return undefined so the
   *   caller's post-if host fallback runs (overlay Esc handling and the
   *   host's own single-Esc arming mint on re-entry);
   * - otherwise (the route.kind === 'editor' branch): the declined event
   *   is retried against plugin keybindings first (editorReplacement is
   *   flipped off so a binding may claim it), then Enter submits through
   *   the normal host path, and only then does the HOST EDITING fallback
   *   run — the vendored Editor at the replacement's current text/cursor,
   *   with the resulting draft/cursor copied back into the visible
   *   replacement (the P1-5 contract).
   */
  private handleReplacementEditorInput(
    data: string,
    context: Parameters<InputRouter['route']>[1],
    forceEscapeRoute: boolean,
  ): TuiInputListenerResult {
    const replacement = this.seatEditor().handleInput
    if (replacement === undefined) return undefined
    const event = editorInputEventOf(data)
    if (event === undefined) return undefined
    // A replacement editor owns this fresh key/text event. It cannot be the
    // second half of the Host's exit confirmation because app.exit.request
    // was resolved before this stage.
    this.clearExitConfirmation()
    // PR2/RFL008: a held submission attempt owns the composer document — a
    // replacement editor's input is consumed without reaching it, exactly
    // like the host editor's key freeze (the acceptance settlement clears
    // the LIVE seat, so unsent plugin text cannot ride along).
    if (this.composerHeld()) return { consume: true }
    if (replacement(event)) return { consume: true }
    if (forceEscapeRoute) return undefined
    // Declined regular editor input: retry against plugin bindings only
    // after the replacement editor has explicitly handed it back.
    const retry = this.inputRouter.route(data, { ...context, editorReplacement: false }, (key) => this.pluginActionForFor(key))
    if (retry.kind === 'plugin-action') {
      try {
        this.events.onExtensionAction?.(retry.action)
        this.recoverKeybinding(retry.key)
      } catch (error) {
        this.reportKeybindingError(retry.key, error)
      }
      return { consume: true }
    }
    if (this.isSubmitKey(data)) {
      this.submitDraft('enter')
      return { consume: true }
    }
    // ExtensionEditor's false result follows the public contract: let the
    // vendored host editor process the event at the replacement's current
    // text/cursor, then copy the result back into the visible seat. The
    // replacement remains the owner of the draft; the host is only the
    // editing-semantics fallback for this one declined event.
    this.editorSeatHolder.handleHostFallbackInput(data)
    return { consume: true }
  }

  /** Resolve a normalized key through the runner's resolver (M6). */
  private pluginActionForFor(key: import('./extension/public-types.ts').NormalizedKey): import('./extension/public-types.ts').TuiAction | undefined {
    try {
      return this.pluginActionFor?.(key)
    } catch (error) {
      this.reportKeybindingError(key, error)
      return undefined
    }
  }

  private keybindingIdFor(key: import('./extension/public-types.ts').NormalizedKey): string | undefined {
    try {
      return this.pluginActionIdFor?.(key)
    } catch {
      return undefined
    }
  }

  private reportKeybindingError(key: import('./extension/public-types.ts').NormalizedKey, error: unknown): void {
    try {
      const id = this.keybindingIdFor(key)
      if (id === undefined) return
      this.events.onExtensionError?.({ slot: 'keybinding', id, error })
    } catch {
      // Diagnostics are observational and must never escape the input path.
    }
  }

  private recoverKeybinding(key: import('./extension/public-types.ts').NormalizedKey): void {
    try {
      const id = this.keybindingIdFor(key)
      if (id === undefined) return
      this.events.onExtensionRecovered?.({ slot: 'keybinding', id })
    } catch {
      // Diagnostics are observational and must never escape the input path.
    }
  }

  /** Shared key routing: questions, then approval, then folding/mode/cancel/exit. */
  private handleInput(data: string): TuiInputListenerResult {
    // PR3: a pending footer press belongs to the frame the user pressed on.
    // ANY input that is not that gesture's own primary-button mouse report
    // retires it HERE — before the unstable raw stage: a capture that
    // consumes or rewrites a key or wheel is still intervening input, and a
    // later release must never act past it (the emergency fail-safe's
    // consumed keys are covered by the same placement).
    const mouseChunk = mouseChunkKind(data)
    if (mouseChunk === undefined || retiresPointerGesture(mouseChunk)) {
      this.clearPointerGestureIf('footer', 'worktree-dock')
      this.worktreeDock.clearPointerGesture()
    } else if (mouseChunk.release) {
      // A release at a DIFFERENT cell never synthesizes a click (the fork's
      // same-cell rule): the footer gesture is dead AND its press armed the
      // fork's multi-click counter. Consume that history here so the next
      // valid same-cell click is a single click again — otherwise an aborted
      // footer gesture would silently poison the following navigation.
      const pressed = this.pointerGestureOf('footer')
      if (pressed !== undefined && (mouseChunk.x !== pressed.pressX || mouseChunk.y !== pressed.pressY)) {
        pressed.screen.resetTextSelection()
        this.clearPointerGestureIf('footer')
      }
    }
    // Terminal focus reports (CSI ? 1004 — ESC[I/ESC[O) are HOST-RESERVED:
    // they bypass the unstable raw stage entirely (a raw capture can
    // never consume, rewrite or starve them) and flow straight to the
    // host decoder — the focus tracker observes them, and the
    // screen-aware consumption (handleInputCore) keeps them out of the
    // editor. They are NOT user activity: the tracker stays as reported.
    if (isFocusReport(data)) {
      return this.handleInputCore(data)
    }
    // Any REAL (non-focus/non-protocol) input proves the user is operating
    // the terminal: restore the focus tracker to 'focused' BEFORE the raw
    // stage and plugin routing — even a chunk a capture later consumes
    // still proves user activity (a missed FOCUS_IN must not leave the
    // tracker believing the terminal is unfocused). Kitty repeat/release
    // sequences are protocol artifacts, not user activity.
    const protocolArtifact = isKeyRelease(data) || isKeyRepeat(data)
    if (!protocolArtifact) this.events.onUserInput?.()
    // Phase 3: the UNSTABLE raw interception stage — BEFORE Host
    // semantic routing (plan §4), after the terminal pipeline has
    // reassembled and normalized the input (see UnstableRawInputEvent).
    // A raw capture can see, consume or rewrite any sequence that would
    // otherwise reach the Host router (Enter, Esc, Ctrl+C, paste, CSI-u).
    // The Host emergency fail-safe is detected FIRST
    // (host-owned, not rewritable by the Unstable API): triple-Esc within
    // the window releases every raw capture and closes every unstable
    // mount, restoring Host input. The fail-safe is armed only while
    // captures are live, so ordinary Esc behavior is unchanged otherwise.
    if (this.unstableInputRoute !== undefined) {
      if (this.unstableInputsLive?.() !== true) {
        // No captures are live: the fail-safe is disarmed — drop any
        // stale Esc stamps (hygiene; the revision stamp already
        // invalidates them on the next registration).
        this.unstableEscPresses = []
      } else if (this.unstableFailSafe(data)) {
        try {
          this.unstableFailSafeRelease?.()
        } catch {
          // The release is Host recovery; a throwing release must never
          // escape the input path.
        }
        this.notify('unstable captures released (emergency fail-safe)', 'info')
        if (isKeyRelease(data) || isKeyRepeat(data)) return { consume: true }
        // A consumed real key is an intervening action: the Host Editor `←←`
        // latch must never survive it.
        this.clearLeftWorkspaceArm()
        this.clearExitConfirmation()
        this.observeQuickProbeInterveningInput(data)
        return { consume: true }
      }
      const outcome = this.unstableInputRoute(data, this.extensionHost?.surfaceId ?? 'tui')
      if (outcome.action === 'consume') {
        if (isKeyRelease(data) || isKeyRepeat(data)) return { consume: true }
        this.clearLeftWorkspaceArm()
        this.clearExitConfirmation()
        this.observeQuickProbeInterveningInput(data)
        return { consume: true }
      }
      if (outcome.action === 'rewrite') {
        // A rewrite is NOT a real physical key: the Host Editor `←←` gesture
        // must never count a synthesized Left, and an already armed latch must
        // never survive the rewrite.
        this.clearLeftWorkspaceArm()
        // A rewrite INTO a focus-control sequence is refused: focus
        // reports are HOST-reserved, and the tracker must never be
        // spoofed into a false focus transition (a synthesized ESC[O
        // could fire a completion notification while the user watches).
        // The chunk is consumed — the editor never sees it either.
        if (isFocusReport(outcome.data)) {
          this.observeQuickProbeInterveningInput(data)
          return { consume: true }
        }
        // The rewritten chunk flows through the host's OWN processing AND
        // propagates to the focused component (the fork's listener-result
        // `data` field). Each terminal chunk passes the interception chain
        // at most once: the rewrite goes straight to the host decoder and
        // never re-enters the raw stage (handleInputCore has no raw
        // stage). A protocol artifact deliberately rewritten into real input
        // becomes user activity at this boundary.
        if (protocolArtifact
          && !isFocusReport(outcome.data)
          && !isKeyRelease(outcome.data)
          && !isKeyRepeat(outcome.data)) {
          this.events.onUserInput?.()
        }
        const result = this.handleInputCore(outcome.data, { allowEditorWorkspaceShortcut: false })
        if (result === undefined) return { data: outcome.data }
        return result
      }
    }
    return this.handleInputCore(data)
  }

  /** The host's own input precedence ladder (the raw stage has already
   * run — see {@link handleInput}). `allowEditorWorkspaceShortcut` is false
   * ONLY for the Unstable raw stage's rewrite path: a synthesized chunk is
   * never a real physical Left press for the Host Editor `←←` gesture. */
  private handleInputCore(
    data: string,
    options?: { readonly allowEditorWorkspaceShortcut?: boolean },
  ): TuiInputListenerResult {
    const allowEditorWorkspaceShortcut = options?.allowEditorWorkspaceShortcut !== false
    // M5-U-E: whether the plain-Left gesture stage was really consulted for
    // THIS event. Every early owner return skips it, and a real Left consumed
    // by a higher-priority owner (a modal, an overlay, an Advanced capture, a
    // replacement editor, ...) is an INTERVENING input exactly like any other
    // key — it must invalidate the armed first press, never be stitched over.
    const gestureExamined = { examined: false }
    try {
      return this.runInputLadder(data, allowEditorWorkspaceShortcut, gestureExamined)
    } finally {
      if (!gestureExamined.examined && this.isPlainLeftPress(data)) this.clearLeftWorkspaceArm()
    }
  }

  /** One pass through the host precedence ladder. Split from
   * {@link handleInputCore} only so the unexamined-real-Left invalidation above
   * has ONE exit hook instead of one per branch. */
  private runInputLadder(
    data: string,
    allowEditorWorkspaceShortcut: boolean,
    gestureExamined: { examined: boolean },
  ): TuiInputListenerResult {
    // M5-U-E: BEFORE any owner below can consume this event, a REAL key that
    // is not the gesture's own plain Left invalidates the first-Press latch
    // (a Question/Approval/History/overlay-consumed key still means the user
    // did something else in between). Kitty repeat/release are artifacts of
    // the SAME press and deliberately leave the latch alone.
    this.observeWorkspaceGestureInterveningInput(data)
    this.observeQuickProbeInterveningInput(data)
    // A visible ordinary Question owns the wheel over its whole modal frame:
    // its painted body scrolls, every other cell is inert (never the
    // transcript behind it). This runs BEFORE the Approval route so a Question
    // in front wins the same way it wins the seat.
    const questionWheel = this.handleQuestionWheel(data)
    if (questionWheel !== undefined) return questionWheel
    // The approval action sheet is a blocking FULLSCREEN pointer owner: a
    // wheel over its painted body scrolls the reading viewport and every other
    // wheel is inert behind the modal (the transcript's background wheel stays
    // under the existing modal-inspection policy). Regular never reaches this
    // branch: the pointer surface only exists on the alt screen.
    const approvalWheel = this.handleApprovalWheel(data)
    if (approvalWheel !== undefined) return approvalWheel
    // MOUSE chunks bypass the host KEY ladder (X043): with the viewport
    // listener now registered AFTER this router, the ladder sees mouse
    // sequences first — and a question/approval handler consumes EVERY
    // key, which would starve the alt screen's selection/click handling
    // (fullscreen question clicks route through onCellClick, not keys).
    // Fall through so the viewport listener owns the mouse, exactly as it
    // did when it was registered first. (Unstable raw captures already ran
    // BEFORE this point and still see every chunk.)
    if (MOUSE_SEQUENCE.test(data) || (data.length === 6 && data.startsWith('\x1b[M'))) {
      // A mouse report is fresh input and always disarms the exit
      // confirmation (that authority is unchanged). When this press targets
      // a live Footer hit, the disarm recomposes the Footer synchronously —
      // rebase the pointer frame only if the SAME fully visible placement
      // still occupies the SAME cell, so the click resolves against what the
      // user actually pressed without weakening any stale-frame fence.
      const mouse = mouseChunkKind(data)
      const wasExitArmed = this.exitConfirmTrigger !== undefined || this.exitConfirmAt !== undefined
      const footerFramesWereCurrent = this.footerPaintedProjection !== undefined
        && this.footerPendingProjection !== undefined
        && this.footerPendingProjection.revision === this.footerPaintedProjection.revision
      this.clearExitConfirmation()
      if (wasExitArmed && footerFramesWereCurrent && mouse !== undefined && !mouse.release && mouse.button === 0) {
        this.rebasePointerFrameAfterExitClear(mouse)
      }
      // A newly admitted Footer navigation press is not a continuation of
      // text selection. Retire the fork's previous click history BEFORE its
      // viewport listener classifies the press (including a prior blocked
      // background click behind a modal). The actual press/release callbacks
      // still own the gesture and re-prove admission.
      if (mouse !== undefined && !mouse.release && mouse.button === 0) {
        this.resolveFooterPress(mouse.x, mouse.y)?.screen.resetTextSelection()
      }
      return undefined
    }
    // FOCUS reports (CSI ? 1004 — ESC[I/ESC[O) are handled HOST-SIDE,
    // before the key ladder: they can never reach the keybinding
    // manager, autocomplete or a host action. Screen-aware consumption
    // (no vendor divergence — the host owns the focus-report
    // lifecycle):
    //   Regular — no viewport listener exists: consume here, so the
    //     report never reaches the editor.
    //   Fullscreen — pass through: the alt screen's viewport listener
    //     owns FOCUS_OUT's selection cleanup, and per this fork's
    //     existing X036 divergence it deliberately does NOT consume,
    //     so the report keeps flowing to the focused component
    //     afterwards (the editor ignores ESC-prefixed sequences — that
    //     is the pre-existing X036 behavior, not a host guarantee). The
    //     temporary Job workspace screen is such a viewport owner too:
    //     the predicate is the ACTIVE screen's mode, never the user's
    //     transcript display mode.
    if (data === '\x1b[O' || data === '\x1b[I') {
      this.events.onTerminalFocus?.(data === '\x1b[I')
      if (this.activeScreen.mode === 'fullscreen') return undefined
      return { consume: true }
    }
    // Kitty-protocol terminals report press, repeat, and release events as
    // separate sequences; the app must act on the PRESS only. A release of
    // Ctrl+O would otherwise double-toggle the fold (press expands, release
    // collapses — a single press would appear to do nothing), and a release
    // of Esc would trip the double-Esc cancel. App listeners are independent
    // of the focused-component filter, so consume these artifacts here too;
    // the focused component must never see them.
    // Consume protocol artifacts here so the focused component cannot
    // reinterpret a release/repeat as editor input or trigger onChange. They
    // are neither user actions nor confirmation presses.
    if (isKeyRelease(data) || isKeyRepeat(data)) return { consume: true }
    const physicalEscape = matchesKey(data, 'escape')
    // The double-action window is a CONSECUTIVE-press chord of the
    // EFFECTIVE interrupt trigger: any OTHER key between the two presses
    // disarms it (review E12 — `Esc → Left → Esc` must not rewind). Physical
    // Escape is a lifecycle seam only while it remains effective for
    // app.agent.interrupt; after a remap it is an intervening key and must
    // disarm the remapped interrupt's double-action window.
    // Releases/repeats already returned above, so only genuine presses
    // reach this line.
    if (physicalEscape
      ? !this.keybindings.physicalEscapeEnabled()
      : !this.keybindings.matches(data, 'app.agent.interrupt')) {
      this.lastEscapeAt = undefined
    }
    if (this.activeSaveLocation !== undefined) {
      this.clearExitConfirmation()
      return this.handleSaveLocationKey(data)
    }
    const modalInspection = this.handleModalInspectionAction(data)
    if (modalInspection !== undefined) return modalInspection
    if (this.activeQuestions !== undefined) {
      const frame = this.activeQuestions.frame
      if (frame === undefined || this.ownsPhysicalKeyboard(frame)) {
        this.clearExitConfirmation()
        return this.handleQuestionKey(data)
      }
    }
    if (this.approvals.isActive()) {
      const frame = this.approvals.activeFrame()
      if (frame === undefined || this.ownsPhysicalKeyboard(frame)) {
        this.clearExitConfirmation()
        return this.approvals.handleKey(data)
      }
    }
    // Phase 3B / B3-A: while the History optional tenant owns the seat, physical
    // Escape and Ctrl+C are its OWN cancel — the plan's single narrow exception,
    // consumed BEFORE the Host physical-Escape/interrupt seam and the global
    // exit admission, so closing History never interrupts the agent or quits the
    // TUI. Every other Host-reserved input keeps its owner: the blocking owners
    // above already had their chance, a REMAPPED exit key still runs the Host
    // admission, and terminal protocol chunks are stopped later by the protocol
    // sink fence.
    const historySeat = this.historyPanel
    if (historySeat !== undefined && historySeat.cancelsOnKey(data)
      && this.revalidateOptionalSeat() && this.optionalSeatOwnsKeyboard()) {
      this.clearExitConfirmation()
      historySeat.handleInput(data)
      this.requestRender()
      return { consume: true }
    }
    // Phase 3B / B1-A: a leased Job workspace screen owns ordinary input. The
    // workspace is READ-ONLY — the key goes to its presenter (Esc closes it,
    // `tasks.stop` fires the opener's Stop only while its live capability holds)
    // and is consumed, so nothing leaks into the background transcript, the
    // original editor, the Task Browser or a host action. Blocking owners keep
    // their precedence: the Question/Approval/Save branches above (and the
    // host-reserved focus/mouse/protocol paths before them) already had their
    // chance, and the three blocking entries leave the workspace BEFORE it could
    // swallow a key they need.
    if (this.workspaceLeaseHost.currentJobWorkspace() !== undefined) {
      // The EFFECTIVE exit request is Host-reserved and keeps its own admission
      // even here: physical Escape stays the workspace's close (the reserved-Esc
      // rule outranks a remap), while any other effective exit key runs the ONE
      // host exit admission — including its same-key confirmation — instead of
      // being swallowed. It is dispatched HERE because the ladder below is
      // deliberately skipped for the workspace, and a focused Task Browser would
      // otherwise consume the key first. No other host action is admitted.
      if (!matchesKey(data, 'escape') && this.keybindings.matches(data, 'app.exit.request')) {
        const resolution = this.keybindings.resolve(data, this.keybindingContext())
        if (resolution !== undefined && resolution.action === 'app.exit.request') {
          return this.dispatchResolvedAction(
            'app.exit.request', data, resolution.key, undefined, resolution.source,
          ) ? { consume: true } : undefined
        }
      }
      // The effective exit may also be LEADER-bound (the user bound
      // `app.exit.request` to a `<leader>x` sequence), and so may the EFFECTIVE
      // Find binding (B1-B). The prefix arms the ONE pending sequence so it can
      // complete; only an exit-bound or Find-bound completing key is fed through
      // to the machine (the exit runs the same host exit admission, Find runs the
      // Job-local Find), every OTHER leader action is cancelled WITHOUT being
      // dispatched, and physical Escape keeps the ladder's documented meaning:
      // with a sequence pending it cancels that sequence (consumed) and only a
      // non-pending Escape closes the workspace. The confirmation discipline
      // matches the ladder: a DIFFERENT action's sequence disarms a pending exit
      // confirmation, while the SAME leader sequence leaves it armed for its
      // confirming completion.
      const leader = this.keybindings.leaderMachine()
      if (leader !== undefined) {
        const physicalEscape = matchesKey(data, 'escape')
        const armPrefix = !physicalEscape && leader.leaderKey !== undefined && matchesKey(data, leader.leaderKey)
        const exitCompletion = leader.pending && !physicalEscape && leader.leaderBindings.some(
          binding => binding.action === 'app.exit.request' && matchesKey(data, binding.key),
        )
        const reservedFindCompletion = leader.pending && !physicalEscape && leader.leaderBindings.some(
          binding => (binding.action === 'app.transcript.search' || binding.action === 'app.transcript.search.view')
            && JOB_LOCAL_FIND_RESERVED_KEYS.has(binding.key)
            && matchesKey(data, binding.key),
        )
        if (reservedFindCompletion) {
          // A Search leader may not take a Job-local physical key away from
          // Home/End viewport control or Tab page switching. Cancel the prefix,
          // then let the Job panel apply the key's fixed local meaning.
          leader.cancel()
          this.clearExitConfirmation()
          this.workspaceLeaseHost.currentJobWorkspace()!.panel.handleInput(data)
          return { consume: true }
        }
        const findCompletion = leader.pending && !physicalEscape && leader.leaderBindings.some(
          binding => (binding.action === 'app.transcript.search' || binding.action === 'app.transcript.search.view')
            && !JOB_LOCAL_FIND_RESERVED_KEYS.has(binding.key)
            && matchesKey(data, binding.key),
        )
        if (exitCompletion) {
          const outcome = leader.feed(data)
          return outcome.kind === 'activated' && !outcome.consumed ? undefined : { consume: true }
        }
        if (findCompletion) {
          // The completion is fed so the machine activates the SAME effective
          // action; `onLeaderActivate` turns it into the Job-local Find.
          leader.feed(data)
          return { consume: true }
        }
        if (leader.pending || armPrefix) {
          let reArmedPrefix = false
          if (leader.pending && !physicalEscape
            && leader.leaderBindings.some(binding => matchesKey(data, binding.key))) {
            // A NON-exit, non-Find leader completion: the workspace blocks it —
            // the sequence is cancelled without dispatching anything.
            leader.cancel()
          } else {
            // The prefix arms; Escape cancels (consumed); typing cancels and passes.
            const outcome = leader.feed(data)
            reArmedPrefix = outcome.kind === 'consumed' && leader.pending
          }
          // Mirror the ladder's confirmation discipline EXACTLY: ONLY a real
          // PREFIX press that left the machine pending on the same leader keeps an
          // armed exit confirmation. Every other outcome — a cancelled sequence, a
          // BLOCKED non-exit completion, typing — is an intervening action and
          // disarms it, so a later exit completion can never confirm a stale arm.
          const sameLeader = reArmedPrefix && this.exitConfirmTrigger?.leaderKey === leader.leaderKey
          if (!sameLeader) this.clearExitConfirmation()
          return { consume: true }
        }
      }
      this.clearExitConfirmation()
      this.workspaceLeaseHost.currentJobWorkspace()!.panel.handleInput(data)
      return { consume: true }
    }
    // Phase 3B / B2-A: a leased Settings workspace screen owns ordinary input.
    // The panel is READ-ONLY and Esc is its ONE lifecycle key; every other key
    // either navigates/scrolls/refreshes/copies or is inert. Consuming here (the
    // blocking owners above already had their chance, and the three blocking
    // entries abandon this workspace before it could swallow a key they need)
    // keeps input out of the hidden editor, transcript and host actions.
    const workspaceLease = this.workspaceLeaseHost.currentWorkspaceLease()
    if (workspaceLease !== undefined) {
      this.clearExitConfirmation()
      workspaceLease.panel.handleInput?.(data)
      return { consume: true }
    }
    // The subagent viewer input policy is MODE-AWARE:
    // - one-shot: read-only — every key except Esc (exit) and Ctrl+O (the
    //   viewed transcript still folds) is inert — no typing into the
    //   placeholder bar, no Enter submit, no Ctrl+S steer, no ↓ browser;
    // - continuable: the editor is LIVE (typing falls through to it), but
    //   Enter submits to the SUBAGENT (never the parent) and every
    //   parent-owned lifecycle key is consumed here, BEFORE the host
    //   ladder, so the viewer can never steer/queue/recall-all the parent
    //   session or exit the TUI from inside the child view.
    if (this.viewerMode !== undefined && !this.transcriptSearch.isOpeningSearch() && !this.overlayBroker.hasFocusedOverlay()) {
      // A viewer owns this input stage; no parent keyboard exit request can
      // be confirmed from inside it. Treat the viewer event as fresh input
      // and discard any stale parent confirmation.
      this.clearExitConfirmation()
      const viewer = this.viewerMode
      if (this.events.lockedViewer === true && this.keybindings.matches(data, 'app.exit.request')) {
        this.lastEscapeAt = undefined
        this.events.onExit()
        return { consume: true }
      }
      if (this.keybindings.matches(data, 'app.transcript.jumpLatest')) {
        const consumed = this.dispatchResolvedAction('app.transcript.jumpLatest', data)
        if (consumed) return { consume: true }
      }
      if (!isViewerAccessInteractive(resolveViewerAccess(viewer.mode, viewer.access))) {
        // The read-only viewer's EXIT is a FIXED lifecycle key — Esc is
        // the viewer's own close contract (like question.cancel /
        // search.close / tasks.cancel), INDEPENDENT of the user-
        // configurable app.agent.interrupt. A remap of interrupt to
        // Ctrl+X must not break the viewer exit: Esc here runs the
        // runner's single-Esc handler DIRECTLY (the viewer's close path)
        // and is consumed. The FOLD pass-through resolves the EFFECTIVE
        // fold key (a remap of app.transcript.toggleExpand must still
        // let the viewed transcript fold). Every other key is consumed —
        // a remapped interrupt (Ctrl+X) is inert inside the read-only
        // viewer, never the parent's (PR review finding).
        if (matchesKey(data, 'escape')) {
          // A CONSUMED viewer-close Esc is a fresh action: it disarms any
          // pending double-Esc window (a prior main-session Esc may have
          // armed it — the next main-session Esc after closing the viewer
          // must not read as a second consecutive Esc; PR review
          // finding). Same discipline as handleEscapeKey.
          this.lastEscapeAt = undefined
          this.events.onSingleEscape?.()
          return { consume: true }
        }
        const action = this.keybindings.actionFor(data, this.keybindingContext())
        if (action === undefined || !READONLY_VIEWER_ALLOWED_ACTIONS.has(action as AppKeybindingId)) {
          return { consume: true }
        }
      } else {
        // The CONTINUABLE viewer keeps the child editor live, but Esc is
        // STILL the viewer's fixed exit lifecycle key — it closes the
        // viewer (single-Esc close path), independent of the user-
        // configurable app.agent.interrupt (whose remap could otherwise
        // swallow the exit — PR review finding).
        if (matchesKey(data, 'escape')) {
          // Same disarm discipline as above: a consumed viewer-close Esc
          // must not leave a stale double-Esc window for the main session.
          this.lastEscapeAt = undefined
          this.events.onSingleEscape?.()
          return { consume: true }
        }
        if (this.isSubmitKey(data)) {
          this.submitSubagentDraft('enter')
          return { consume: true }
        } else if (this.keybindings.matches(data, 'app.input.steer')) {
          // The accelerated steer gesture is parent-owned in the main
          // surface, but targets the child draft while this viewer is open.
          this.submitSubagentDraft('accelerated')
          return { consume: true }
        } else if (this.viewerParentLockedKey(data)) {
          return { consume: true }
        }
      }
      // The effective fold key falls through to the host ladder (the
      // fold toggle); Esc was consumed above as the viewer exit.
    }
    // Transcript search owns these keys while its overlay is up; everything
    // else falls through to the focused search input. The close/next/
    // previous keys are NON-CONFIGURABLE overlay contracts (scope
    // 'search', plan §3.3) and route through the keymap's DEFAULT keys;
    // the search TOGGLE (app.transcript.search) is user-configurable, so
    // a remap of the toggle must work while the overlay is open too —
    // matching the EFFECTIVE keys (review finding).
    if (this.transcriptSearch.isOpeningSearch() && !this.transcriptSearch.isSearching()) {
      if (this.keybindings.matchesDefault(data, 'app.transcript.search.close')) this.closeTranscriptSearch()
      this.clearExitConfirmation()
      return { consume: true }
    }
    if (this.transcriptSearch.isSearching()) {
      // The search overlay owns this input; it is a fresh interaction, never
      // the second half of a parent keyboard exit confirmation.
      this.clearExitConfirmation()
      if (this.keybindings.matchesDefault(data, 'app.transcript.search.close')) {
        this.closeTranscriptSearch()
        return { consume: true }
      }
      if (this.keybindings.matchesDefault(data, 'app.transcript.search.next')) {
        this.events.onSearchNext?.()
        return { consume: true }
      }
      if (this.keybindings.matchesDefault(data, 'app.transcript.search.previous')) {
        this.events.onSearchPrev?.()
        return { consume: true }
      }
      if (this.keybindings.matchesDefault(data, 'app.transcript.search.scope')) {
        const current = this.transcriptSearch.searchScope()
        if (current !== undefined) {
          this.transcriptSearch.switchOpenTranscriptSearchScope(current === 'view' ? 'full' : 'view')
        }
        return { consume: true }
      }
      const action = this.transcriptSearch.transcriptSearchActionForInput(data)
      if (action !== undefined) {
        const scope = action === 'app.transcript.search.view' ? 'view' : 'full'
        if (this.transcriptSearch.searchScope() === scope) this.closeTranscriptSearch()
        else this.transcriptSearch.switchOpenTranscriptSearchScope(scope)
        return { consume: true }
      }
      if (this.keybindings.matches(data, 'app.transcript.jumpLatest')) {
        const consumed = this.dispatchResolvedAction('app.transcript.jumpLatest', data)
        if (consumed) return { consume: true }
      }
      return undefined
    }
    // A categorized picker (e.g. /sessions) owns Tab while it is open:
    // cycle to the next category. Checked BEFORE the overlay guard — Tab
    // must not fall through to the focused picker component.
    if (matchesKey(data, 'tab') && this.pickersHost.hasCategorizedPicker()) {
      this.clearExitConfirmation()
      this.pickersHost.cycleCategorizedPicker()
      return { consume: true }
    }
    // A managed non-search overlay owns the focused component. App-level
    // lifecycle handlers must not consume its keys before pi-tui dispatches
    // them to that component. Only a capturing overlay that HOLDS keyboard
    // focus is an owner: a nonCapturing notice never takes focus, and a
    // blurred interactive overlay has released it, so the Host shortcut
    // ladder (and the editor) must keep working in both cases. Discard any
    // stale exit confirmation before letting the focused component process
    // this fresh interaction.
    if (this.overlayBroker.hasFocusedOverlay()) {
      this.clearExitConfirmation()
      return undefined
    }
    // Phase 3A / PR-B: the optional seat tenant owns the ORDINARY keys while
    // it is the ACTIVE, still-current and PHYSICALLY focused seat occupant.
    // Every modal / viewer / search / capturing-overlay owner above already had
    // its chance, and the Host editor actions (submit / steer / queue / tasks /
    // fold) must never fire behind the tenant — so the key is delivered to the
    // tenant and consumed. Host-RESERVED input keeps its OWN owner: physical
    // Esc (the interrupt/exit lifecycle seam), the effective exit key and the
    // host-classified terminal protocol (the protocol sink fence runs last)
    // stay on the Host path. The subject is re-validated at THIS entry: a stale
    // ACTIVE record is retired (once) and the seat re-projects + focuses the
    // live winner, so the Host ladder and the fork fall-through can never hand
    // the key to a stale component.
    const optionalSeat = this.optionalSeat
    if (optionalSeat !== undefined && this.revalidateOptionalSeat()
      && this.optionalSeatOwnsKeyboard()
      && !physicalEscape
      && !this.keybindings.matches(data, 'app.exit.request')) {
      this.clearExitConfirmation()
      optionalSeat.component.handleInput?.(data)
      this.requestRender()
      return { consume: true }
    }
    // P1-10: a PLUGIN editor occupying the seat receives editor-routed input
    // before plugin keybindings. Enter remains host-owned: forward it through
    // the hidden host editor so active autocomplete gets its normal confirm /
    // submit semantics before the resulting draft is synchronized back. The
    // plugin editor never receives host-owned Enter; Shift+Enter stays with
    // the plugin (its own multiline editing). (Enter itself is NOT a host
    // keybinding — app.input.submit is hostResolved: false, the fork editor
    // owns it — so this seam stays physical: it is the focused-editor
    // contract, not a host shortcut.)
    if (this.seatEditor().handleInput !== undefined
      && !matchesKey(data, 'escape')
      && this.isSubmitKey(data)) {
      this.clearExitConfirmation()
      this.editorSeatHolder.handleHostFallbackInput(data)
      return { consume: true }
    }
    // Phase 3B/B4-B: the focused Quick component is the input owner. The
    // app-level listener runs before it, so ordinary keys must pass through
    // without resolving Host actions (submit/steer/exit) or plugin bindings
    // against the hidden Editor draft. Quick consumes its own actions and
    // treats every unlisted key as a no-op.
    if (this.taskQuick.focused) {
      if (physicalEscape) {
        return this.handleEscapeKey(data, this.keybindings.physicalEscapeEnabled())
      }
      this.clearExitConfirmation()
      return undefined
    }
    // M6: the leader sequence machine (armed only when a leader key is
    // configured). Fed AFTER the capturing flows and overlays, BEFORE the
    // host action ladder — a completing key is consumed by the sequence,
    // and a paste burst / non-matching key cancels the pending state and
    // passes through (typing is never swallowed). The machine's onActivate
    // callback ALREADY dispatched the action (the manager wires it to
    // dispatchResolvedAction) — this branch only consumes the key.
    const leader = this.keybindings.leaderMachine()
    // Physical Escape is reserved even against a malformed/injected leader
    // configuration: an idle leader must not arm on Escape. A pending leader
    // still receives Escape so its documented cancel-consume behavior wins.
    if (leader !== undefined && !(physicalEscape && !leader.pending)) {
      const outcome = leader.feed(data)
      if (outcome.kind === 'consumed' || outcome.kind === 'cancelled-consume') {
        // A second leader prefix begins the next full sequence. Preserve an
        // armed leader trigger across that prefix so `<leader>X` can confirm;
        // a direct trigger is still disarmed by the intervening prefix.
        const sameLeader = outcome.kind === 'consumed'
          && leader.pending
          && this.exitConfirmTrigger?.leaderKey === leader.leaderKey
        if (!sameLeader) this.clearExitConfirmation()
        return { consume: true }
      }
      if (outcome.kind === 'activated') {
        // Consume ONLY when the dispatch actually consumed the key; a
        // declined action falls through to the editor/plugin stages
        // (review finding).
        if (outcome.consumed) return { consume: true }
        this.clearExitConfirmation()
      }
      // cancelled-pass: the pending state was cancelled; this is still a
      // fresh interaction. The key is processed normally below.
      if (outcome.kind === 'cancelled-pass') this.clearExitConfirmation()
    }

    // Physical Escape is a reserved lifecycle path, not a normal user action:
    // route it after leader cancellation but before user keymap resolution.
    // This keeps idle/busy/replacement-editor Escape behavior intact even if
    // malformed or future state injects an ordinary action at the same key.
    // If an editor seam declines it, returning undefined deliberately hands
    // Escape to the focused component; it must never fall through to a user
    // action that could steal lifecycle handling.
    if (physicalEscape) {
      return this.handleEscapeKey(data, this.keybindings.physicalEscapeEnabled())
    }

    // M1/M2: the host semantic action ladder. The keymap resolves the raw
    // event against the live context; the dispatcher routes the action to
    // the host methods. A resolution that DECLINES (e.g. pasteMedia
    // without a clipboard handler) falls through to the editor/plugin
    // stages below.
    //
    // ORDERING (by design, review round 1): this resolution runs BEFORE
    // the advanced captures below. The pre-migration phase contract
    // (AGENTS.md decision 13) placed the host ladder — the reserved
    // lifecycle keys, which the host semantic actions ARE — before the
    // advanced stage, and an advanced plugin may preempt ordinary
    // editor/panel input but never a Host question/approval/overlay or a
    // session-safety path (steer/queue/exit/interrupt). The migration
    // preserves that ordering exactly; do not move the keymap after the
    // advanced captures without re-reviewing the tradeoff.
    const resolution = this.keybindings.resolve(data, this.keybindingContext())
    let hostDeclined = false
    if (resolution !== undefined) {
      // OWNER-AWARE DISPATCH (review findings): the resolution's owner
      // says WHO executes the winner —
      // - 'host' → the Host dispatcher (the only owner that may run the
      //   Host-private app.* actions);
      // - 'editor' → the FORK EDITOR executes (hostResolved: false — the
      //   editor's tui.editor.submit was synced by onEditorSubmitSync, so
      //   the key really submits there with backslash-newline semantics);
      // - 'plugin' → NEVER the AppActionDispatcher: a Stable plugin may
      //   only trigger the PUBLIC TuiAction set, and those execute
      //   through the router's plugin remainder (onExtensionAction).
      //   Sending a plugin-owner winner into the Host dispatcher would
      //   let a smuggled action string (e.g. `app.exit.request`) run a
      //   Host-private semantic action (round-12 finding — capability
      //   boundary).
      if (resolution.owner === 'host') {
        const consumed = this.dispatchResolvedAction(resolution.action as AppKeybindingId, data, resolution.key, undefined, resolution.source)
        if (consumed) return { consume: true }
        // The HOST dispatcher declined (e.g. pasteMedia without a
        // handler): the key must reach the editor/plugin remainder — never
        // be re-reserved by the same host action (convergence §6/§4.9).
        hostDeclined = true
      }
      // owner === 'editor' | 'plugin': fall through to the editor / the
      // router's Stable plugin remainder below.
    }
    // M6: the router first determines whether a capturing path owns the key.
    // A replacement editor gets the first chance for editor-routed input;
    // only an explicit decline is eligible for a plugin binding. The host
    // editor keeps the normal last-stage plugin binding behavior.
    const context = { ...this.inputRouterContext(), hostDeclined }
    const replacement = this.seatEditor().handleInput
    // A generic managed overlay owns the focused component. Do not probe the
    // seat editor or plugin bindings here; returning undefined lets pi-tui
    // dispatch the raw key to the overlay component (including reserved keys).
    if (context.hasOverlay) {
      this.clearExitConfirmation()
      return undefined
    }
    // Phase 2: the ADVANCED normalized captures (plan §5/§11). Consulted
    // AFTER the host's own capturing flows (questions, approvals, overlays)
    // and reserved lifecycle keys, BEFORE the editor and the Stable
    // keybindings — an advanced plugin can preempt ordinary editor/panel
    // input, but never a Host question/approval/overlay or a fatal-recovery
    // shortcut (session safety stays Host-owned). The registry normalizes
    // the input sequence itself (the shared Host decoder); a consuming
    // capture stops the event here.
    if (this.advancedInputRoute !== undefined && this.advancedInputRoute(data) === 'consumed') {
      this.clearExitConfirmation()
      return { consume: true }
    }
    const route = this.inputRouter.route(data, context, (key) => this.pluginActionForFor(key))
    if (route.kind === 'protocol') return undefined
    if (route.kind === 'consumed') {
      // A generic overlay is the focused owner. The app listener must not
      // consume its key before pi-tui dispatches to that component; this also
      // lets reserved overlay keys (Esc, Ctrl+Enter, etc.) reach the overlay.
      if (context.hasOverlay) {
        this.clearExitConfirmation()
        return undefined
      }
      // With the host editor in the seat, a reserved key that was not
      // handled by the app ladder must still reach the fork Editor (notably
      // Enter, whose onSubmit lives on the focused component). A replacement
      // editor has no host onSubmit, so its reserved fallback remains inert.
      this.clearExitConfirmation()
      return replacement === undefined ? undefined : { consume: true }
    }
    if (replacement !== undefined && (route.kind === 'editor' || route.kind === 'viewer-editor')) {
      return this.handleReplacementEditorInput(data, context, false)
    }
    if ((route.kind === 'editor' || route.kind === 'viewer-editor') && replacement === undefined) {
      this.clearExitConfirmation()
      // PR2: a live submission attempt FREEZES the main composer. The key is
      // consumed without reaching the fork editor — typing, paste/IME,
      // autocomplete, history recall and a repeated Enter cannot mutate or
      // re-submit the held document. The reserved lifecycle paths above
      // (physical Escape / the cancel-activity action / exit) keep their own
      // routing; an interactive child viewer owns its own seat contract.
      if (this.composerHeld() && this.seatEditor().id === 'host') {
        return { consume: true }
      }
      // P2-R5: only the HOST seat may forward to the hidden host editor. A
      // display-only replacement editor (no handleInput hook) owns the seat
      // too: the public contract (public-types.ts) says ordinary typing is
      // NOT silently routed into the hidden host editor while it is
      // visible. Consume the key so the focused replacement component (or
      // the app's own listeners) keep it, and the hidden host draft never
      // diverges from what the user sees.
      if (this.seatEditor().id !== 'host') return { consume: true }
      // M5-U-E: the LAST stage — only an unclaimed real `editor` route (never
      // the continuable viewer's `viewer-editor`) may arm or complete the Host
      // Editor `←←` gesture. The first press returns false and the fork Editor
      // receives the Left exactly as before; the second consumes it.
      if (route.kind === 'editor'
        && this.maybeOpenWorkspaceFromLeft(data, allowEditorWorkspaceShortcut, gestureExamined)) {
        return { consume: true }
      }
      // Leave normal host editing to pi-tui's focused-component dispatch.
      // Returning undefined is important: TuiBase then calls Editor.handleInput
      // and schedules its immediate active-screen repaint. Calling the editor
      // here and returning consume=true would update the draft but skip that
      // framework repaint, making typed characters appear to be swallowed.
      return undefined
    }
    if (route.kind === 'plugin-action') {
      this.clearExitConfirmation()
      try {
        this.events.onExtensionAction?.(route.action)
          this.recoverKeybinding(route.key)
      } catch (error) {
        this.reportKeybindingError(route.key, error)
      }
      return { consume: true }
    }
    return undefined
  }

  /** The keybinding manager (M3/M4): the runner applies user config, safe
   * mode and plugin rules through it; diagnostics read its snapshot. */
  keybindingsManager(): HostKeybindingManager {
    return this.keybindings
  }

  /**
   * Apply one user keybinding document read (TS5 §12): the TUI owns the
   * parse/apply semantics, so the application settings owner never imports the
   * terminal keybinding implementation. Parse diagnostics are reported through
   * the injected sink BEFORE the keymap is rebuilt (the original ordering); a
   * throwing rebuild propagates to the caller's fail-soft path.
   * @param raw - the raw `keybindings` settings value.
   * @param onDiagnostic - the application diagnostic sink.
   */
  applyUserKeybindings(raw: unknown, onDiagnostic: (message: string) => void): void {
    const parsed = parseUserKeybindings(raw)
    for (const message of parsed.diagnostics) onDiagnostic(message)
    this.keybindingsManager().setUserConfiguration(parsed)
  }

  /** Apply the env-driven safe-keybindings mode (TS5 §12). */
  setSafeKeybindingsMode(enabled: boolean): void {
    this.keybindingsManager().setSafeMode(enabled)
  }

  /** Apply the persisted Home/End navigation preset (TS5 §12): the pi-tui
   *  global viewport bindings stay TUI-owned. */
  setHomeEndMode(raw: string | undefined): void {
    applyHomeEndKeyMode(homeEndKeysModeOf(raw))
  }

  /**
   * Apply the extension registry's plugin-keybinding snapshot (TS5 §12): the
   * TUI key authority normalizes the public chord identity into the fork's
   * KeyId grammar, so `app/surface` never reaches the keybinding implementation.
   */
  setPluginKeybindingRules(bindings: TuiKeybindingRegistrySnapshot['bindings']): void {
    this.keybindingsManager().setPluginRules(bindings.map(binding => ({
      id: binding.id,
      action: binding.action,
      key: normalizedKeyToKeyId(binding.key),
    })))
  }

  /** Dispatch one resolved semantic action (plan §9). The Esc and exit
   * paths are the two context-heavy host paths and stay host methods,
   * keyed by the ACTION. Physical Escape always takes its lifecycle path;
   * a user remap of app.agent.interrupt adds a semantic interrupt trigger
   * whose remapped key bypasses physical-editor Escape seams. Returns whether
   * the key was consumed. */
  private dispatchResolvedAction(
    action: AppKeybindingId,
    data: string,
    key?: KeyId,
    trigger?: ExitConfirmationTrigger,
    source?: KeybindingSource,
  ): boolean {
    if (action === 'app.agent.interrupt') {
      // Interrupt is a separate lifecycle action and must disarm any pending
      // exit confirmation, including remapped interrupt keys.
      this.clearExitConfirmation()
      // Convergence §5: the PHYSICAL Escape key runs the full
      // handleEscapeKey (editor Escape seams + semantic core); a REMAPPED
      // interrupt key (e.g. Ctrl+X) goes STRAIGHT to the semantic core —
      // it must never inherit the physical-Escape editor behavior (a
      // replacement editor could otherwise consume the remapped interrupt
      // instead of interrupting the agent).
      if (matchesKey(data, 'escape')) {
        return this.handleEscapeKey(data) !== undefined
      }
      return this.handleInterruptAction(data) !== undefined
    }
    if (action === 'app.exit.request') {
      // The builtin Ctrl+D remains an editor-owned forward-delete while the
      // visible editor has content. Only an EMPTY editor may promote that
      // builtin physical key to a Host exit request; explicit user remaps and
      // leader completions stay Host-owned.
      if (key === 'ctrl+d' && trigger === undefined && source === 'builtin' && this.seatEditor().getText() !== '') {
        this.clearExitConfirmation()
        return false
      }
      // The resolver's effective KeyId is the confirmation identity. A
      // missing key can only come from an internal legacy caller; fail closed
      // instead of treating an unknown trigger as an immediate exit.
      if (key === undefined) return true
      const effectiveTrigger = trigger ?? {
        identity: `direct:${key}`,
        key,
        label: formatKeyId(key),
        clearsDraft: key === 'ctrl+c',
      }
      // Only the effective builtin physical Ctrl+C consults live activity.
      // Remapped exit keys and leader completions keep their own semantics.
      const activity = trigger === undefined && source === 'builtin' && effectiveTrigger.clearsDraft
        ? this.events.sessionActivity?.()
        : undefined
      this.handleExitRequest(effectiveTrigger, activity)
      return true
    }
    // Every other semantic host action is an intervening user action. Clear
    // the exit confirmation before dispatch so a stale first press can never
    // combine with a later exit key after the user did something else.
    this.clearExitConfirmation()
    if (action === 'app.input.submit' && data !== '') {
      // The fork editor OWNS the direct submit keys (backslash-newline
      // semantics live in its tui.editor.submit — X037; the
      // effective keys are synced there by onEditorSubmitSync). The host
      // ladder never consumes a DIRECT submit key: resolving it here would
      // bypass the editor's full submit logic (PR review finding — a
      // remapped Ctrl+X submitted via submitDraft and skipped the
      // backslash-newline handling). Fall through so the
      // editor processes the key natively. The LEADER-activated submit
      // (data === '') is the exception: the leader machine already
      // consumed the completing key, so the host dispatches it.
      return false
    }
    return this.actionDispatcher.dispatch(action, key)
  }

  /** The semantic interrupt core (app.agent.interrupt): the runner's
   * single-Esc modes, the busy single-Esc cancel, and the idle double
   * -Esc cancel/rewind. A REMAPPED interrupt key (e.g. Ctrl+X) takes
   * THIS path — it must not inherit the physical-Escape editor seams
   * (autocomplete pass-through, replacement-editor Esc, shell-mode
   * exit); those belong to the physical Escape key alone (convergence
   * §5/§4.8). Returns whether the key was consumed (undefined = fall
   * through). */

  /** Whether one raw input is the EFFECTIVE submit key (app.input.submit —
   * a user remap moves submission to the new key; Shift+Enter stays the
   * newline, never a submit). The fork editor owns the actual submit
   * semantics (backslash-newline); this check drives the
   * HOST-owned seams that must mirror it: the continuable viewer's child
   * submit and the replacement-editor Enter forward. */
  private isSubmitKey(data: string): boolean {
    if (matchesKey(data, 'shift+enter')) return false
    return this.keybindings.editorSubmitKeysFor().some(key => matchesKey(data, key))
  }

  private handleInterruptAction(data: string): TuiInputListenerResult | undefined {
    this.clearExitConfirmation()
    const busy = this.isDisplayedSubjectBusy()
    // A side conversation owns Esc while idle: single or repeated Esc is a
    // no-op (never the parent's double-Esc rewind/cancel).
    if (this.sideMode !== undefined && this.events.lockedViewer !== true && !busy) {
      this.lastEscapeAt = undefined
      return { consume: true }
    }
    // pi parity: a SINGLE Esc while the agent is busy stops the current
    // activity (turn, tool run, compaction) — partial content stays on
    // screen. Busy cancel is Host-owned session control and keeps priority
    // over every single-Escape viewer hook, including a remapped interrupt
    // key that enters this semantic core without the physical-Escape seams.
    if (busy) {
      this.lastEscapeAt = undefined
      this.events.onCancel?.()
      return { consume: true }
    }
    // The host may consume the first Esc (runner-owned modes like the
    // subagent viewer); otherwise it arms the double-Esc cancel. A
    // CONSUMED Esc is a fresh action: it disarms any pending window (a
    // prior declined Esc may have armed it — the consumed Esc must not
    // leave a stale cancel armed for an unrelated later press).
    if (this.events.onSingleEscape?.() === true) {
      this.lastEscapeAt = undefined
      return { consume: true }
    }
    const now = Date.now()
    if (this.lastEscapeAt !== undefined && now - this.lastEscapeAt < TuiApp.ESCAPE_CANCEL_WINDOW_MS) {
      this.lastEscapeAt = undefined
      // Conversation rewind (pi parity): an EMPTY editor opens the rewind
      // picker; a non-empty draft keeps the historical cancel semantics —
      // a half-written draft is never dragged into a rewind (plan Case C).
      // A host without rewind keeps the cancel for both cases.
      if (this.seatEditor().getText().trim() === '' && this.events.onRewind !== undefined) {
        this.events.onRewind()
      } else {
        this.events.onCancel?.()
      }
    } else {
      this.lastEscapeAt = now
    }
    return { consume: true }
  }

  /** The PHYSICAL Escape path (when Escape is the effective interrupt key):
   * the editor-owned Escape seams (overlay pass-through, autocomplete
   * pass-through, replacement-editor Esc, shell-mode exit) run FIRST,
   * then the semantic interrupt core. When app.agent.interrupt is remapped,
   * the same seams still get first refusal but the semantic core is skipped,
   * preserving the remapped trigger's consecutive-press contract. Returns
   * undefined when the key must fall through. */
  private handleEscapeKey(data: string, includeInterrupt = true): TuiInputListenerResult | undefined {
    // Escape is a separate lifecycle action; it can never complete a
    // keyboard exit confirmation.
    this.clearExitConfirmation()
    // Phase 3B/B4-B: the on-demand Task Quick owns Esc while it is ACTIVE —
    // leave immediately (restore the editor seat), never arm the double-Esc
    // cancel and never deliver the key to the background editor (plan §1.3:
    // "不进入双 Esc cancel"). Busy-cancel keeps its Host-owned priority above
    // this seam exactly as it does over every other physical-Escape seam.
    if (this.taskQuick.focused) {
      this.leaveTaskQuick()
      return { consume: true }
    }
    // While Escape is the effective interrupt trigger, BUSY cancel keeps its
    // Host-owned priority over EVERY physical Escape seam (shell-mode exit,
    // replacement-editor Esc). A remapped interrupt intentionally bypasses
    // this semantic core, just like its other physical-key distinctions.
    if (includeInterrupt && this.isDisplayedSubjectBusy()) {
      this.lastEscapeAt = undefined
      this.events.onCancel?.()
      return { consume: true }
    }
    // Overlays (pickers, settings) own Esc while they are up. A nonCapturing
    // notice is not a keyboard owner, so Esc still belongs to the editor.
    if (this.overlayBroker.hasFocusedOverlay()) return undefined
    // Autocomplete owns Esc while the dropdown is open: let the editor
    // close it (TuiEditor intercepts; kimi parity). Without this the
    // app-level consume swallows Esc and the dropdown cannot close.
    // Capability-detected: a REPLACEMENT editor with its own dropdown
    // gets the same pass-through (its focused component handles Esc).
    if ((this.seatEditor() as { isShowingAutocomplete?: () => boolean }).isShowingAutocomplete?.() === true) {
      return undefined
    }
    // P1-6: a REPLACEMENT editor owns Esc for its own modal state
    // machine (vim normal-mode entry) — route it through the editor
    // channel below instead of the host's double-Esc cancel. If the
    // plugin DECLINES it, the editor route hands it back to the host
    // fallback (which includes this cancel path on re-entry).
    if (this.seatEditor().handleInput !== undefined) {
      const routed = this.handleReplacementEditorInput(data, this.inputRouterContext(), true)
      if (routed !== undefined) {
        // A CONSUMED plugin Esc is a fresh action: disarm any pending
        // double-Esc window (a prior declined Esc may have armed it).
        this.lastEscapeAt = undefined
        return routed
      }
      // The plugin DECLINED Esc. With an effective interrupt, continue
      // through the Host fallback below; with a remapped interrupt, the
      // replacement already received the event and it must not be delivered
      // a second time by TuiBase's focused-component dispatch.
      if (!includeInterrupt) return { consume: true }
    }
    // A running user Shell is an independent Host subprocess activity, not a
    // busy Agent Turn. Give it the promised single-Esc run cancellation before
    // arming the idle double-Esc rewind/cancel state machine.
    if (this.events.cancelLocalShellIfRunning?.() === true) {
      this.lastEscapeAt = undefined
      return { consume: true }
    }
    // Shell-mode exit: the host editor in a shell mode with an EMPTY
    // body owns Esc — it cancels the shell mode (the double-Esc cancel
    // must not fire while the user is composing a shell command). The
    // pass-through lets the focused editor handle the key, exactly like
    // the autocomplete branch above. Host-owned priorities (the viewer's
    // onSingleEscape, the busy cancel, overlays) keep their precedence.
    if (this.seatEditor().id === 'host' && this.editor.getInputMode() !== 'prompt' && this.seatEditor().getText() === '') {
      return undefined
    }
    // After the physical-Escape editor seams, the semantic core runs only
    // while Escape is the effective interrupt trigger.
    if (!includeInterrupt) return undefined
    return this.handleInterruptAction(data)
  }

  /** The keyboard exit path (app.exit.request). An editable Ctrl+C draft
   * takes precedence over cancel/exit. Idle retains clear-then-confirm;
   * working/unknown draft clears never arm an exit. */
  private handleExitRequest(trigger: ExitConfirmationTrigger, activity?: ExitSessionActivity): void {
    const displayedActivity: ExitSessionActivity = this.sideMode !== undefined
      ? (this.isDisplayedSubjectBusy() ? 'working' : 'idle')
      : (activity ?? 'idle')
    // Only the current keyboard-owning editor can clear its draft. A leased
    // Job workspace can route Host exit actions while the return editor is
    // paused; a held submission also cannot be edited. A shell-mode prefix
    // counts even with an empty body.
    if (trigger.clearsDraft && !this.composerHeld()
      && this.ownsPhysicalKeyboard(this.seatEditor().component)
      && (this.seatEditor().getText() !== '' || this.seatInputMode() !== 'prompt')) {
      this.seatEditor().setText('')
      this.resetEditorMode()
      this.editorSeatHolder.notifyChanged()
      if (displayedActivity === 'working' || displayedActivity === 'unknown') this.clearExitConfirmation()
      else this.armExitConfirmation(trigger)
      // The consumed key never reaches the focused editor's own repaint.
      this.requestRender()
      return
    }

    // No editable draft: preserve the existing authoritative cancel/refusal
    // paths, including the cancel of an in-flight held submission.
    if (displayedActivity === 'working') {
      this.clearExitConfirmation()
      this.events.onCancel?.()
      return
    }
    if (displayedActivity === 'unknown') {
      this.clearExitConfirmation()
      this.notify("The current session's running state cannot be verified.", 'error')
      return
    }

    const now = Date.now()
    if (this.exitConfirmationMatches(trigger, now)) {
      this.clearExitConfirmation()
      this.events.onExit()
      return
    }
    // First press, an expired press, or a different exit key replaces the
    // armed identity. The next confirmation must use this exact effective
    // trigger identity; Ctrl+C → Ctrl+D can never confirm each other.
    this.armExitConfirmation(trigger)
  }

  /** The semantic action → host method surface (plan §9). The dispatcher
   * never re-implements business state — every method calls the existing
   * host path, which owns its guards. A method returns false when the key
   * must fall through (e.g. pasteMedia without a clipboard handler). */
  private buildActionHost(): AppActionHost {
    return {
      submitDraft: (request: ComposerSubmitRequest = 'enter') => {
        if (request !== 'enter') {
          // The accelerated chord and the explicit queue action are
          // HOST-OWNED: with an EMPTY draft they are a HOST-GUARDED NO-OP —
          // the host owns the key and consumes it (an empty one would
          // otherwise dispatch a session-creating empty followup). Guard
          // no-ops stay host-owned; only GENUINE feature absence
          // (pasteMedia with no handler) declines to the remainder
          // (convergence §4.9).
          // Emptiness is judged on the SERIALIZED wire form: a bare
          // `!` / `!!` shell mode has an empty BODY but a non-empty wire
          // form, and must reach the protocol like the literal prefix did
          // before the mode feature.
          if (!serializedDraftHasPayload(this.expandedSeatWireDraft())) return true
        }
        this.submitDraft(request)
        return true
      },
      steerDraft: () => {
        // Steer: send the draft into the running turn and clear the
        // editor. An empty draft still fires the event — the runner
        // steers every queued message when the queue is non-empty, and
        // only ignores the key when there is nothing to send at all.
        // The shell-editor-mode boundary, like the Ctrl+S path: the
        // editor buffer holds the bare command body, so the wire form is
        // re-serialized here (serializeSeatDraft) and the mode reset with
        // the draft.
        const serialized = this.expandedSeatWireDraft()
        if (this.blocksPastedPathDelivery(serialized)) return true
        // PR2: the Ctrl+S steer gesture shares the ONE composer admission.
        // A held/refused verdict means the application already owns the
        // gesture (the draft stays frozen until the Host acceptance); the
        // renderer must not clear or dispatch it again.
        const steerAdmission = this.admitComposerGesture(serialized, 'steer')
        if (steerAdmission === 'held' || steerAdmission === 'refused') {
          this.requestRender()
          return true
        }
        // The SCOPED bridge: the clear below pushes an undo snapshot and fires
        // onChange, whose retention reconcile must never evict an image the
        // steer dispatch is about to hand to the business owner. Released after
        // the synchronous steer dispatch, like the submit paths.
        // The same process-recall record as the editor-action steer — once,
        // before its clear, and only for a real deliverable MAIN-composer
        // draft (an empty accelerated gesture sweeps the queue and delivers
        // nothing). A child viewer is never the main composer, so its steer is
        // not a parent recall input.
        if (this.inputHistory.hasMemoryRecall()
          && this.viewerMode === undefined
          && this.sideMode === undefined
          && serializedDraftHasPayload(serialized)) {
          this.rememberInput(serialized)
        }
        const bridgeRelease = this.draftImagePreviewReserve?.(serialized)
        try {
          // The SAME undo-retiring clear as a successful submit: a delivered
          // steer draft must not be resurrected by Undo (its images are
          // consumed by the business owner on success). The empty accelerated
          // gesture sends the QUEUE only — it delivers no draft, so the
          // editor's own history stays. A Replacement Editor without the seam
          // falls back to setText('') (pushes undo), outside this assurance.
          if (serializedDraftHasPayload(serialized)) this.clearSubmittedDraft()
          else {
            this.seatEditor().setText('')
            this.editorSeatHolder.notifyChanged()
          }
          this.resetEditorMode()
          // Consumed at the app level: request the frame ourselves (the
          // stale-clear trap — see the Ctrl+C branch).
          this.requestRender()
          this.events.onSteer?.(serialized)
        } finally {
          bridgeRelease?.()
        }
        return true
      },
      dequeueDraft: () => {
        // The TUI-only recall-all action: pull queued input back into the editor.
        this.events.onDequeue?.()
        return true
      },
      interruptActivity: () => true,
      requestExit: () => true,
      openTranscriptViewSearch: () => {
         this.startTranscriptSearch('view')
         return true
       },
       openTranscriptSearch: () => {
        this.startTranscriptSearch('full')
        return true
      },
      jumpLatest: () => {
        // The semantic latest action belongs to the fullscreen transcript;
        // regular mode must let the editor keep Ctrl+End.
        if (!this.isFullscreen()) return false
        return this.events.onTranscriptJumpLatest?.() === true
      },
       closeTranscriptSearch: () => {
        this.closeTranscriptSearch()
        return true
      },
      searchNext: () => {
        this.events.onSearchNext?.()
        return true
      },
      searchPrevious: () => {
        this.events.onSearchPrev?.()
        return true
      },
      toggleTranscriptExpand: () => {
        // Fullscreen Compact: Ctrl+O owns the Work-span bulk ONLY (plan §5.3) —
        // the mouse owns the other local disclosures there. Regular Compact
        // does NOT reserve the key: it flows through the common
        // transcript-detail master below so Work, clusters, ordinary folds and
        // long-user folds all have one operable owner (plan §5.2).
        if (this.fullscreen !== undefined && this.displayState.preset === 'compact') {
          this.transcriptDisclosure.toggleTranscriptWorkSpans()
          return true
        }
        // Fullscreen + Focus: Ctrl+O owns the Thought-root bulk (plan §3) —
        // any expanded root → Collapse All, none → expand the recent
        // `EXPAND_RECENT_TURNS` eligible roots — AND it collapses an
        // explicitly expanded long user bubble/pending row (plan §6.4/§21.7):
        // a visible long-user override with no expanded root consumes the
        // press as a user collapse, so the Thought roots are untouched. The
        // root storage/expansion rule itself is unchanged.
        if (this.fullscreen !== undefined && isFocusDisplayPreset(this.displayState.preset)) {
          if (this.transcriptDisclosure.hasVisibleExpandedFocusRoots()) {
            // Clear the user overrides BEFORE the single root-collapse
            // rebuild so one pass paints both, and keep the root contract's
            // own `anchor-turn` viewport (never a generic user anchor).
            this.transcriptDisclosure.clearUserDisclosureOverrides()
            const searchTarget = this.transcriptSearch.currentSearchTarget()
            if (searchTarget !== undefined && isUserMessageDisclosureCandidate(searchTarget.message)) {
              this.transcriptSearch.suppressSearchReveal()
            }
            this.transcriptDisclosure.toggleFullscreenFocusRoots()
          } else if (this.transcriptDisclosure.hasVisibleExpandedUserDisclosure()) {
            this.transcriptDisclosure.mutateTranscriptDisclosure(() => {
              this.transcriptDisclosure.clearUserDisclosureOverrides()
              // An explicit user collapse revokes the temporary search reveal
              // (the semantic match/highlight stays current).
              this.transcriptSearch.suppressSearchReveal()
            })
          } else {
            this.transcriptDisclosure.toggleFullscreenFocusRoots()
          }
          return true
        }
        // Every other surface keeps the ONE transcript-detail master (plan
        // §43/§44). Ctrl+O collapses what it owns: the recent-turn master, the
        // visible Work/cluster owners it controls (regular surface only), any
        // explicit long-user expansion, and the temporary plan reveal (an
        // explicit collapse must never leave the revealed plan card pinned
        // open); otherwise it turns the master ON and the derived recent-turn
        // expansion applies consistently. The
        // disclosure change is viewport-safe: following the live tail keeps
        // following it, and a historical position stays on the same semantic
        // row.
        if (this.transcriptDisclosure.isTranscriptDetailExpanded() || this.transcriptDisclosure.hasVisibleExpandedUserDisclosure()
          || this.transcriptDisclosure.hasVisibleRegularMasterOwnedDisclosure()
          || this.planRevealTarget() !== undefined
          || this.transcriptDisclosure.hasVisibleDeliveredFilesMasterDisclosure()) {
          this.transcriptDisclosure.mutateTranscriptDisclosure(() => {
            this.transcriptDisclosure.setTranscriptDetailExpanded(false)
            this.transcriptDisclosure.clearUserDisclosureOverrides()
            this.transcriptDisclosure.clearRegularMasterOwnedDisclosures()
            this.transcriptDisclosure.clearDeliveredFilesMasterDisclosure()
            this.revokePlanInspectionLease()
            const searchTarget = this.transcriptSearch.currentSearchTarget()
            if (searchTarget !== undefined && isUserMessageDisclosureCandidate(searchTarget.message)) {
              this.transcriptSearch.suppressSearchReveal()
            }
          })
        } else {
          this.transcriptDisclosure.mutateTranscriptDisclosure(() => {
            this.transcriptDisclosure.setTranscriptDetailExpanded(true)
          })
        }
        return true
      },
      toggleThinking: () => {
        // Alt+T = the Thinking DETAIL bulk owner (never hide/show): every
        // Thinking block collapses or expands together, Focus ON/OFF and
        // both surfaces alike. Per-message overrides are cleared first so
        // the result is predictable (plan §9).
        this.toggleThinkingExpanded()
        return true
      },
      toggleFullscreen: () => {
        this.toggleFullscreen()
        return true
      },
      toggleTodo: () => {
        // Todo panel toggle (kimi semantics; the key never reaches the
        // editor).
        this.toggleTodoPanel()
        return true
      },
      cyclePermission: () => {
        this.events.onCyclePermission?.()
        return true
      },
      sideToggle: () => {
        if (this.activeQuestions !== undefined || this.approvals.isActive()
          || this.activeSaveLocation !== undefined || this.overlayBroker.hasFocusedOverlay()) {
          return true
        }
        this.events.onSideToggle?.()
        return true
      },
      sideToggleInheritedHistory: () => {
        if (!this.shouldShowInheritedFoldBanner()) return false
        if (this.activeQuestions !== undefined || this.approvals.isActive()
          || this.activeSaveLocation !== undefined || this.overlayBroker.hasFocusedOverlay()) {
          return true
        }
        this.toggleInheritedHistoryFold()
        return true
      },
      openExternalEditor: () => {
        // External editor. An owned workflow routed through the host's
        // runOwned (diag attached by the runner): a spawn failure lands in
        // diagnostics and notifies here — never a bare `void somePromise()`
        // (AGENTS.md). The editor hook and runOwned are a BOUND pair (type
        // union + constructor check): without the editor hook the action
        // is a documented no-op. Single-flight: while one launch is
        // pending (the latch inside launchExternalEditor is set
        // synchronously), further presses are consumed without starting
        // another editor.
        if (this.composerHeld() || this.disposed || this.surfaceStopped) return true
        if (this.events.openExternalEditor !== undefined && !this.exclusiveTerminalInFlight) {
          this.events.runOwned('external editor', () => this.launchExternalEditor(), {
            onError: (error: unknown) => {
              this.notify(`external editor failed: ${safeErrorMessage(error)}`, 'error')
            },
          })
        }
        return true
      },
      pasteMedia: () => {
        // Clipboard paste with image intake (plan M3): with a host handler
        // the key is consumed and the runner probes the clipboard once —
        // an image becomes a draft placeholder and plain text falls back
        // to an editor insert. WITHOUT a handler the key falls through to
        // the editor exactly like the pre-pipeline behavior.
        // PR2/F2: a held Composer owns its document — the intent is consumed
        // without probing the clipboard (no orphan DraftImageStore bytes, no
        // "attached" notice beside a document that refuses the placeholder).
        if (this.composerHeld() || this.disposed || this.surfaceStopped) return true
        if (this.viewerMode !== undefined
          && !isViewerAccessInteractive(resolveViewerAccess(this.viewerMode.mode, this.viewerMode.access))) return true
        if (this.events.onClipboardPaste === undefined) return false
        this.events.onClipboardPaste()
        return true
      },
      openTasks: () => {
        // B4-B: the on-demand Task Quick. The keymap composition's
        // `quickDownEligible` predicate gated the RESOLUTION; this re-checks
        // the live facts at dispatch. A DECLINE returns false so the input
        // continues through the remaining stages (the accessory never
        // opened); an ENTRY consumes the key (no replay — no double
        // processing).
        return this.enterTaskQuick()
      },
      openQueueManager: () => {
        // PR-Q: the `app.queue.open` action. The host ladder resolves host
        // actions BEFORE the overlay capture stage, so the shared entry (not
        // the keymap) is what refuses to stack the queue panel on another
        // managed overlay. When the queue panel itself is live, the
        // application manager toggles it closed (one entry, one toggle).
        this.dockOverlays.openQueueEntry()
        return true
      },
      openWorktree: () => {
        this.openWorktreeEntry()
        return true
      },
      openHistorySearch: () => {
        // Input-history search: unbound (no Host read and no local source) is a
        // HOST-GUARDED NO-OP — the host owns Ctrl+R and consumes it even
        // when there is nothing to search; it must NEVER fall through to a
        // plugin for that reason (convergence §4.9: only GENUINE feature
        // absence — pasteMedia with no handler — declines to the
        // remainder; a guard no-op stays host-owned). The continuable
        // subagent viewer keeps its OWN live editor — the chord is a
        // no-op there (never the child draft, never the parent draft).
        if (this.historySearchRead === undefined) return true
        if (this.viewerMode !== undefined) return true
        if (this.sideMode !== undefined) {
          if (this.events.lockedViewer === true) {
            this.notify('Input history is unavailable in this side conversation.', 'info')
            return true
          }
          const hint = this.keybindings.keyHint('app.side.toggle')
          this.notify(hint === ''
            ? 'Input history is unavailable in a side conversation — return to the main conversation first.'
            : `Input history is unavailable in a side conversation — press ${hint} to return to the main conversation.`, 'info')
          return true
        }
        this.openHistorySearch()
        return true
      },
      dismissSettledShell: () => {
        // Dismiss settled user-shell cards (the dismiss-settled action —
        // plan §5.4 quick
        // clear): completed `!`/`!!` runs leave the live view; running
        // cards never do (the process is NOT cancelled — Esc owns that).
        this.dismissSettledLocalShell()
        this.requestRender()
        return true
      },
      selectNextVisual: () => this.selectNextVisual(),
      copySelectedVisual: () => this.copySelectedVisual(),
      openSelectedVisual: () => this.openSelectedVisual(),
    }
  }

  /** The live keybinding context (plan §6): built in ONE place so the
   * resolver never reads TuiApp private fields. `editorEmpty` is LAZY —
   * the live editor is only read when a rule predicate actually needs it
   * (the input path must not add a draft read per keystroke). */
  private keybindingContext(): KeybindingContext {
    // The keyboard-ownership fact: a capturing overlay that HOLDS focus —
    // never a nonCapturing notice, nor a blurred/hidden entry.
    const keyboardOwner = this.overlayBroker.hasFocusedOverlay()
    return deriveKeybindingContext({
      focusedSeat: keyboardOwner ? 'overlay' : 'editor',
      questionActive: this.activeQuestions !== undefined,
      approvalActive: this.approvals.isActive(),
      viewerMode: this.viewerMode === undefined || keyboardOwner
        ? 'none'
        : isViewerAccessInteractive(resolveViewerAccess(this.viewerMode.mode, this.viewerMode.access)) ? 'continuable' : 'readonly',
      searchActive: this.transcriptSearch.isSearching(),
      overlayActive: keyboardOwner,
      agentRunning: this.isDisplayedSubjectBusy(),
      editorEmpty: () => this.seatEditor().getText().trim() === '',
      // LAZY like editorEmpty: the VISIBLE seat editor's input mode decides
      // (a plugin editor is prompt semantics — see seatInputMode).
      editorPromptMode: () => this.seatInputMode() === 'prompt',
      autocompleteActive: (this.seatEditor() as { isShowingAutocomplete?: () => boolean }).isShowingAutocomplete?.() === true,
      tasksActive: this.quickSurfaceReachable(),
      // LAZY like editorEmpty: the fork visual-line classifier runs once per
      // candidate Down resolution, never on every keystroke (Step 2, B4-B).
      quickDownEligible: () => this.quickDownEligible(),
    })
  }

  /** The live surface context the InputRouter reads (M6). */
  private inputRouterContext(): Parameters<InputRouter['route']>[1] {
    const keyboardOwner = this.overlayBroker.hasFocusedOverlay()
    return {
      questionActive: this.activeQuestions !== undefined,
      approvalActive: this.approvals.isActive(),
      // The viewer's input mode: 'readonly' locks the editor (one-shot AND
      // nested — only an interactive direct child edits), 'continuable'
      // keeps it live (the HOST guard already consumed the parent-owned
      // chords before the router is consulted). A nonCapturing notice does
      // not change the viewer's input mode.
      viewerInputMode: this.viewerMode === undefined || keyboardOwner
        ? 'none'
        : isViewerAccessInteractive(resolveViewerAccess(this.viewerMode.mode, this.viewerMode.access)) ? 'continuable' : 'readonly',
      hasOverlay: keyboardOwner,
      searchActive: this.transcriptSearch.isSearching(),
      // The router's physical-key seams (the read-only viewer fold
      // pass-through, the search overlay ownership) consult the EFFECTIVE
      // keymap, so a user remap stays authoritative (review finding).
      matchesEffective: (action: string, data: string) => {
        const resolution = this.keybindings.resolve(data, this.keybindingContext())
        return resolution?.owner === 'host' && resolution.action === action
      },
      // The runtime reservation is ACTION-driven: a key is reserved for
      // the host ONLY while an active host action binds it. A remapped-
      // away old key (e.g. Ctrl+V after pasteMedia moved to Ctrl+P) is
      // NOT reserved and falls through to the editor/plugin (PR review
      // finding — no static physical-key swallowing).
      hostResolves: (data) => this.keybindings.hostResolves(data, this.keybindingContext()),
      editorReplacement: this.seatEditor().handleInput !== undefined,
      // P1-06: the focused EDITOR owns its keys. The fork dispatches to
      // app-level listeners BEFORE the focused component, so the router
      // must ask the seat editor directly whether it would consume this
      // input; a plugin binding may only claim a key the editor declines
      // (arrows/Tab/multiline movement stay with the editor while it is
      // focused — never stolen by a plugin binding). The probe asks the
      // fork's GLOBAL keybinding manager whether the raw input matches ANY
      // editor-owned binding (navigation, editing, submit, tab, select) —
      // the exact set the focused Editor consumes. It never executes the
      // editor (no double-handling); a chord the editor has no binding for
      // (e.g. Ctrl+Alt+X) is NOT editor-owned and may fire a plugin
      // binding.
      editorAccepts: (data) => {
        // The seat editor is the input owner: it owns every key its binding set
        // defines. (The seat editor's component is either the fork Editor or a
        // plugin editor's compiled view — a plugin editor that wants its own
        // keys must provide a handleInput component; until then the host's
        // keybinding set is the conservative ownership rule.) The RESOLVED
        // input owner is consulted, never the raw physical focus: a fullscreen
        // click inside the seat focuses the seat mount, which forwards.
        if (!this.ownsPhysicalKeyboard(this.seatEditor().component)) return false
        const kb = getKeybindings()
        return [
          'tui.editor.cursorUp', 'tui.editor.cursorDown', 'tui.editor.cursorLeft',
          'tui.editor.cursorRight', 'tui.editor.cursorWordLeft', 'tui.editor.cursorWordRight',
          'tui.editor.cursorLineStart', 'tui.editor.cursorLineEnd', 'tui.editor.pageUp',
          'tui.editor.pageDown', 'tui.editor.jumpForward', 'tui.editor.jumpBackward',
          'tui.editor.historyPrevious', 'tui.editor.historyNext',
          'tui.editor.deleteCharBackward', 'tui.editor.deleteCharForward',
          'tui.editor.deleteWordBackward', 'tui.editor.deleteWordForward',
          'tui.editor.deleteToLineStart', 'tui.editor.deleteToLineEnd',
          'tui.editor.yank', 'tui.editor.yankPop', 'tui.editor.undo',
          'tui.input.newLine', 'tui.editor.submit', 'tui.input.tab', 'tui.input.copy',
          'tui.select.up', 'tui.select.down', 'tui.select.pageUp', 'tui.select.pageDown',
          'tui.select.confirm', 'tui.select.cancel',
        ].some(binding => kb.matches(data, binding as never))
      },
    }
  }

  /**
   * The screen currently rendering: the temporary Job workspace screen while
   * one is leased, else the temporary Settings workspace screen, else the alt
   * screen in fullscreen mode, else the main screen. The two workspaces are
   * mutually exclusive, so this single derivation can never be ambiguous. Every
   * render request, terminal query and overlay mount routes through this
   * accessor so regular, fullscreen and workspace modes always target the
   * ACTIVE screen (M0 naming; previously overlayHost).
   */
  private get activeScreen(): TuiMainScreen | TuiAltScreen {
    return this.workspaceLeaseHost.currentJobWorkspace()?.screen
      ?? this.workspaceLeaseHost.currentWorkspaceLease()?.screen
      ?? this.fullscreen
      ?? this.tui
  }

  /**
   * Show an overlay on the active screen and track its handle, so a
   * fullscreen toggle can hide every mounted overlay on the old screen.
   * Capturing overlays stack modally: every other capturing overlay is
   * hidden beneath the new one and restored when it hides — the fork's
   * compositor interleaves stacked boxes line by line (two different-width
   * dialogs would garble into one frame), and modal hiding is done here so
   * the vendored fork stays pristine.
   *
   * While a question flow owns the seat (a logical capturing modal), a NEW
   * overlay joins the question's suspension set instead of appearing on top:
   * it is hidden, the question's directly suspended handles become ITS
   * dependents (kept hidden, restored only when it closes), and the overlay
   * itself becomes the question's frontmost suspended handle — so reverse
   * modal order survives the question. Question input keeps first priority
   * either way (routeInput).
   * @param component - the overlay content.
   * @param options - overlay sizing/positioning.
   * @returns the handle; hide() also forgets the handle.
   */
  private showOverlayOnHost(
    component: Component,
    options: OverlayOptions,
    ownership: {
      remountable?: boolean
      /**
       * The remount callback for a REMOUNTABLE node, built from the stable
       * logical handle. It is registered BEFORE the fork's physical mount: the
       * mount's focus transition can synchronously run a plugin callback that
       * starts a fullscreen swap, and that swap's remount pass must already find
       * this node — registering after the mount would leave the node unprojected
       * on the new screen (and a post-hoc re-creation can only be appended on top
       * of the overlays that are logically above it).
       */
      remount?: (handle: OverlayHandle) => void
    } = {},
  ): OverlayHandle {
    // P1-09: never mount on a finally-disposed surface (the plugin lease
    // path guards earlier; this is the last-chance guard for every other
    // caller — a stopped screen's showOverlay would otherwise revive a
    // dead surface's overlay stack).
    if (this.disposed) {
      return { hide: () => {}, setHidden: () => {}, isHidden: () => true, focus: () => {}, unfocus: () => {}, isFocused: () => false, getBounds: () => undefined }
    }
    // A capturing overlay is a new keyboard owner; retire Quick before its
    // focus transition. NonCapturing notices do not displace the active seat.
    if (options.nonCapturing !== true) this.leaveTaskQuick()
    // Mounting an overlay is a focus transition; an armed keyboard exit
    // confirmation must not survive while the overlay is active.
    this.clearExitConfirmation()
    // M6: an overlay owns the focused component now — any pending leader
    // sequence is cancelled (focus-transition cancellation).
    this.keybindings.cancelLeader()
    // X007 ownership: by default an overlay entry OWNS its component —
    // removal (hide) disposes it (panels stop their timers exactly once,
    // via the owning frame or the component itself). REMOUNTABLE overlays
    // (extension/advanced/unstable leases, re-mounted across fullscreen
    // screen switches) opt out: their component must survive the screen's
    // teardown; their lease owns the lifecycle instead.
    const merged: OverlayOptions = ownership.remountable === true
      ? { ...options, disposeOnHide: false }
      : { disposeOnHide: true, ...options }
    // Two-phase mount: the broker snapshots the CURRENT logical roots and
    // their focus intent, mounts the raw projection WITHOUT the fork taking
    // focus, then commits the whole logical graph and performs the single
    // physical focus transition itself. A plugin onFocus that mounts another
    // overlay therefore always sees the complete committed graph.
    const prepared = this.overlayBroker.prepareMount({
      nonCapturing: options?.nonCapturing === true,
      remountable: ownership.remountable === true,
    })
    // The logical handle exists from `prepareMount` on: publish the remount
    // capability NOW, before the fork's physical mount and its focus transition,
    // so a swap started by a callback INSIDE that transition already re-creates
    // this node's projection in the current logical order (see `remount` above).
    if (ownership.remount !== undefined) {
      this.registerOverlayRemount(prepared.node.wrapper, () => ownership.remount!(prepared.node.wrapper))
    }
    // FAIL CLOSED: the physical mount can throw at two distinct stages, and a
    // mount that throws never returns a handle to its caller, so nothing else
    // could release what it created.
    // (a) The fork pushes its overlay-stack entry and performs terminal IO before
    //     it returns the raw handle: at that point the broker has NO node, so that
    //     projection is an untracked ghost modal (still painted, no owner) and must
    //     be released POSITIONALLY, on the screen that performed the mount — a
    //     re-entrant `setFullscreen(true)` inside the failure chain swaps
    //     `activeScreen`, and the entry to pop belongs to the OLD one. The
    //     positional pop can only remove the entry THIS mount pushed:
    //     `initialFocus:false` runs no callback and the IO call is the last
    //     statement before the handle is returned.
    // (b) The broker's physical transition registers the logical node BEFORE it
    //     hands over the keyboard (and can re-enter through a plugin callback via
    //     the host's reconciliation): that node is released by identity.
    // THIS call's own progress decides which case applies. Never read
    // `prepared.node.raw`: a fullscreen swap legitimately clears it again for an
    // already-registered remountable node (`OverlayBroker.detachPhysical`), which
    // would make a REGISTERED node look unregistered and pop a live entry.
    // The caller still owns its own component/frame lifetime.
    const screen = this.activeScreen
    let rawReturned = false
    try {
      const raw = screen.showOverlay(component, { ...merged, initialFocus: false })
      rawReturned = true
      return this.overlayBroker.commitMount(prepared, raw)
    } catch (error) {
      runSyncDisposalStepsWithPrimary('overlay mount unwind', error, [
        () => { if (!rawReturned) screen.hideOverlay() },
        () => { this.overlayRemounts.delete(prepared.node.wrapper) },
        () => this.overlayBroker.close(prepared.node.wrapper),
      ])
    }
  }

  /** Mount a fresh PHYSICAL projection for an existing logical node during a
   * fullscreen rebind (no topology / suppression side effects). */
  private rebindOverlayRaw(handle: OverlayHandle, component: Component, options: OverlayOptions): void {
    // X056: a rebind must not auto-focus a capturing entry — the broker
    // restores the real keyboard owner afterwards, so an automatic focus here
    // would emit a spurious onFocus/onBlur pair on every screen swap.
    const raw = this.activeScreen.showOverlay(component, { ...options, disposeOnHide: false, initialFocus: false })
    this.overlayBroker.rebind(handle, raw)
  }

  /**
   * Run one exclusive terminal user (`$EDITOR` or `/terminals` attach) with
   * the shared surface suspension/latch primitive. Returns `{ ok: false }`
   * without side effects when another exclusive user is active, or the
   * surface is disposed/stopped.
   *
   * SINGLE-FLIGHT: only ONE exclusive terminal ownership exists at a time.
   * The latch is set synchronously at entry and cleared in the OUTERMOST
   * `finally`, so no stage — suspend, the exclusive callback, resume — can
   * throw and leave the latch stuck: every terminal outcome (success,
   * failure, cancellation, a resume failure) releases it. The active screen
   * is suspended (see {@link suspendTerminalSurface}) instead of stopping the
   * app: a fullscreen surface is preserved across the round-trip and
   * re-entered afterwards.
   */
  async runExclusiveTerminal<T>(
    run: () => Promise<T>,
  ): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false }> {
    if (this.exclusiveTerminalInFlight || this.disposed || this.surfaceStopped) return { ok: false }
    this.exclusiveTerminalInFlight = true
    this.workspaceLeaseHost.freezeWorkspaceLeases()
    let diagnosticLease: (() => void) | undefined
    try {
      diagnosticLease = borrowDiagnosticScope()
      // $EDITOR is about to take the PTY: report the loss BEFORE the physical
      // release so no observer writes into the editor's terminal.
      try {
        this.onTerminalOwnership?.(false)
      } catch (notifyError) {
        if (!this.disposed && !this.surfaceStopped) {
          try {
            this.onTerminalOwnership?.(true)
          } catch {
            // Best effort: the gate may already have closed; preserve the original throw.
          }
        }
        throw notifyError
      }
      if (this.disposed || this.surfaceStopped) return { ok: false }
      // A PARTIALLY-applied suspend (screen state mutated, then stop() threw)
      // must not leave the TUI permanently stopped — attempt a best-effort
      // resume before propagating, so the outer latch release lands on a
      // surface that still runs.
      try {
        this.suspendTerminalSurface()
      } catch (suspendError) {
        if (!this.disposed && !this.surfaceStopped) {
          try {
            this.resumeTerminalSurface()
          } catch {
            // Best effort: the diagnostics path reports the original throw.
          }
        }
        throw suspendError
      }
      if (this.disposed || this.surfaceStopped) return { ok: false }
      this.exclusiveTerminalHandoffCompleted = true
      let value: T
      try {
        value = await run()
      } finally {
        if (!this.disposed && !this.surfaceStopped) {
          this.exclusiveTerminalHandoffCompleted = false
          this.resumeTerminalSurface()
        }
      }
      return { ok: true, value }
    } finally {
      try {
        diagnosticLease?.()
      } finally {
        this.exclusiveTerminalHandoffCompleted = false
        this.workspaceLeaseHost.unfreezeWorkspaceLeases()
        this.exclusiveTerminalInFlight = false
      }
    }
  }

  /**
   * Launch the external editor with the current draft through the shared
   * exclusive-terminal primitive. The round-trip expands paste markers,
   * preserves fullscreen and discards a stale write-back after a settlement.
   */
  async launchExternalEditor(): Promise<void> {
    const open = this.events.openExternalEditor
    if (open === undefined || this.exclusiveTerminalInFlight || this.disposed || this.surfaceStopped) return
    if (this.viewerMode !== undefined
      && !isViewerAccessInteractive(resolveViewerAccess(this.viewerMode.mode, this.viewerMode.access))) return
    // PR2/F1: a held Composer owns its document — an external editing round
    // trip would replace the exact draft the Host is about to accept.
    if (this.composerHeld()) return
    // The external editor round-trips the WIRE form: the $EDITOR sees the same
    // document the shell dispatch would (a shell-mode draft opens as `!pwd`,
    // never the bare body), and the saved text comes back through the decode —
    // the user can switch `! ↔ !! ↔ prompt` in $EDITOR and the mode follows.
    // A plugin editor (no mode) keeps identity. P1 (large-paste loss): expand
    // fork paste markers BEFORE the text leaves the editor — the later restore
    // clears the paste registry, so $EDITOR (and the re-staged draft) would
    // otherwise keep only the literal `[paste #N +123 lines]` marker. Plugin
    // editors without a registry fall back to getText().
    const seat = this.seatEditor()
    const draft = this.serializeSeatDraft(seat.getExpandedText?.() ?? seat.getText())
    const startedViewerGeneration = this.viewerGeneration
    this.externalEditorStale = false
    try {
      await this.runExclusiveTerminal(async () => {
        const next = await open(draft)
        if (this.disposed) return
        // PR2/F1: the editor's round trip is only admissible while the SAME
        // draft still owns the composer. A settlement (or a new hold) during
        // the flight makes this result stale — discard it instead of
        // resurrecting or overwriting a document the attempt already settled.
        if (!this.draftWriteAdmitted() || this.externalEditorStale
          || this.viewerGeneration !== startedViewerGeneration) return
        // No redundant editor update when the editor saved the draft unchanged
        // (an update would bump history/undo and repaint).
        if (next !== '' && next !== draft) {
          this.setSeatSerializedInput(next)
          this.editorSeatHolder.notifyChanged()
        }
      })
    } finally {
      this.externalEditorStale = false
    }
  }

  /** Record a submitted line into the controller-owned process recall mirror;
   *  admission and root presence live on the controller. */
  private rememberInput(text: string): void {
    this.inputHistory.rememberInput(text)
  }

  /**
   * Re-project the injected process recall into the renderer after an
   * asynchronous same-scope seed commit. The root memory already committed the
   * new projection; this only rebuilds the disposable editor mirror and
   * restores an active browse draft.
   */
  reseedInputRecall(): void {
    this.inputHistory.reseedInputRecall()
  }

  /** A real recall-root scope change: replace the disposable editor mirror
   *  with the (already cleared) root projection and DROP any outgoing browse
   *  bookmark. Unlike a same-scope seed reseat this never restores the old
   *  carrier's draft. */
  resetInputRecallScope(): void {
    this.inputHistory.resetInputRecallScope()
  }

  /**
   * Open the EDITOR-RECALL SCOPE of the owner a commit section is publishing
   * (ordinary transition, fork adoption) or creating (the first Session). The
   * root is bound to the published carrier+Session by the application before
   * this renderer call; the renderer drops the outgoing browse bookmark and
   * rebuilds its disposable mirror from the current root projection.
   * @param _owner - the published Session's id.
   */
  beginInputHistoryScope(_owner: string | undefined): void {
    this.inputHistory.beginInputHistoryScope(_owner)
  }

  /** The current recall snapshot (newest first). */
  getInputHistory(): readonly string[] {
    return this.inputHistory.getInputHistory()
  }

  /** Capture the source row and accepted display order at the submit gesture. */
  captureLocalShellPlacement(): UserShellPresentationPlacement {
    const acceptedOrder = ++this.localShellAcceptedOrder
    const sideSessionId = this.sideMode?.sideSessionId
    if (this.transcriptWindow?.mode === 'history' || this.transcriptWindow?.hasNewer === true) {
      return {
        anchor: undefined,
        turn: undefined,
        target: 'deferred-to-latest',
        acceptedOrder,
        ...(sideSessionId === undefined ? {} : { sideSessionId }),
      }
    }
    let anchor: TranscriptMessage | undefined
    for (let index = this.messages.length - 1; index >= 0; index -= 1) {
      const candidate = this.messages[index]!
      if (candidate.kind === 'summary') continue
      anchor = candidate
      break
    }
    if (anchor === undefined) {
      return {
        anchor: undefined,
        turn: undefined,
        target: 'beginning',
        acceptedOrder,
        ...(sideSessionId === undefined ? {} : { sideSessionId }),
      }
    }
    return {
      anchor,
      turn: 'turn' in anchor ? anchor.turn : undefined,
      target: 'anchored',
      acceptedOrder,
      ...(sideSessionId === undefined ? {} : { sideSessionId }),
    }
  }

  pushLocalMessage(
    message: TranscriptMessage,
    placement = this.captureLocalShellPlacement(),
  ): TranscriptMessage {
    return this.transcriptProjection.pushLocalMessage(message, placement)
  }

  updateLocalMessage(message: TranscriptMessage, next: TranscriptMessage): TranscriptMessage {
    return this.transcriptProjection.updateLocalMessage(message, next)
  }

  updateLastLocalMessage(message: TranscriptMessage): void {
    this.transcriptProjection.updateLastLocalMessage(message)
  }

  setLocalShellSubmissionState(message: TranscriptMessage, state: UserShellSubmissionState | undefined): boolean {
    return this.transcriptProjection.setLocalShellSubmissionState(message, state)
  }



  private localShellSubmissionOf(message: TranscriptMessage): UserShellSubmissionState | undefined {
    return this.localMessages.find(entry => entry.message === message)?.submission
  }

  removeLocalMessage(message: TranscriptMessage): boolean {
    return this.transcriptProjection.removeLocalMessage(message)
  }

  clearLocalMessages(): void {
    this.transcriptProjection.clearLocalMessages()
  }

  clearSettledLocalMessages(): void {
    this.transcriptProjection.clearSettledLocalMessages()
  }



  /**
   * The quick-dismiss semantic action for settled user-shell cards (plan
   * §5.4): removes completed `!`/`!!` runs from the live view. A RUNNING
   * card is never dismissed (a live stream survives), the shell process is
   * NOT cancelled (Esc owns that), no session event is deleted, and an
   * already-submitted `!` context payload is untouched — the transcript's
   * user row is the durable record either way. A settled `!!` card is the
   * presentation-only record (Session/model-excluded).
   */
  dismissSettledLocalShell(): void {
    this.clearSettledLocalMessages()
  }

  /**
   * Toggle between regular (terminal scrollback) and fullscreen (alt screen).
   * Managed overlays live on the active screen, so the switch rebinds their
   * physical projections; the shared Approval seat frame is re-projected on the
   * new screen.
   */
  toggleFullscreen(): void {
    if (this.disposed) return
    this.setFullscreen(this.fullscreen === undefined)
  }

  /** Whether the alt screen is currently active (fullscreen mode). */
  isFullscreen(): boolean {
    return this.fullscreen !== undefined
  }

  /** Set the fullscreen mouse-wheel step (transcript lines per wheel
   * event) for the NEXT alt-screen mount. Defensive normalize; never
   * reads Host settings — a pure Client runtime preference. The live
   * alt screen keeps its constructor-time value until the next
   * fullscreen re-entry (v1 semantics — the fork exposes no setter). */
  setWheelScrollLines(lines: number): void {
    this.wheelScrollLines = Number.isFinite(lines) ? Math.max(1, Math.floor(lines)) : 1
  }

  /** The wheel step the NEXT alt-screen mount will receive (the already-mounted
   *  fullscreen viewport keeps its constructor-time value). A read-only fact of
   *  the same preference {@link setWheelScrollLines} writes. */
  currentWheelScrollLines(): number {
    return this.wheelScrollLines
  }

  /** Whether the surface is genuinely idle for a POST-CLOSE fullscreen
   *  hand-off: no Job/workspace lease, no blocking Question/Approval/Save owner
   *  and the return screen is still the active physical owner. This is the
   *  in-app re-proof `setFullscreen(..., { onlyWhenIdle: true })` performs
   *  synchronously, so the Command layer never keeps a private shadow copy of
   *  these owners. */
  private surfaceIsIdleForFullscreenHandoff(): boolean {
    return !this.workspaceLeaseHost.hasActiveWorkspace()
      && this.activeQuestions === undefined
      && !this.approvals.isActive()
      && this.activeSaveLocation === undefined
      && this.activeScreen === (this.fullscreen ?? this.tui)
  }

  /**
   * Enter or leave fullscreen (alt screen), reporting the change through
   * {@link TuiAppEvents.onFullscreenChange} so the host can persist it.
   * @param enabled - true renders the alt screen, false returns to the main screen.
   * @param options - `persistPreference: false` skips the detached persistence
   *   callback (a caller that already stored the preference itself must not
   *   trigger a second document write); `onlyWhenIdle` re-proves INSIDE this
   *   method that no other blocking owner (a Job lease, another workspace
   *   screen, a Question/Approval/Save owner) or replacement screen appeared,
   *   and refuses the physical switch when one did. Both default to the
   *   ordinary behavior.
   */
  setFullscreen(enabled: boolean, options?: { readonly persistPreference?: boolean; readonly onlyWhenIdle?: boolean }): void {
    const temporarySearchReaderTransition = this.transcriptSearch.consumeTemporarySearchReaderTransitionPermit()
    this.fullscreenTransitionDepth += 1
    try {
      this.setFullscreenTransition(enabled, options, temporarySearchReaderTransition)
    } finally {
      this.fullscreenTransitionDepth -= 1
    }
  }

  private setFullscreenTransition(
    enabled: boolean,
    options: { readonly persistPreference?: boolean; readonly onlyWhenIdle?: boolean } | undefined,
    temporarySearchReaderTransition: boolean,
  ): void {
    // A stopped surface has no live screen, and the complete exclusive terminal
    // operation (suspend, external run, recovery) refuses a competing swap.
    if (this.disposed || this.surfaceStopped || this.exclusiveTerminalInFlight) return
    // A leased workspace (Job OR Settings) owns the physical screen: a
    // display-mode switch now would detach the PAUSED return surface (killing
    // its broker graph, its Task Browser overlay and the transcript object this
    // workspace promises to restore) and would rewrite the user's persisted
    // preference. The request is simply not applied while a workspace is leased
    // — the preference value itself is untouched and takes effect after the user
    // leaves it.
    if (this.workspaceLeaseHost.hasActiveWorkspace()) return
    // The post-close hand-off of a VERIFIED Settings choice re-proves the whole
    // idle claim here, synchronously, immediately before the swap: a Question,
    // an approval sheet, a Save prompt, a Job/workspace lease or a replacement
    // screen that appeared since the close callback was queued refuses the
    // switch (the stored preference still applies at the next TUI mount).
    if (options?.onlyWhenIdle === true && !this.surfaceIsIdleForFullscreenHandoff()) return
    // Fullscreen transitions change the focused screen and disarm transient
    // keyboard confirmation state.
    this.clearExitConfirmation()
    // M6: the screen swap is a focus transition — any pending leader
    // sequence is cancelled.
    this.keybindings.cancelLeader()
    const active = this.fullscreen !== undefined
    if (enabled === active) return
    // The swap is about to stop one screen and start the other: an observation
    // issued for the current owner is a cancellation from here on, and the
    // hand-off completion point re-delivers the still-current demand.
    this.themeController.invalidateAutoThemeObservation()
    if (this.transcriptSearch.isTemporarySearchReader() && !temporarySearchReaderTransition) {
      this.transcriptSearch.clearTemporarySearchReaderFlags()
    }
    this.clearRenderedViewSearch({ rebuild: false })
    // B4-B: the on-demand Task Quick is retired on ANY screen hand-off — the
    // accessory instance is shared by both roots and its `focused` flag would
    // otherwise survive the swap while the new screen focuses the editor,
    // painting a band that owns no keyboard. (Main-plan §5: "Main ↔
    // fullscreen swap → HIDDEN".)
    this.leaveTaskQuick()
    if (!enabled) this.exitModalPeek(false)
    else this.clearFullscreenPointerGestures()
    this.dockOverlays.setWorktreeDockPaint(undefined)
    this.lastPaintWorktreeVersion = -1
    this.fullscreenPaintSnapshot = undefined
    // Entering fullscreen from a regular surface with NO effective expand key:
    // that surface never folded, so it cannot hold long-user disclosure state.
    // The clear is deliberately GLOBAL for the transition (the override map
    // has no source tag and the plan forbids a parallel state): a stale
    // regular disclosure override must not leak a full render into fullscreen
    // Focus, whose only long-user affordance is the compact marker — and, as a
    // consequence, an earlier fullscreen expansion does not survive a trip
    // through such a regular surface (re-entry re-derives folded). The
    // temporary SEARCH reveal is separate state: the runner closes the search
    // overlay on a surface swap, which clears the target.
    if (enabled && !this.userDisclosureAffordanceAvailable()
      && !this.transcriptSearch.isTemporarySearchReader()) {
      this.transcriptDisclosure.clearUserDisclosureOverrides()
    }
    this.transcriptViewport.clearFocusLiveHeightState()
    this.workspaceLaunchers.disposeTrackedKeybindingEditors()
    // The LOGICAL broker graph, the Question/Save suspensions, visibility
    // intent, focus intent and z-order all SURVIVE the swap: only the raw
    // physical projections die with the old screen (detachPhysical). The
    // remount callbacks re-create them for the same logical nodes (including
    // the approval, whose logical node keeps its suppressed children hidden).
    // Search is not remounted across a user surface change. The temporary
    // Reader entry is the exception: its opening intent was precommitted and
    // the overlay is mounted only after this screen transaction completes.
    const enteringTemporarySearchReader = temporarySearchReaderTransition && enabled && this.fullscreen === undefined
    if (!enteringTemporarySearchReader
      && (this.transcriptSearch.isSearching() || this.transcriptSearch.isOpeningSearch())) {
      this.closeTranscriptSearch('surface-change')
    }
    if (!enabled) this.overlayBroker.detachPhysical()
    if (enabled) {
      const openExternalUrl = this.openExternalUrl
      // The alt screen owns mouse handling (wheel scroll, drag selection,
      // right-click paste — pi's fullscreen behavior); a same-cell primary
      // click reaches us through its onCellClick callback so cards can be
      // expanded individually, exactly like a web disclosure row.
      const alt = new TuiAltScreen(this.terminal, undefined, undefined, {
        imageProtocolOverride: this.altScreenImageProtocol,
        ...(sixelScreenPortOf(this.graphics) === undefined ? {} : { sixelScreen: sixelScreenPortOf(this.graphics) }),
        // The fullscreen mouse-wheel step (Client preference): the fork
        // reads it at construction, so a change while fullscreen is
        // active applies on the next re-entry.
        wheelScrollLines: this.wheelScrollLines,
        onCellClick: (x, y) => this.handleFullscreenClick(x, y),
        // The press half of a same-cell click: record the question's
        // press-time semantic identity so the release click can reject
        // targets that repainted onto the same cell (a question advance
        // between press and release must never transfer the click).
        onCellPress: (x, y) => this.handleFullscreenPress(x, y),
        // The frame-completion boundary (X054): the layout pass has
        // committed and the frame is painted — commit the last-painted
        // geometry snapshot here, so the press path resolves a click
        // against the frame the user actually SAW (never re-measured
        // live state between paint and press).
        onFramePainted: () => this.commitFullscreenPaintSnapshot(),
        // Host transcript actions must win before the fork's own viewport
        // key handling. In particular, the fork's Ctrl+Shift+F search only
        // sees rendered lines, while the host search queries the full fold.
        // Suppress the fork search key even after the host action is remapped
        // so an old default never silently re-enables rendered-line search.
        onBeforeViewportInput: (data) => {
          // Prompt-turn navigation (X028 seam): claim the fork's prompt-nav keys
          // before its built-in handler — the fork scans for OSC 133
          // markers, which the DSH transcript never emits (a stable no-op);
          // the host's virtual window owns the real turn boundaries.
          if (getKeybindings().matches(data, 'tui.altScreen.previousPrompt')) {
            return this.events.onTranscriptTurnOlder?.() === true
          }
          if (getKeybindings().matches(data, 'tui.altScreen.nextPrompt')) {
            return this.events.onTranscriptTurnNewer?.() === true
          }
          if (this.keybindings.matches(data, 'app.transcript.jumpLatest')) {
            return this.events.onTranscriptJumpLatest?.() === true
          }
          const action = this.transcriptSearch.transcriptSearchActionForInput(data)
          if (action !== undefined) {
            if (this.transcriptSearch.isSearching()) {
              const scope = action === 'app.transcript.search.view' ? 'view' : 'full'
              if (this.transcriptSearch.searchScope() === scope) this.closeTranscriptSearch()
              else this.transcriptSearch.switchOpenTranscriptSearchScope(scope)
              return true
            }
            return this.dispatchResolvedAction(action, data)
          }
          // The Host Full action owns Full-history search. The fork search is
          // never a fallback: it would silently change both corpus and scope.
          return getKeybindings().matches(data, 'tui.altScreen.search') ? true : false
        },
        onScrollBoundary: (direction, source) => direction < 0
          ? this.events.onTranscriptMoveOlder?.(source) === true
          : this.events.onTranscriptMoveNewer?.(source) === true,
        // The fullscreen jump-to-latest affordance (X028): a bottom-centered,
        // clickable label shown whenever the user has left the live tail. The
        // label resolves the EFFECTIVE jump-latest key (never a hard-coded
        // Ctrl+End); the show predicate reads the Host's virtual-window mode,
        // so a history window keeps the label even when its local view already
        // follows its end; the click reuses the existing semantic jumpLatest
        // action — the fork never scrolls a stale history view to its own
        // bottom instead of returning to the global latest.
        scrollToEndIndicator: () => {
          const key = this.keybindings.keyHint('app.transcript.jumpLatest')
          const label = key === '' ? '↓ Latest' : `↓ Latest · ${key}`
          return color.floatingPill(` ${label} `)
        },
        shouldShowScrollToEndIndicator: () => this.transcriptWindow?.mode === 'history',
        onScrollToEndIndicator: () => this.events.onTranscriptJumpLatest?.() === true,
        // Issue #7: the client-local shared clipboard policy — an
        // independent terminal-client OSC 52 leg plus an independent
        // native/platform compatibility leg — replaces the vendor's raw
        // OSC 52 write; the alt screen never needs to understand
        // tmux/SSH/Wayland/X11.
        copySelection: this.copySelection,
        // Fullscreen mouse capture also swallows native OSC 8 link
        // activation and (on Windows) the native right-click paste — the
        // host owns both: the opener validates http/https and the paste
        // reads the clipboard then feeds a bracketed paste to the focused
        // component.
        openUrl: openExternalUrl,
        onRightClickPaste: this.readClipboardText === undefined ? undefined : () => {
          this.rightClickPasteFromClipboard()
        },
        // X043: defer the viewport input listener so the host's single
        // router (installed below) sees every normalized input sequence
        // BEFORE the viewport consumes wheel/mouse events and semantic
        // scroll keys — the unstable preHostInput contract
        // ("see/consume/rewrite ANY sequence") and the host key ladder
        // must observe the same stream on BOTH screens.
        deferViewportListener: true,
      })
      // Fullscreen layout: header and todo pinned, the transcript scrolls in
      // the middle (grow), and the editor + footer stay pinned to the bottom
      // of the screen — the implicit document scrollview would roll the
      // editor away with the transcript when scrolling back. The pinned rows
      // are shrink-proof: when a long transcript overflows the screen the
      // shrink pass must compress the SCROLL pane, never the editor.
      this.fullscreenScroll = new ScrollView(this.messagesView, {
        follow: 'end',
        primary: true,
        scrollbar: 'auto',
        // The ONE transcript view whose selection copies the logical displayed
        // text (fork divergence X081). Every other ScrollView keeps the
        // historical physical-row copy contract.
        selectionCopy: 'logical',
      })
      // Scroll profiler (diagnostic): a scroll request opens a frame window
      // that closes at the next paint-snapshot commit, so coalesced frames
      // emit exactly one line describing the frame the user actually saw.
      // Semantic choice: only a scrollBy that CHANGES scroll state (the
      // offset moves or the follow-end state flips) counts as a scroll
      // frame. The alt-screen wheel/PageUp path repaints unconditionally,
      // so a boundary no-op wheel still paints — it is simply not a scroll
      // frame and emits no line.
      if (this.scrollProfiler.enabled) {
        const scrollView = this.fullscreenScroll
        const originalScrollBy = scrollView.scrollBy.bind(scrollView)
        scrollView.scrollBy = (lines: number): number => {
          const scrollTopBefore = scrollView.scrollTop
          const followingEndBefore = scrollView.isFollowingEnd
          const started = performance.now()
          const remainder = originalScrollBy(lines)
          const requestedRepaint = scrollView.scrollTop !== scrollTopBefore || scrollView.isFollowingEnd !== followingEndBefore
          if (!requestedRepaint) return remainder
          if (!this.scrollFramePending) {
            this.resetScrollProfileFrame()
            this.scrollFramePending = true
            this.scrollFrameStart = started
          }
          return remainder
        }
      }
      const root = new VStack([
        // The zero-row paint probe rides the layout root: every frame
        // re-stamps the geometry the screen is actually drawn at (the
        // stale-click guard's reference — see paintProbe).
        { component: this.paintProbe, shrink: 0 },
        { component: this.header, shrink: 0 },
        // The viewer subject bar is the second pinned chrome row (zero rows
        // on the main subject): it must never enter the ScrollView, so it
        // sits between the header and the transcript pane.
        { component: this.viewerSubjectBar, shrink: 0 },
        // grow is a stack-entry option: the transcript pane takes all the
        // height the pinned rows leave behind. basis: 0 skips the pane's
        // intrinsic-height measurement pass (the ScrollView's content
        // height is irrelevant — grow fills whatever remains).
        { component: this.fullscreenScroll, basis: 0, grow: 1 },
        { component: this.worktreeDock, shrink: 0 },
        { component: this.dock, shrink: 0 },
        { component: this.todoPanel, shrink: 0 },
        { component: this.goalLine, shrink: 0 },
        { component: this.queuePane, shrink: 0 },
        // The busy indicator row sits directly above the editor border
        // (pi's statusContainer placement); idle it renders zero rows.
        { component: this.working, shrink: 0 },
        // PR-D Stable widget parity: the SAME Host-owned widget Texts that
        // ride the regular document also ride this pinned stack, directly
        // around the seat (above between working and the seat, below
        // between the seat and the footer). Their grant comes from
        // renderWidgets() and may be ZERO — an empty Text occupies no row,
        // so a compensated fullscreen simply shows no widget zone.
        { component: this.widgetsAbove, shrink: 0 },
        // Image UX PR1: the composer draft preview is first-party pinned
        // chrome between the plugin widget zone and the editor seat.
        { component: this.draftImagePreview, shrink: 0 },
        { component: this.editorSeat, shrink: 0 },
        // Phase 3B / B4-B (Owner revision 2026-10-15): the on-demand Task
        // Quick accessory rides the pinned stack as the band UNDER THE WHOLE
        // FOOTER — the last visible region. It renders ZERO rows on a 0 grant
        // or an empty projection, so it never reserves a blank band.
        { component: this.widgetsBelow, shrink: 0 },
        { component: this.footer, shrink: 0 },
        { component: this.taskQuick, shrink: 0 },
      ])
      alt.setLayoutRoot(root)
      // Registration order IS dispatch order (X043): the host router goes
      // in FIRST, then the viewport listener takes whatever the ladder
      // did not consume.
      alt.addInputListener((data) => this.routeInput(data))
      alt.installViewportListener()
      // Phase 3A / PR-B: the protocol sink fence comes AFTER the viewport
      // listener, so a fullscreen FOCUS_OUT still runs the alt screen's
      // selection cleanup (and every recognized mouse event stays with the
      // viewport) — only the FINAL delivery to the focused component is
      // withheld while an optional seat tenant owns the keyboard.
      alt.addInputListener((data) => this.protocolSinkFence(data))
      const returnFocus = this.tui.getFocusedComponent()
      let mainStopAttempted = false
      let altStartAttempted = false
      try {
        this.overlayBroker.detachPhysical()
        // The screen swap stops the terminal between the two starts: progress
        // must not be written until the new screen owns it again (plan §7).
        this.terminalPresentation.leaveTerminalPresentation()
        mainStopAttempted = true
        this.tui.stop()
        // The new alt's first paint is scheduled asynchronously: drop the
        // PREVIOUS alt instance's last-painted snapshot (and any in-flight
        // gesture) BEFORE start, so a press immediately after re-entry can
        // never resolve against a frame the new surface never drew.
        altStartAttempted = true
        alt.start()
        // Mode 2031 is per screen: the freshly started alt screen syncs the
        // CURRENT tracking choice now that it owns the terminal (writing the mode
        // before start() would land on the stopped screen and be lost).
        alt.setTerminalColorSchemeNotifications(this.themeController.isTrackingTerminalTheme())
        // The main screen's stop cleared the physical progress indicator;
        // re-assert the desired state on the new alt screen (plan §7).
        this.terminalPresentation.enterTerminalPresentation()
        // The alt screen starts with NO focused component: without this, every
        // key after Ctrl+F is dropped (the app-level listener still sees
        // shortcuts, but the editor never receives text or Enter). M9 + Phase
        // 3A / PR-B: a screen swap is an active re-projection entry. Re-sync the
        // SHARED seat mount with the LIVE owner first (a stale ACTIVE tenant is
        // never left painted across the swap), then focus the live seat owner (a
        // Question/Save frame, an ACTIVE tenant, else the latest host/plugin
        // editor) on the screen that now owns the terminal. The stale record
        // itself is retired AFTER the swap is committed (below), so a throwing
        // caller cleanup can never leave a half-swapped surface.
        this.projectSeatOccupant()
        alt.setFocus(this.seatFallbackComponent() ?? this.seatEditor().component)
        this.fullscreen = alt
        // The alt screen owns the terminal now: re-register the scheme fan-out —
        // which also re-binds the SIXEL readiness projection to THIS screen, so no
        // pixel is painted with facts sampled for the previous one. (RFL-011.)
        this.refreshSchemeRegistrations()
      } catch (error) {
        if (!temporarySearchReaderTransition) throw error
        const stillOwnsFailedTransition = (): boolean => !this.disposed
          && !this.workspaceLeaseHost.hasActiveWorkspace()
          && (this.fullscreen === undefined || this.fullscreen === alt)
        const remounts = this.overlayBroker.remountOrder()
        runSyncDisposalStepsWithPrimary('fullscreen screen transition unwind', error, [
          () => { if (altStartAttempted && stillOwnsFailedTransition()) alt.stop() },
          () => {
            if (!stillOwnsFailedTransition()) return
            if (this.fullscreen === alt) this.fullscreen = undefined
            this.fullscreenScroll = undefined
          },
          () => {
            if (!stillOwnsFailedTransition()) return
            if (mainStopAttempted) this.workspaceLeaseHost.resumeReturnSurface(this.tui, returnFocus)
            else this.terminalPresentation.enterTerminalPresentation()
          },
          ...remounts.map(handle => () => {
            if (stillOwnsFailedTransition()) this.overlayRemounts.get(handle)?.()
          }),
          () => { if (stillOwnsFailedTransition()) this.overlayBroker.restoreFocusAfterSwap() },
        ])
      }
    } else {
      this.terminalPresentation.leaveTerminalPresentation()
      this.fullscreen?.stop()
      this.fullscreen = undefined
      this.fullscreenScroll = undefined
      // A latched profiler window must not leak across a fullscreen swap.
      this.resetScrollProfileFrame()
      this.tui.start()
      // The alt screen's stop cleared the physical progress indicator;
      // re-assert the desired state on the main screen (plan §7).
      this.terminalPresentation.enterTerminalPresentation()
      // The alt screen's stop disables focus reporting (?1004l rides the
      // mouse-disable sequence). The main screen keeps needing focus
      // events (the host's completion-notification tracker observes
      // them), so re-assert the mode after the screen swap — the host
      // owns ?1004 (enabled at TUI mount, disabled at exit). A
      // synchronously broken stdout must never crash the input path
      // (the async error path is already swallowed by the runner's
      // guarded process.stdout listener).
      try {
        this.terminal.write(ENABLE_FOCUS_REPORTING)
      } catch {
        // A broken stdout degrades focus reporting silently.
      }
      // Regular never re-reads a fullscreen per-card state: drop the Thinking
      // override a fullscreen click created, so returning to fullscreen later
      // starts from the bulk preference again (plan §6.2's preferred cleanup
      // — the regular surface's only Thinking state is the bulk preference).
      // Search reveals are separate temporary state and write no override.
      if (!this.transcriptSearch.isTemporarySearchReader()) this.transcriptDisclosure.clearThinkingExpansionOverrides()
      // The alt screen's exit repaint starts at the hardware cursor row, so
      // rows above it (e.g. a dialog the alt screen composited) survive in
      // the terminal buffer. Force a full repaint so the regular surface
      // redraws cleanly from row 0. M9 + Phase 3A / PR-B: the SAME shared
      // logical record is re-projected (a stale tenant never survives the swap)
      // and the LIVE seat owner takes the keyboard back on the regular screen.
      this.projectSeatOccupant()
      this.tui.requestRender(true)
      this.tui.setFocus(this.seatFallbackComponent() ?? this.seatEditor().component)
      // The main screen owns the terminal input handler again.
      this.refreshSchemeRegistrations()
    }
    this.themeController.completeScreenHandoff()
    // A caller that already persisted this preference (the Settings
    // workspace's verified post-close hand-off) must not trigger a SECOND
    // detached document write from this transition.
    if (options?.persistPreference !== false) this.events.onFullscreenChange?.(enabled)
    // Re-create every remountable raw projection on the CURRENT active
    // screen, back → front by the broker's CURRENT logical z-order (not the
    // creation order, and never grouped by overlay kind).
    for (const handle of this.overlayBroker.remountOrder()) {
      this.overlayRemounts.get(handle)?.()
    }
    this.overlayBroker.restoreFocusAfterSwap()
    // A question survives the switch through the SHARED seat (both screens'
    // layouts hold the same editorSeat): keep its frame focused on the new
    // screen — the flow's input routing is screen-agnostic.
    const question = this.activeQuestions
    if (question?.frame !== undefined) {
      this.activeScreen.setFocus(question.frame)
    }
    // A Save Location prompt survives the switch through the SHARED seat
    // the same way: keep its frame focused on the new screen (the prompt's
    // input routing is screen-agnostic). The question/approval precedence
    // above wins when both are somehow active.
    const saveLocation = this.activeSaveLocation
    if (saveLocation?.frame !== undefined) {
      this.activeScreen.setFocus(saveLocation.frame)
    }
    // The approval action sheet is the SAME seat frame across the swap (no
    // rebind node): re-read the LIVE blockers/frame after the remount callbacks
    // so a Question/Save opened inside them keeps the keyboard, and a settled
    // approval can never be re-focused from the pre-swap snapshot.
    const approvalFrame = this.approvals.activeFrame()
    if (approvalFrame !== undefined && this.approvals.activeFrame() === approvalFrame
      && this.activeQuestions === undefined && this.activeSaveLocation === undefined) {
      this.activeScreen.setFocus(approvalFrame)
    }
    // The surface slice tracks the mode switch (plan §7.1).
    this.extensionHost?.updateSurface({ fullscreen: enabled })
    this.syncQueueLayout(this.terminal.columns, this.terminal.rows)
    // PR-D: the widget zones are mounted on BOTH roots, but the protected
    // pinned chrome differs per root — re-budget them for the surface that
    // is now the active physical owner, even when the terminal geometry did
    // not change. Runs with `this.fullscreen` AND the surface slice already
    // updated (the outlet refresh can synchronously request a repaint), and
    // BEFORE the footer/status projection below so the footer is composed
    // against the FINAL widget row count.
    this.renderWidgets()
    // M0: the unified status surface section follows the mode switch.
    this.projectSurface({ fullscreen: enabled })
    // Phase 3A / PR-B: the swap is COMMITTED now — retire a stale optional
    // tenant here (its caller cleanup runs exactly once and the live winner is
    // re-projected), so a throwing caller cleanup cannot leave the swap
    // half-done.
    this.revalidateOptionalSeat()
    // Phase 3B / B3-A: the SAME History panel survives the swap (the seat mount
    // is shared), but the pointer frame it was pressed against does not — drop
    // the in-flight gesture/highlight so a release can never resolve against a
    // frame the other root painted.
    this.historyPanel?.resetPointerGesture()
    // The screen swap re-established focus (or re-mounted the approval
    // dialog): re-derive the seat from the live state (follow-up P1).
    this.setFocusSeat('editor')
    // Rebuild the projection for the NEW surface: the regular Ctrl+O
    // derived Focus reveal must not leak into fullscreen (and vice
    // versa) — the projection re-derives from the live surface context.
    this.syncPlanReviewRevealToSurface()
    this.transcriptProjection.rebuildMessages()
    this.publishFocusSeat()
  }





  /**
   * Ctrl+R input-history search: replace the EDITOR SEAT with the History
   * tenant. The Transcript keeps rendering above it, the ordinary footer keeps
   * rendering below it and no overlay/screen is created. The host owns only
   * the tenant lease; the panel consumes the ONE official Remote accepted-
   * history seat created from the Host read and the captured scope face.
   *
   * A second Ctrl+R while the panel is up is a no-op, and a live blocking owner
   * (Question / Approval / Save Location) makes the request a SILENT REFUSE —
   * the seam evaluates its gate before the factory runs, so no panel, timer or
   * clipboard action exists for a refused request.
   */
  openHistorySearch(): void {
    if (this.historyPanel !== undefined) return
    if (this.historySearchRead === undefined) return
    if (this.historySearchDiag === undefined) return
    if (this.disposed) return
    const captureHistoryScope = this.captureHistoryScope
    if (captureHistoryScope === undefined) return
    const read = this.historySearchRead
    const diag = this.historySearchDiag
    const factory = this.historySeatFactory as ((options: {
      read: unknown
      diag: unknown
      sessionId: string | undefined
      scope: NonNullable<HistoryOpenScope['remote']>
      onRetire: () => void
    }) => { close(options?: { readonly preserveScope?: boolean }): void }) | undefined
    let captured: ReturnType<typeof captureHistoryScope> | undefined
    let panel: HistoryPanel | undefined
    let lease: { close(): void } | undefined
    let seat: { close(options?: { readonly preserveScope?: boolean }): void } | undefined
    let createdPanel: HistoryPanel | undefined
    // The ONE caller subject predicate: the same panel is still the live tenant
    // AND the captured Session/Remote scope is still current. The capture is
    // created only AFTER the optional-seat admission succeeds.
    const isCurrent = (): boolean => panel !== undefined
      && this.historyPanel === panel
      && !this.disposed
      && captured !== undefined
      && captured.isCurrent()
      && captured.remote !== undefined
      && captured.remote.isCurrent()
    lease = this.tryOpenOptionalSeatTenant(() => {
      captured = captureHistoryScope()
      const remote = captured.remote
      const sessionId = captured.sessionId
      if (remote === undefined || factory === undefined) {
        // A Remote History capability without its captured Host scope or
        // seat factory is a composition bug: refuse the tenant instead of
        // fabricating an undefined optional-seat factory success.
        remote?.dispose()
        throw new Error('Remote History composition is incomplete')
      }
      seat = factory({
        read,
        diag,
        sessionId,
        scope: remote,
        onRetire: () => {
          if (createdPanel !== undefined && this.historyPanel === createdPanel) lease?.close()
        },
      })
      const created = new HistoryPanel({
        remote: seat as never,
        defaultScope: remote.initialScope,
        sessionId,
        geometry: {
          columns: () => this.terminal.columns,
          rows: () => this.terminal.rows,
          chromeRows: (width) => this.historyChromeRows(width),
        },
        // The pointer capability is Transcript Fullscreen's alone: the regular
        // main screen has no application mouse, so the panel refuses every
        // pointer event there.
        pointerEnabled: () => this.fullscreen !== undefined,
        tenantIsCurrent: isCurrent,
        onResultsChanged: () => this.requestRender(),
        onCopy: (text) => this.copyHistorySelection(created, text),
        onAccept: (selection) => {
          const scope = captured
          const remote = scope?.remote
          const activeSeat = seat
          if (scope === undefined || remote === undefined || activeSeat === undefined) return
          const historyLease = lease
          try {
            // Close the seat but KEEP the exact Host scope through the close;
            // the lease close below only clears the optional-seat record.
            activeSeat.close({ preserveScope: true })
            historyLease?.close()
            if (!remote.isCurrent()) return
            if (!scope.isCurrent()) return
            // A new optional tenant, a Question/Approval/Save blocker or a
            // focused capturing overlay that took the seat during the close is
            // the NEWER fact: the accept must not overwrite the current owner.
            if (this.optionalSeatBlocking() || this.optionalSeat !== undefined) return
            if (this.overlayBroker.hasFocusedOverlay()) return
            // Accept = "bring back and EDIT", never submit: the text replaces
            // the editor draft through the seat setter; the seat projection
            // focuses the CURRENT winner.
            this.setEditorText(selection.content)
          } finally {
            remote.dispose()
          }
        },
        onClose: () => lease?.close(),
      })
      // The panel pointer is committed BEFORE the seam installs/validates the
      // record, so `isCurrent()` and the lease's own cleanup already see the
      // instance they belong to.
      createdPanel = created
      this.inputHistory.setHistoryPanel(created)
      panel = created
      return {
        component: created,
        isCurrent,
        close: (closeOptions?: { readonly preserveScope?: boolean }) => {
          this.inputHistory.clearHistoryPanelIf(created)
          seat?.close(closeOptions)
          created.dispose()
        },
      }
    })
    if (lease === undefined) return
    if (panel === undefined) {
      lease.close()
      return
    }
    this.inputHistory.setHistoryLease(lease)
    panel.start()
  }

  /** Close the history panel (Esc/Ctrl+C, accept, surface dispose). The ONE
   *  optional-seat lease owns the panel disposal. */
  closeHistorySearch(): void {
    this.inputHistory.closeHistorySearch()
  }

  // ── Transcript search facade delegates (owner: TranscriptSearchController) ─

  startTranscriptSearch(scope: TranscriptSearchScope = 'full'): void {
    this.transcriptSearch.startTranscriptSearch(scope)
  }

  closeTranscriptSearch(reason: TranscriptSearchCloseReason = 'dismiss'): boolean {
    return this.transcriptSearch.closeTranscriptSearch(reason)
  }

  setSearchResult(index: number, count: number): void {
    this.transcriptSearch.setSearchResult(index, count)
  }

  setSearchScope(scope: TranscriptSearchScope): void {
    this.transcriptSearch.setSearchScope(scope)
  }

  setTranscriptSearchCoverage(coverage: TranscriptSearchCoverage): void {
    this.transcriptSearch.setTranscriptSearchCoverage(coverage)
  }

  isTemporarySearchReader(): boolean {
    return this.transcriptSearch.isTemporarySearchReader()
  }

  transcriptSearchCoverageForTest(): TranscriptSearchCoverage {
    return this.transcriptSearch.transcriptSearchCoverageForTest()
  }

  isSearching(): boolean {
    return this.transcriptSearch.isSearching()
  }

  revealInheritedHistoryForSearch(): boolean {
    return this.transcriptSearch.revealInheritedHistoryForSearch()
  }

  setRenderedViewSearchQuery(query: string): { currentIndex: number; count: number } {
    return this.transcriptSearch.setRenderedViewSearchQuery(query)
  }

  stepRenderedViewSearch(direction: 1 | -1): { currentIndex: number; count: number } {
    return this.transcriptSearch.stepRenderedViewSearch(direction)
  }

  clearRenderedViewSearch(options: { rebuild?: boolean } = {}): void {
    this.transcriptSearch.clearRenderedViewSearch(options)
  }

  renderedViewSearchStatus(): { currentIndex: number; count: number } | undefined {
    return this.transcriptSearch.renderedViewSearchStatus()
  }

  setTranscriptSearchTarget(target: TranscriptSearchPresentationTarget | undefined): void {
    this.transcriptSearch.setTranscriptSearchTarget(target)
  }

  setTranscriptSearchPresentation(presentation: TranscriptSearchPresentation): boolean {
    return this.transcriptSearch.setTranscriptSearchPresentation(presentation)
  }

  finishTranscriptSearchPresentation(
    matchMessages: ReadonlySet<TranscriptMessage>,
    options: { preserveCurrentReveal?: boolean; rebuild?: boolean } = {},
  ): boolean {
    return this.transcriptSearch.finishTranscriptSearchPresentation(matchMessages, options)
  }

  setSearchMatchMessages(messages: ReadonlySet<TranscriptMessage>): void {
    this.transcriptSearch.setSearchMatchMessages(messages)
  }

  rebindTranscriptSearchTarget(message: TranscriptMessage | undefined): void {
    this.transcriptSearch.rebindTranscriptSearchTarget(message)
  }

  searchPresentationDiagnosticsForTest(): TranscriptSearchPresentationDiagnostics {
    return this.transcriptSearch.searchPresentationDiagnosticsForTest()
  }

  resetSearchPresentationDiagnosticsForTest(): void {
    this.transcriptSearch.resetSearchPresentationDiagnosticsForTest()
  }

  transcriptSearchPresentationForTest(): {
    readonly query: string
    readonly matchId: number
    readonly matchTurn: number
    readonly occurrence: number
    readonly sourceOccurrence: number
    readonly sourceKey: string
    readonly message: TranscriptMessage | undefined
    readonly revealGranted: boolean
  } | undefined {
    return this.transcriptSearch.transcriptSearchPresentationForTest()
  }

  searchMatchMessagesForTest(): ReadonlySet<TranscriptMessage> {
    return this.transcriptSearch.searchMatchMessagesForTest()
  }

  revealSearchMatch(message: TranscriptMessage & { turn: number }): void {
    this.transcriptSearch.revealSearchMatch(message)
  }

  currentFullSearchNotice(): FullSearchSourceNotice | undefined {
    return this.transcriptSearch.currentFullSearchNotice()
  }

  searchQualificationEpochForRuntime(): number {
    return this.transcriptSearch.searchQualificationEpochForRuntime()
  }

  currentFullNavigationQualification(): {
    readonly semanticMatchKey: string
    readonly representativeId: number
    readonly currentnessEpoch: number
    readonly verdict: 'exact' | 'auxiliary' | 'card'
    readonly groupScope: 'occurrence' | 'source-run' | 'whole-card'
  } | undefined {
    return this.transcriptSearch.currentFullNavigationQualification()
  }

  scrollToSearchTarget(): void {
    this.transcriptSearch.scrollToSearchTarget()
  }

  searchOverlayForTest(): OverlayHandle | undefined {
    return this.transcriptSearch.searchOverlayForTest()
  }

  searchComponentForTest(): ReturnType<TranscriptSearchController['searchComponentForTest']> {
    return this.transcriptSearch.searchComponentForTest()
  }

  searchSuppressedSubCallsForTest(): ReadonlySet<string> {
    return this.transcriptSearch.searchSuppressedSubCallsForTest()
  }

  /**
   * Phase 3B / B3-B: retire a mounted History optional-seat tenant whose
   * captured Session scope is no longer current. Called by the runner at the
   * SYNCHRONOUS publication commit (ordinary switch / fork adoption /
   * first-session) and by the ownership core's generation-reset hook; it adds NO
   * new close path — it reuses the ONE existing `revalidateOptionalSeat()`,
   * whose predicate now includes the captured `SessionScopeAuthority` pair, so a
   * same-id reopen and a same-owner generation bump are caught too. STRICTLY
   * non-throwing: a cleanup failure is isolated into the owned-failure reporting
   * channel instead of unwinding into (and masking) the already-published
   * Session. A no-op without a live record and once disposed.
   */
  retireStaleHistorySeat(): void {
    if (this.disposed) return
    if (this.historyPanel === undefined && this.optionalSeat === undefined) return
    try {
      this.revalidateOptionalSeat()
    } catch (error) {
      this.routeTerminalSettlementFailure('history seat publication retirement', error)
    }
  }

  /** The live non-History pinned chrome rows the History grant reserves: the
   *  header, subject bar, dock, todo, goal, queue, busy indicator, BOTH widget
   *  zones, the composer draft preview and the footer — the editor seat is
   *  deliberately EXCLUDED (measuring the seat from inside its own render
   *  would be cyclic; the widget zones re-budget themselves from the live
   *  chrome, so they are counted at their CURRENT grant). */
  private historyChromeRows(width: number, footerRows?: number): number {
    const safeWidth = Math.max(1, Math.floor(width))
    let used = 0
    for (const chrome of [
      this.header, this.viewerSubjectBar, this.worktreeDock, this.dock, this.todoPanel,
      this.goalLine, this.queuePane, this.working, this.widgetsAbove,
      this.draftImagePreview, this.widgetsBelow, this.footer,
    ]) {
      used += chrome === this.footer && footerRows !== undefined
        ? footerRows
        : chrome.render(safeWidth).length
    }
    return used
  }

  /** The pinned chrome rows the Task Quick accessory's grant reserves:
   *  the History set PLUS the editor seat. The accessory is below the whole
   *  Footer, so its painted layout uses the actual Footer height; the hidden
   *  entry preflight supplies the height of the Footer candidate containing
   *  `↓ view`, keeping admission independent of the committed Footer state. */
  private taskQuickChromeRows(width: number, footerRows?: number): number {
    const safeWidth = Math.max(1, Math.floor(width))
    return this.historyChromeRows(safeWidth, footerRows) + this.editorSeat.render(safeWidth).length
  }

  /**
   * Phase 3B / B3-A: the History Copy intent. The panel captured the payload
   * SYNCHRONOUSLY (the whole entry for Copy All, the exact original substring
   * for a Preview drag); this app owns only the delivery through the EXISTING
   * Client-local clipboard capability and the owned-task runner. A settlement
   * may only notify while the SAME panel still owns the seat — a copy that lands
   * after the user left History can neither repaint nor address a replacement.
   */
  private copyHistorySelection(panel: HistoryPanel, text: string): void {
    const copy = this.copySelection
    const runner = this.events.runOwned
    if (copy === undefined || runner === undefined) {
      if (this.inputHistory.historyTokenIsLive(panel)) this.notify('Copy failed', 'error')
      return
    }
    runner('history copy', () => copy(text), {
      onResult: (ok) => {
        if (!this.inputHistory.historyTokenIsLive(panel)) return
        // `true` only proves the strategy EMITTED the bytes (OSC52 has no
        // clipboard ACK), so the wording never claims the system clipboard
        // received them.
        this.notify(ok ? 'Copy sent' : 'Copy failed', ok ? 'info' : 'error')
      },
      onError: () => {
        if (!this.inputHistory.historyTokenIsLive(panel)) return
        this.notify('Copy failed', 'error')
      },
    })
  }

  /** Rebuild the history LOCATION hint. The gutter only says where the
   * window is; how to get back to the live tail is the fullscreen
   * jump-to-latest affordance's job (the floating `↓ Latest · key` label),
   * so the gutter no longer repeats the key. */
  private refreshTranscriptWindowHint(): void {
    const window = this.transcriptWindow
    if (window?.mode !== 'history' || window.firstTurn === undefined || window.lastTurn === undefined) {
      this.transcriptWindowHint = ''
      return
    }
    const firstOwnTurn = this.inheritedHistoryFacts?.firstOwnTurn
    const visibleFirstTurn = this.isInheritedHistoryFoldedActive() && firstOwnTurn !== undefined
      ? Math.max(window.firstTurn, firstOwnTurn)
      : window.firstTurn
    this.transcriptWindowHint = visibleFirstTurn > window.lastTurn
      ? ''
      : `History · turn ${visibleFirstTurn}–${window.lastTurn}`
  }

  private hasInheritedHistoryFacts(): boolean {
    return this.inheritedHistoryFacts !== undefined
      && (this.inheritedHistoryFacts.inheritedCount > 0 || this.inheritedHistoryFacts.hasUnloadedOlder)
  }

  isInheritedHistoryFoldedActive(): boolean {
    return this.sideMode !== undefined && this.inheritedHistoryFolded && this.hasInheritedHistoryFacts()
  }

  private shouldShowInheritedFoldBanner(): boolean {
    if (this.sideMode === undefined || !this.hasInheritedHistoryFacts()) return false
    if (this.inheritedHistoryFolded) {
      const firstOwnTurn = this.inheritedHistoryFacts?.firstOwnTurn
      const firstVisibleTurn = this.transcriptWindow?.firstTurn
      return firstOwnTurn === undefined || firstVisibleTurn === undefined || firstVisibleTurn <= firstOwnTurn
    }
    return this.transcriptWindow?.hasOlder !== true
  }

  private computeDisplayedMessages(): readonly TranscriptMessage[] {
    if (!this.isInheritedHistoryFoldedActive()) return this.rawTranscriptMessages
    const inherited = this.inheritedHistoryFacts!.inheritedMessages
    const raw = this.rawTranscriptMessages
    let dropSummary = false
    if (raw[0]?.kind === 'summary') {
      const firstNonSummary = raw.find(message => message.kind !== 'summary')
      dropSummary = firstNonSummary !== undefined && inherited.has(firstNonSummary)
    }
    return raw.filter((message, index) => !(dropSummary && index === 0) && !inherited.has(message))
  }

  private toggleInheritedHistoryFold(): void {
    this.inheritedHistoryFolded = !this.inheritedHistoryFolded
    this.lastCommittedInheritedFolded = this.isInheritedHistoryFoldedActive()
    this.transcriptProjection.setMessages(this.computeDisplayedMessages())
    this.refreshTranscriptWindowHint()
    this.fullscreen?.resetTextSelection()
    this.transcriptViewport.clearFocusLiveHeightState()
    this.transcriptDisclosure.pruneTranscriptContainerDisclosuresToWindow()
    this.transcriptProjection.rebuildMessages('other')
    this.requestRender()
  }

  private inheritedHistoryFoldComponent(
    block: Extract<TranscriptRenderBlock, { kind: 'inherited-history-fold' }>,
    _width: number,
  ): Component {
    return new InheritedHistoryFoldComponent(
      block,
      () => this.keybindings.keyHint('app.side.toggleInheritedHistory'),
    )
  }

  /**
   * Commit the CURRENT presentation subject's already-proven Agent-sender
   * display names (the app/surface enrichment's read-only projection). The
   * map participates in every relay/settled Context card's build identity, so
   * replacing it rebuilds exactly the affected cards: a title landing never
   * re-renders an unrelated transcript row, and an identical map is a no-op.
   */
  setContextSenderLabels(labels: SenderLabelLookup): void {
    if (sameSenderLabels(this.contextSenderLabels, labels)) return
    this.contextSenderLabels = labels
    this.transcriptProjection.rebuildMessages('context-identity')
  }

  setTranscript(
    messages: readonly TranscriptMessage[],
    activities?: ReadonlyMap<number, TurnActivity>,
    window?: TranscriptWindowSnapshot,
    streamingToolPreviews?: readonly StreamingToolPreview[],
    searchPresentation?: TranscriptSearchPresentation,
    inheritedHistory?: TranscriptInheritedHistoryFacts,
  ): void {
    this.transcriptProjection.setTranscript(messages, activities, window, streamingToolPreviews, searchPresentation, inheritedHistory)
  }

  setTurnActivities(activities: ReadonlyMap<number, TurnActivity>): void {
    this.transcriptProjection.setTurnActivities(activities)
  }



  /** Whether Focus Mode is currently projecting the transcript. */
  isFocusModeEnabled(): boolean {
    return isFocusDisplayPreset(this.displayState.preset)
  }

  /** The canonical display preset for status/command consumers. */
  displayPreset(): DisplayPreset {
    return this.displayState.preset
  }

  /** Apply the canonical display preset through the shared runtime state.
   * Changing presets keeps the existing disclosure owners intact; a preset
   * without a real projection is rejected by the availability gate. */
  setDisplayPreset(preset: DisplayPreset): DisplayPresetApplyResult {
    if (!isDisplayPresetAvailable(preset)) return { kind: 'unsupported', preset }
    if (this.displayState.preset === preset) return { kind: 'unchanged', preset }
    this.transcriptViewport.clearFocusLiveHeightState()
    this.displayState.preset = preset
    // Focus is a transcript PROJECTION, never a Thinking preference
    // owner: switching Focus ON/OFF leaves the shared thinkingExpanded
    // bulk preference untouched (plan §17). The rebuild re-derives the
    // projection for the new mode.
    this.projectStatus({ interaction: { displayPreset: preset } })
    this.transcriptProjection.rebuildMessages('focus-disclosure')
    this.refreshSettingsWorkspaceFacts()
    this.requestRender()
    return { kind: 'applied', preset }
  }

  /** Switch the structural icon palette at runtime (the /settings write
   * path). Applies IMMEDIATELY — no restart, no session reload: the
   * working frames follow the new style, the message/focus component
   * caches detect the stale `iconStyle` on the next rebuild and re-resolve
   * every glyph, and the frame repaints. A persistence failure leaves this
   * session's preference live (the next start restores the persisted
   * value) — same policy as theme/focus. */
  setIconStyle(style: IconStyle): void {
    if (this.iconStyle === style) return
    this.transcriptViewport.clearFocusLiveHeightState()
    this.iconStyle = style
    // Default working frames follow the style; an explicit custom frame
    // set (extension/advanced indicator) is never overwritten.
    this.working.setIconStyleFrames(workingFramesFor(style))
    this.transcriptProjection.rebuildMessages('theme-keymap')
    // The open Settings workspace projects the runtime fact from a PULL
    // snapshot: an apply-first commit must reach it NOW, not at settlement.
    this.refreshSettingsWorkspaceFacts()
    this.requestRender()
  }

  /** The current icon style (diagnostics / test hook). */
  currentIconStyle(): IconStyle {
    return this.iconStyle
  }

  toggleFocusTurn(turn: number): void {
    this.transcriptDisclosure.toggleFocusTurn(turn)
  }

  expandFocusTurn(turn: number): void {
    this.transcriptDisclosure.expandFocusTurn(turn)
  }

  toggleWorkSpan(owner: TranscriptMessage): void {
    this.transcriptDisclosure.toggleWorkSpan(owner)
  }

  toggleContextCluster(owner: TranscriptMessage): void {
    this.transcriptDisclosure.toggleContextCluster(owner)
  }

  private canonicalStructureIndex(): CanonicalTranscriptIndex {
    return this.transcriptProjection.canonicalStructureIndex()
  }



  /** Every canonical Work span in the current window, in visual order. */
  private eligibleWorkSpans(): TranscriptWorkSpan[] {
    return [...this.canonicalStructureIndex().workSpans]
  }

  /** Test-only transcript presentation counters. */
  transcriptPresentationDiagnosticsForTest(): TranscriptPresentationDiagnostics {
    return { ...this.transcriptPresentationDiagnostics }
  }

  /** Reset test-only transcript presentation counters. */
  resetTranscriptPresentationDiagnosticsForTest(): void {
    for (const key of Object.keys(this.transcriptPresentationDiagnostics) as Array<keyof TranscriptPresentationDiagnostics>) {
      this.transcriptPresentationDiagnostics[key] = 0
    }
  }

  /** The cached transcript content geometry (perf plan S2 §5.6): the height the
   * last rebuild/remeasure published for the search viewport anchor. Test-only. */
  transcriptContentHeightForTest(): number {
    return this.transcriptContentHeight
  }

  /** The plan inspection's owner turn, but ONLY when collapsed Focus actually
   * hides the located card: the ONE-SHOT presentation opens the Thought root
   * the same way a search navigation does (the plan's card may live inside a
   * collapsed Thought, and the row proof needs it materialized). */
  private planInspectionTurn(): number | undefined {
    const message = this.planInspection?.message
    if (message === undefined) return undefined
    if (!isFocusDisplayPreset(this.displayState.preset)) return undefined
    const turn = focusProjectionTurnOf(message)
    if (turn === undefined) return undefined
    if (!this.transcriptSearch.focusRootHidesSearchTarget(message)) return undefined
    return turn
  }

  /** Whether the CURRENT search target owns this message (effective reveal).
   * A long-user reveal is admitted only for the HOST bubble that actually
   * compacts at the current width and still offers an expand affordance; the
   * Host-ownership decision is LATCHED at navigation time (see
   * {@link setTranscriptSearchTarget}). */
  private forcesMessageExpandedTemporarily(message: TranscriptMessage): boolean {
    // The ONE-SHOT plan inspection (FR7 A4) opens its located card for the
    // reading step: an explicit user collapse of THAT card wins over the
    // inspection lease (the lease never fights the user's own disclosure).
    if (this.planInspection?.message === message) {
      return this.expandedOverride.get(message) !== false
    }
    return this.transcriptSearch.searchForcesMessageExpanded(message)
  }

  /** Whether a temporary request (the plan inspection or the search
   * navigation) forces this sub-call open. Each request consults ONLY its own
   * suppression record. */
  private forcesSubCallExpandedTemporarily(subCallId: string): boolean {
    // The plan inspection's located PTC child (the plan body lives inside the
    // nested card) is opened for the reading step; an explicit user collapse
    // of that child revokes the whole lease (see toggleSubCallExpanded), so no
    // plan-scoped suppression record is needed.
    if (this.planInspection?.subCallId === subCallId) return true
    return this.transcriptSearch.searchForcesSubCall(subCallId)
  }

  /** Whether the CURRENT rendered presentation of one user message is the
   * HOST long-user bubble — the registry's own ownership signal (`rendererId`
   * is unset only when no extension renderer produced the view). An extension
   * renderer that owns `kind: 'user'` presents the message itself (its
   * snapshot carries no `expanded` state and the Host renders no compact
   * marker), so the Host long-user disclosure state must neither be written
   * nor counted for it — an invisible override would otherwise consume the
   * next Ctrl+O.
   *
   * The registry batches its invalidation, so a just-registered/unloaded
   * renderer is not reflected in the cached entry until the deferred rebuild.
   * When the entry's `rendererRevision` is stale, reconcile synchronously
   * through the normal build path and trust only an entry whose selection
   * revision is CURRENT — deciding on a stale one would write a Host override
   * that a plugin then mounts over (or skip the reveal a returning Host bubble
   * legitimately needs). Because a renderer may itself mutate the registry
   * re-entrantly inside `render()`, one reconcile can still leave a stale
   * entry: keep reconciling until stable, bounded so a pathological renderer
   * cannot stall the surface. If the bound is reached with the entry still
   * stale, fail CLOSED (report not-Host-owned) rather than trust an entry whose
   * revision is not current — the next ordinary rebuild reconciles again. */
  private isHostUserDisclosure(message: TranscriptMessage): boolean {
    let entry = this.messageComponents.get(message)
    if (entry === undefined) return false
    const registry = this.renderers
    if (registry === undefined) return entry.rendererId === undefined
    for (let attempt = 0; ; attempt += 1) {
      if (entry.rendererRevision === registry.revisionOf()) break
      if (attempt >= RENDERER_RECONCILE_ATTEMPTS) return false
      this.componentForMessage(message, this.expandBoundary(), this.transcriptRenderWidth(), this.userExpandBoundary())
      entry = this.messageComponents.get(message)
      if (entry === undefined) return false
    }
    return entry.rendererId === undefined
  }

  private localShellEntryInCurrentWindow(entry: LocalShellEntry): boolean {
    if (this.viewerMode !== undefined || !this.localShellEntryBelongsToCurrentSubject(entry)
      || entry.placement.target === 'deferred-to-latest') return false
    if (entry.placement.target === 'beginning') return this.transcriptViewport.beginningAnchorVisibleInCurrentWindow()
    if (entry.placement.anchor !== undefined && this.messages.includes(entry.placement.anchor)) return true
    return entry.placement.turn !== undefined
      && this.messages.some(message => 'turn' in message && message.turn === entry.placement.turn)
  }

  /** Side local-shell cards belong only to their exact Side; Main cards carry
   *  no sideSessionId. The displayed subject alone decides which card set may
   *  materialize. */
  private localShellEntryBelongsToCurrentSubject(entry: LocalShellEntry): boolean {
    const entrySide = entry.placement.sideSessionId
    return this.sideMode !== undefined
      ? entrySide === this.sideMode.sideSessionId
      : entrySide === undefined
  }

  private collapseAllFullscreenFocusRoots(): void {
    this.transcriptDisclosure.collapseAllFullscreenFocusRoots()
  }



  /** The mounted view's content height. Every fullscreen viewport pass measures
   * through here so the test-only `fullRenders` counter observes a real render
   * (perf plan S1 §4.1). */
  private renderedTranscriptContentHeight(width: number): number {
    this.transcriptSearch.recordFullRender()
    return this.messagesView.render(width).length
  }

  enterFocusViewerScope(): void {
    this.transcriptDisclosure.enterFocusViewerScope()
  }

  exitFocusViewerScope(): void {
    this.transcriptDisclosure.exitFocusViewerScope()
  }

  discardFocusViewerScope(): void {
    this.transcriptDisclosure.discardFocusViewerScope()
  }



  /** The Focus projection over the current transcript (identity = the raw
   * messages when Focus is off — plan §12.1). */
  /** The effective expanded-turn set for the Focus projection: manual
   * disclosures PLUS the regular Ctrl+O derived recent turns (keyboard
   * master — never written into focusExpandedTurns, so switching to
   * fullscreen does not inherit the keyboard full-reveal). */
  private focusProjectionExpandedTurns(): ReadonlySet<number> {
    const base = this.focusProjectionExpandedTurnsBase()
    const targetTurn = this.transcriptSearch.searchTargetTurn()
    const planTurn = this.planInspectionTurn()
    const reveal = targetTurn ?? planTurn
    if (reveal === undefined) return base
    const union = new Set(base)
    union.add(reveal)
    if (targetTurn !== undefined && planTurn !== undefined) union.add(planTurn)
    return union
  }

  /** The user-owned Focus expansion projection (no search target): manual
   * disclosures PLUS the regular Ctrl+O derived recent turns. */
  private focusProjectionExpandedTurnsBase(): ReadonlySet<number> {
    if (!isFocusDisplayPreset(this.displayState.preset) || this.fullscreen !== undefined || !this.transcriptDisclosure.isTranscriptDetailExpanded()) {
      return this.transcriptDisclosure.focusExpandedTurns()
    }
    const boundary = this.expandBoundary()
    if (!Number.isFinite(boundary) || this.transcriptDisclosure.focusExpandedTurns().size === 0) {
      if (!Number.isFinite(boundary)) return this.transcriptDisclosure.focusExpandedTurns()
      const derived = new Set<number>()
      for (const message of this.messages) {
        const turn = transcriptTurnOf(message)
        if (turn !== undefined && turn >= boundary) derived.add(turn)
      }
      return derived
    }
    const union = new Set(this.transcriptDisclosure.focusExpandedTurns())
    for (const message of this.messages) {
      const turn = transcriptTurnOf(message)
      if (turn !== undefined && turn >= boundary) union.add(turn)
    }
    return union
  }

  /**
   * The presentation projection over the current transcript window. The
   * semantic segmentation is owned once by
   * {@link projectTranscriptStructure} (`tui/transcript/structure.ts`); this entry
   * selects the materialization from the {@link displayPolicyFor} layers:
   * Compact (turnLayer open + Process collapsed) renders Work cards, Focus
   * (focusBehavior) runs the Focus turn projection and substitutes the canonical
   * cluster identity, and Full (turnLayer open + Process expanded) emits the
   * structure with Work flat. Ambient Context clustering applies to EVERY preset.
   */
  private projectedBlocks(projectionExpanded: ReadonlySet<number>): TranscriptRenderBlock[] {
    const preset = this.displayState.preset
    const policy = displayPolicyFor(preset)
    // The capability decides whether a collapsed Work/cluster header may be
    // rendered at all: a surface with no operable action presents those rows
    // flat (never a dead header).
    const workHeader = this.transcriptDisclosureActionAvailable()
    // Regular Focus full-reveals the Work nested in an effectively expanded
    // root (manual or recent-bulk — never a search-only root, whose reveal
    // targets one container).
    const regularFocusRootTurns = this.fullscreen === undefined && policy.focusBehavior
      ? this.focusProjectionExpandedTurnsBase()
      : undefined
    const workOwners = this.effectiveWorkDisclosureOwners(regularFocusRootTurns)
    this.openWorkOwners = workOwners
    if (policy.turnLayer === 'open' && policy.processLayer === 'collapsed') {
      const resolution = this.transcriptSearch.buildRevealResolution(projectionExpanded)
      const expandedClusters = new Set(this.effectiveExpandedClusterOwners())
      const expandedWorkOwners = new Set(workOwners)
      applyRevealOwners(resolution.unionPath, expandedWorkOwners, expandedClusters)
      const blocks: TranscriptRenderBlock[] = [
        ...projectCompact(this.messages, {
          expandedWorkOwners,
          expandedClusters,
          forcedExpanded: new Set(),
          clusterHeader: !this.contextClusterDefaultExpanded(),
          workHeader,
        }),
      ]
      this.publishProjectionFacts(blocks, false)
      return blocks
    }
    // One canonical segmentation per projection. Full materializes it directly
    // (Work flat, the shared cluster presentation); Focus reorders/hoists rows,
    // so it consumes the same canonical cluster identity in Focus-projected
    // order through the projection-aware substitution helper.
    const structure = projectTranscriptStructure(this.messages)
    if (policy.focusBehavior) {
      const blocks = projectFocus(this.messages, this.transcriptProjection.turnActivities, projectionExpanded, true)
      // The ACTUAL materialized Work headers are known before any temporary
      // reveal is applied. Resolve both current requests from this one set, so
      // neither the projection nor a per-container lookup can re-project the
      // window.
      const materializedWorkOwners = new Set<TranscriptMessage>()
      for (const block of blocks) if (block.kind === 'work') materializedWorkOwners.add(block.span.owner)
      const resolution = this.transcriptSearch.buildRevealResolution(projectionExpanded, materializedWorkOwners)
      const expandedClusters = new Set(this.effectiveExpandedClusterOwners())
      const expandedWorkOwners = new Set(workOwners)
      applyRevealOwners(resolution.unionPath, expandedWorkOwners, expandedClusters)
      const substituted = this.applyContextClusters(blocks, clusterByMemberOf(structure))
      const final = this.materializeFocusWork(substituted)
      this.publishProjectionFacts(final, true)
      return final
    }
    const resolution = this.transcriptSearch.buildRevealResolution(projectionExpanded)
    const final = this.materializeTranscriptStructure(structure)
    this.publishProjectionFacts(final, false)
    return final
  }

  /**
   * Publish the CURRENT projection's call-local disclosure facts from the final
   * blocks, ONCE per projection (never per card). The block's own
   * `containerPath` is the ancestry authority: a row with no path is an
   * independent raw card; a row with `[focus-root]` is root-owned; a row with a
   * Work node is a Work member. A nested emitted row does not become an
   * independent row merely because it is visible.
   */
  private publishProjectionFacts(
    blocks: readonly TranscriptRenderBlock[],
    focusBehavior: boolean,
  ): void {
    const openRunMembers = new Set<TranscriptMessage>()
    for (const block of blocks) {
      if (block.kind === 'work' && this.workSpanExpanded(block.span)) {
        for (const member of block.span.members) openRunMembers.add(member)
      }
    }
    this.openWorkRunMembers = openRunMembers
    if (!focusBehavior) {
      this.focusProjectionFacts = undefined
      return
    }
    const messages = new Set<TranscriptMessage>()
    const independent = new Set<TranscriptMessage>()
    const rootOwned = new Set<TranscriptMessage>()
    const workOwnerByMessage = new Map<TranscriptMessage, TranscriptMessage>()
    const rootTurnByMessage = new Map<TranscriptMessage, number>()
    const workOwners = new Set<TranscriptMessage>()
    for (const block of blocks) {
      if (block.kind === 'work') {
        workOwners.add(block.span.owner)
        continue
      }
      if (block.kind !== 'message') continue
      messages.add(block.message)
      if (block.containerPath === undefined) {
        independent.add(block.message)
        continue
      }
      let workOwner: TranscriptMessage | undefined
      let rootTurn: number | undefined
      for (const owner of block.containerPath) {
        if (owner.kind === 'work') workOwner = owner.owner
        else if (owner.kind === 'focus-root') rootTurn = owner.turn
      }
      if (rootTurn !== undefined) rootTurnByMessage.set(block.message, rootTurn)
      if (workOwner !== undefined) workOwnerByMessage.set(block.message, workOwner)
      else if (rootTurn !== undefined) rootOwned.add(block.message)
    }
    this.focusProjectionFacts = {
      messages,
      independent,
      rootOwned,
      workOwnerByMessage,
      rootTurnByMessage,
      workOwners,
    }
  }

  /**
   * Materialize every canonical Work span the expanded Focus projection emitted
   * as a nested container: the Work header block always renders, and its member
   * rows render only while the Work is effectively open. Members carry the
   * outer-to-inner ancestry `[focus-root, work]` so the direct-row and
   * blank-row rules resolve the NEAREST owner without geometry guessing.
   * When the surface has NO operable disclosure action the span fails open
   * (members flat with a `[focus-root]` ancestry) exactly like the Compact
   * fail-open path — never a collapsed Work header nobody can open.
   */
  private materializeFocusWork(blocks: readonly TranscriptRenderBlock[]): TranscriptRenderBlock[] {
    const out: TranscriptRenderBlock[] = []
    const workHeader = this.transcriptDisclosureActionAvailable()
    for (const block of blocks) {
      if (block.kind !== 'work' || !('focusOwnerTurn' in block) || block.focusOwnerTurn === undefined) {
        out.push(block)
        continue
      }
      if (!workHeader) {
        const focusPath: TranscriptContainerPath = [{ kind: 'focus-root', turn: block.focusOwnerTurn }]
        for (const part of block.span.parts) {
          if (part.kind === 'message') {
            out.push({ kind: 'message', message: part.message, containerPath: focusPath })
          } else {
            // No operable cluster owner on this surface: the nested cluster
            // fails open flat inside the Thought.
            for (const member of part.cluster.members) {
              out.push({ kind: 'message', message: member, containerPath: focusPath })
            }
          }
        }
        continue
      }
      const containerPath: TranscriptContainerPath = [
        { kind: 'focus-root', turn: block.focusOwnerTurn },
        { kind: 'work', owner: block.span.owner },
      ]
      out.push({ kind: 'work', span: block.span, containerPath })
      if (!this.workSpanExpanded(block.span)) continue
      for (const part of block.span.parts) {
        if (part.kind === 'message') {
          out.push({ kind: 'message', message: part.message, containerPath })
        } else {
          out.push(...this.materializeContextCluster(part.cluster, containerPath))
        }
      }
    }
    return out
  }

  /** The Work owners effectively OPEN in the current projection: manual
   * owners, the regular master's recent-turn bulk, and (regular Focus) the Work
   * nested in an effectively expanded Thought root. The temporary search reveal
   * is layered by {@link workSpanExpanded}. */
  private effectiveWorkDisclosureOwners(
    regularFocusRootTurns: ReadonlySet<number> | undefined,
  ): ReadonlySet<TranscriptMessage> {
    const owners = new Set<TranscriptMessage>()
    const bulk = this.fullscreen === undefined && this.transcriptDisclosure.isTranscriptDetailExpanded()
    const boundary = bulk ? this.expandBoundary() : Number.POSITIVE_INFINITY
    for (const span of this.canonicalStructureIndex().workSpans) {
      if (this.transcriptDisclosure.expandedWorkOwners().has(span.owner)
        || (bulk && span.turn >= boundary)
        || regularFocusRootTurns?.has(span.turn) === true) {
        owners.add(span.owner)
      }
    }
    return owners
  }

  /** The plan inspection target, unless the user explicitly collapsed it. */
  private planRevealTarget(): TranscriptMessage | undefined {
    const target = this.planInspection?.message
    if (target === undefined || this.expandedOverride.get(target) === false) return undefined
    return target
  }

  /** Whether the current surface materializes Work as a container at all. */
  private workIsContainerForCurrentPreset(): boolean {
    const policy = displayPolicyFor(this.displayState.preset)
    return this.transcriptDisclosureActionAvailable()
      && (policy.focusBehavior || (policy.turnLayer === 'open' && policy.processLayer === 'collapsed'))
  }

  /** The Work owners the ACTUAL expanded-root Focus projection emitted as
   * headers. Used only when an explicit action has no current projection facts
   * to reuse; a raw row or fail-open region contributes no owner. */
  private focusMaterializedWorkOwners(projectionExpanded: ReadonlySet<number>): ReadonlySet<TranscriptMessage> {
    const owners = new Set<TranscriptMessage>()
    for (const block of projectFocus(this.messages, this.transcriptProjection.turnActivities, projectionExpanded, true)) {
      if (block.kind === 'work') owners.add(block.span.owner)
    }
    return owners
  }

  /** The ONE-SHOT plan inspection's own reveal path. */
  private planRevealPathOwners(): SearchRevealPath | undefined {
    return this.transcriptSearch.currentRevealResolution().planPath
  }

  private planRevealsWork(owner: TranscriptMessage): boolean {
    return this.planRevealPathOwners()?.some(node => node.kind === 'work' && node.owner === owner) === true
  }

  private planRevealsCluster(owner: TranscriptMessage): boolean {
    return this.planRevealPathOwners()?.some(node => node.kind === 'context-cluster' && node.owner === owner) === true
  }

  private temporaryRevealOwner(): SearchRevealPath | undefined {
    return this.transcriptSearch.currentRevealResolution().unionPath
  }

  /** Whether one Work span is opened ONLY by the granted search reveal. */
  private workSpanTemporarilyRevealed(span: TranscriptWorkSpan): boolean {
    return this.temporaryRevealOwner()?.some(owner => owner.kind === 'work' && owner.owner === span.owner) === true
  }

  /** Whether one ambient cluster is opened ONLY by the granted search reveal. */
  private clusterTemporarilyRevealed(cluster: ContextCluster): boolean {
    return this.temporaryRevealOwner()
      ?.some(owner => owner.kind === 'context-cluster' && owner.owner === cluster.owner) === true
  }

  /** Whether one ambient cluster is open: a manual disclosure, the regular
   * master's recent-turn bulk, a granted search reveal whose target is one of
   * its members, or the flat presentation default used where no cluster owner
   * is operable. */
  private contextClusterExpanded(cluster: ContextCluster): boolean {
    return this.transcriptDisclosure.expandedContextClusterOwners().has(cluster.owner)
      || this.clusterTemporarilyRevealed(cluster)
      || this.regularBulkOwnsTurn(cluster.turn)
      || this.contextClusterDefaultExpanded()
  }

  /** The manual + regular-bulk cluster expansion set the projection consumes
   * (the search reveal is applied separately). Flat surfaces emit no header at
   * all, so this set is irrelevant there. */
  private effectiveExpandedClusterOwners(): ReadonlySet<TranscriptMessage> {
    const owners = new Set(this.transcriptDisclosure.expandedContextClusterOwners())
    if (this.contextClusterDefaultExpanded()) return owners
    for (const cluster of new Set(this.canonicalStructureIndex().clusterByMember.values())) {
      if (this.regularBulkOwnsTurn(cluster.turn)) owners.add(cluster.owner)
    }
    return owners
  }

  /**
   * Materialize the canonical structure with Work FLAT and the shared cluster
   * presentation. Full uses this directly: the canonical segmentation exists
   * (Work boundaries are known), but Full's default Process disclosure is
   * expanded, so a span emits its raw members with no Work chrome.
   */
  private materializeTranscriptStructure(structure: readonly TranscriptStructureBlock[]): TranscriptRenderBlock[] {
    const out: TranscriptRenderBlock[] = []
    for (const block of structure) {
      if (block.kind === 'message') {
        out.push({ kind: 'message', message: block.message })
      } else if (block.kind === 'work') {
        // Full keeps Work FLAT but preserves a carried snapshot-only Context
        // cluster as the same shared cluster presentation every other preset
        // uses. The rows are never reordered or deduplicated.
        for (const part of block.span.parts) {
          if (part.kind === 'message') {
            out.push({ kind: 'message', message: part.message })
          } else {
            out.push(...this.materializeContextCluster(part.cluster))
          }
        }
      } else {
        out.push(...this.materializeContextCluster(block.cluster))
      }
    }
    return out
  }

  /**
   * Present one canonical ambient cluster by surface capability: a FLAT
   * member sequence where the surface has no operable cluster owner, otherwise
   * the header block plus its members when open. Full, Focus and a nested
   * Work cluster consume this, so cluster presentation is never re-derived per
   * preset. `ancestorPath` carries the semantic ancestry of a NESTED cluster
   * (for example `[focus-root, work]`); the top-level paths stay unchanged.
   */
  private materializeContextCluster(
    cluster: ContextCluster,
    ancestorPath: TranscriptContainerPath = [],
  ): TranscriptRenderBlock[] {
    const containerPath: TranscriptContainerPath = [...ancestorPath, { kind: 'context-cluster', owner: cluster.owner }]
    if (this.contextClusterDefaultExpanded()) {
      return cluster.members.map(member => ({ kind: 'message', message: member, containerPath }) as TranscriptRenderBlock)
    }
    const expanded = this.contextClusterExpanded(cluster)
    const out: TranscriptRenderBlock[] = [{ kind: 'context-cluster', cluster, expanded, containerPath }]
    if (expanded) for (const member of cluster.members) out.push({ kind: 'message', message: member, containerPath })
    return out
  }

  /**
   * Substitute canonical ambient Context clusters into an already projected
   * block list (Focus). The cluster header replaces its owner's row; an open
   * cluster re-emits EVERY member as an ordinary Context row (the existing
   * message renderer owns each), and a closed cluster drops its non-owner
   * members. Membership comes from the canonical structure's
   * `byMember` identity — never a re-clustering of the Focus-reordered
   * sequence — so a hidden Process row can never merge two Context rows
   * (plan §11/§19.1/§26.2).
   */
  private applyContextClusters(
    blocks: readonly TranscriptRenderBlock[],
    canonicalByMember: ReadonlyMap<TranscriptMessage, ContextCluster>,
  ): TranscriptRenderBlock[] {
    if (canonicalByMember.size === 0) return [...blocks]
    const out: TranscriptRenderBlock[] = []
    for (const block of blocks) {
      const message = block.kind === 'message' ? block.message : undefined
      const cluster = message === undefined ? undefined : canonicalByMember.get(message)
      if (cluster === undefined) {
        out.push(block)
        continue
      }
      if (message !== cluster.owner) continue
      out.push(...this.materializeContextCluster(cluster))
    }
    return out
  }

  /** The live Preparing snapshot for one Focus turn, kept in model order. */
  private streamingToolPreviewsForTurn(turn: number): StreamingToolPreview[] {
    return this.streamingToolPreviews
      .filter(preview => preview.turn === turn)
      .sort((left, right) => left.index - right.index || left.step - right.step || left.callId.localeCompare(right.callId))
  }

  /** Find the presentation insertion point for one expanded Thought. The
   * live preview is the NEWEST turn event, so it lands after every durable row
   * of the turn — including a trailing persistent fence such as a settled
   * surfaced-interaction card or a turnless command boundary (the same boundary
   * the Compact projection uses, so a live call never jumps back before it).
   * projectFocus appends the held-back final assistant LAST, so the preview
   * goes immediately before it; otherwise the pending run belongs at the
   * transcript tail, after any trailing turnless boundary rows. A turn without
   * a projected activity is ignored rather than attaching a preview to an
   * unrelated Thought. */
  private focusPreparingInsertionIndex(
    blocks: readonly TranscriptRenderBlock[],
    turn: number,
    heldBackFinal: TranscriptMessage | undefined,
  ): number | undefined {
    let activityIndex = -1
    let lastTurnIndex = -1
    let lastTurnIsHeldBackFinal = false
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index]!
      if (block.kind === 'activity') {
        if (block.activity.turn === turn) {
          activityIndex = index
          lastTurnIndex = index
          lastTurnIsHeldBackFinal = false
        }
        continue
      }
      if (block.kind === 'streaming-tool-previews') continue
      if (block.kind === 'pending-tail') continue
      if (block.kind === 'inherited-history-fold') continue
      if (block.kind === 'work') {
        // A collapsed nested Work is still a durable turn row: its members are
        // inside the header block, not separate blocks.
        if (block.span.turn === turn) {
          lastTurnIndex = index
          lastTurnIsHeldBackFinal = false
        }
        continue
      }
      if (block.kind === 'context-cluster') {
        // A fullscreen mid-turn ambient cluster is a durable persistent fence:
        // the live call belongs AFTER it, exactly like a settled interaction
        // card. (On the regular surface the same rows are flat messages and
        // are counted below.)
        if (block.cluster.turn === turn) {
          lastTurnIndex = index
          lastTurnIsHeldBackFinal = false
        }
        continue
      }
      if (!('turn' in block.message) || block.message.turn !== turn) continue
      lastTurnIndex = index
      // Final identity, never "an assistant without containerPath": a raw
      // fail-open/intermediate Assistant is NOT the held-back final.
      lastTurnIsHeldBackFinal = heldBackFinal !== undefined && block.message === heldBackFinal
    }
    if (activityIndex === -1) return undefined
    // The held-back final assistant is the LAST row projectFocus emits for the
    // turn; insert before it.
    if (lastTurnIsHeldBackFinal) return lastTurnIndex
    // A pending run starts after every boundary that closed the previous run.
    // In a live window this turn is the last one, so the transcript tail is the
    // correct place (a turnless command/summary after the Work is a boundary,
    // not a later turn). If the projection still carries a LATER turn, keep the
    // preview next to its own turn instead.
    const last = blocks.at(-1)
    const trailingTurn = last === undefined ? undefined : focusLiveTurnOf(last)
    if (trailingTurn === undefined || trailingTurn === turn) return blocks.length
    // A later OPEN turn keeps the preview next to its own turn. An independent
    // trailing boundary of a COMPLETED/replay turn is a hard fence: fail open
    // standalone AFTER it (the same placement TSP derives), never before it.
    return this.transcriptProjection.turnActivities.get(trailingTurn)?.completed === false ? lastTurnIndex + 1 : blocks.length
  }

  /** Interleave Client-local cards only after canonical Work/Focus projection. */
  private interleaveLocalShellCards(blocks: TranscriptRenderBlock[]): void {
    if (this.viewerMode !== undefined) return
    const entries = this.localMessages
      .filter(entry => this.localShellEntryBelongsToCurrentSubject(entry))
      .sort((left, right) => left.acceptedOrder - right.acceptedOrder)
    const latestSource = (): TranscriptMessage | undefined => {
      for (let index = this.messages.length - 1; index >= 0; index -= 1) {
        const candidate = this.messages[index]!
        if (candidate.kind !== 'summary') return candidate
      }
      return undefined
    }
    const blockTurn = (block: TranscriptRenderBlock): number | undefined => {
      if (block.kind === 'message') return 'turn' in block.message ? block.message.turn : undefined
      if (block.kind === 'activity') return block.activity.turn
      if (block.kind === 'work') return block.span.turn
      if (block.kind === 'context-cluster') return block.cluster.turn
      if (block.kind === 'streaming-tool-previews') return block.turn
      return undefined
    }
    const finalAssistant = (turn: number): TranscriptMessage | undefined => {
      const group = this.messages.filter(message => 'turn' in message && message.turn === turn)
      return eligibleFinalAssistant(this.transcriptProjection.turnActivities.get(turn), group)?.message
    }
    const insertAfterExistingCards = (index: number, entry: LocalShellEntry): number => {
      let next = index
      // The same insertion boundary can be shared by several cards whose
      // captured anchors were folded into ONE Work/Thought carrier. Accepted
      // order is the only tie-break: a later card always inserts after every
      // earlier local card already present at this boundary.
      while (next < blocks.length) {
        const block = blocks[next]!
        if (block.kind !== 'message') break
        const previous = entries.find(candidate => candidate.message === block.message)
        if (previous === undefined || previous.acceptedOrder >= entry.acceptedOrder) break
        next += 1
      }
      return next
    }

    for (const entry of entries) {
      if (entry.placement.target === 'deferred-to-latest') {
        if (this.transcriptWindow?.mode === 'history') continue
        const anchor = latestSource()
        entry.placement = {
          anchor,
          turn: anchor !== undefined && 'turn' in anchor ? anchor.turn : undefined,
          target: anchor === undefined ? 'beginning' : 'anchored',
          ...(entry.placement.sideSessionId === undefined ? {} : { sideSessionId: entry.placement.sideSessionId }),
        }
      }

      const { anchor, turn } = entry.placement
      let insertionIndex: number | undefined
      if (anchor !== undefined) {
        const exact = blocks.findIndex(block => block.kind === 'message' && block.message === anchor)
        if (exact >= 0) {
          insertionIndex = exact + 1
        } else {
          const carrier = blocks.findIndex(block =>
            block.kind === 'work' && block.span.members.includes(anchor)
            || block.kind === 'context-cluster' && block.cluster.members.includes(anchor),
          )
          if (carrier >= 0) insertionIndex = carrier + 1
        }
      }

      let finalIndex = -1
      if (turn !== undefined) {
        const final = finalAssistant(turn)
        if (final !== undefined) finalIndex = blocks.findIndex(block => block.kind === 'message' && block.message === final)
      }
      if (turn !== undefined && isFocusDisplayPreset(this.displayState.preset)) {
        if (insertionIndex === undefined) {
          const anchorIndex = anchor === undefined ? -1 : this.messages.indexOf(anchor)
          let activityIndex = -1
          for (let index = 0; index < blocks.length; index += 1) {
            const block = blocks[index]!
            if (block.kind !== 'activity' || block.activity.turn !== turn) continue
            const ownerIndex = this.messages.indexOf(block.owner)
            if (anchorIndex < 0 || ownerIndex <= anchorIndex) activityIndex = index
          }
          if (activityIndex >= 0) insertionIndex = activityIndex + 1
          else if (finalIndex >= 0) insertionIndex = finalIndex
        }
      }

      if (insertionIndex === undefined && turn !== undefined) {
        if (!this.messages.some(message => 'turn' in message && message.turn === turn)) continue
        let lastTurnBlock = -1
        for (let index = 0; index < blocks.length; index += 1) {
          if (blockTurn(blocks[index]!) !== turn) continue
          if (finalIndex >= 0 && index >= finalIndex) continue
          lastTurnBlock = index
        }
        if (lastTurnBlock >= 0) insertionIndex = lastTurnBlock + 1
        else if (finalIndex >= 0) insertionIndex = finalIndex
      }

      if (insertionIndex === undefined && entry.placement.target === 'beginning') {
        // A `beginning` card is bound to the window that actually starts at
        // the Session's first turn. A mid/old history page or a later latest
        // window may still have older turns outside it, so the card must not
        // drift to the top of every page.
        if (!this.transcriptViewport.beginningAnchorVisibleInCurrentWindow()) continue
        const summaryIndex = blocks.findIndex(block => block.kind === 'message' && block.message.kind === 'summary')
        insertionIndex = summaryIndex === 0 ? 1 : 0
      }
      if (insertionIndex === undefined) continue
      insertionIndex = insertAfterExistingCards(insertionIndex, entry)
      blocks.splice(insertionIndex, 0, { kind: 'message', message: entry.message })
    }
  }

  private transcriptBlocks(projectionExpanded: ReadonlySet<number>): TranscriptRenderBlock[] {
    return this.transcriptProjection.transcriptBlocks(projectionExpanded)
  }



  /** Whether one Work span is effectively open in the current projection: it
   * belongs to {@link openWorkOwners} (manual disclosure, the regular master's
   * recent-turn bulk, or a regular Focus root full-reveal) or to the granted
   * search reveal whose target is one of its members. */
  private workSpanExpanded(span: TranscriptWorkSpan): boolean {
    return this.openWorkOwners.has(span.owner) || this.workSpanTemporarilyRevealed(span)
  }

  /** Whether one turn's contiguous Process run is still OPEN at the transcript
   * tail: the canonical structure's TRAILING block is a Work span of that turn.
   * Any later standalone row is a hard boundary even when it carries no `turn`
   * (a turnless `kind:'command'`, a window summary, a Context row): the live
   * call then starts a NEW pending run rather than jumping back into the old
   * Activity. A foldable Context row carried by the span keeps the run open
   * because it is inside the same trailing Work, not a following block. ONLY an
   * open run may absorb a live Preparing call. */
  private workRunOpenForTurn(turn: number): boolean {
    const last = this.canonicalStructureIndex().structure.at(-1)
    return last?.kind === 'work' && last.span.turn === turn
  }

  /**
   * The single Work-aware live-Preparing pass, used by every presentation that
   * materializes Work as a container (Compact and expanded Focus, plan §23).
   * The ownership decision is read from THIS projection's already-projected
   * spans plus the raw transcript tail, so the collapsed (Tool slot) and
   * expanded (member insertion) representations can never drift onto different
   * chronology snapshots.
   *
   * In Compact a `pending-run` call is appended at the transcript tail; in
   * expanded Focus it is placed in the owning turn's process tail, before the
   * held-back final, and turns whose Thought is collapsed are skipped entirely
   * (their header summarises the live call). A pending-run has no canonical
   * Work owner yet, so both placements render fail-open as ordinary live
   * Preparing rows; only a `trailing-run` call enters real Activity
   * presentation (the collapsed Tool slot, or an inserted preview row after
   * the durable members).
   */
  private applyWorkPreparing(
    blocks: TranscriptRenderBlock[],
    focusExpandedTurns?: ReadonlySet<number>,
  ): void {
    if (this.streamingToolPreviews.length === 0) return
    const spans: TranscriptWorkSpan[] = []
    for (const block of blocks) {
      if (block.kind === 'work') spans.push(block.span)
    }
    const turns = [...new Set(this.streamingToolPreviews.map(preview => preview.turn))].sort((a, b) => a - b)
    // ONE projected raw-tail placement per pass: it does not depend on the
    // preview turn, and every preview group must not rescan the window.
    const liveTailPlacement = focusExpandedTurns === undefined
      ? undefined
      : focusLiveTailPlacement(this.messages, this.transcriptProjection.turnActivities)
    const heldBackFinalByTurn = focusExpandedTurns === undefined
      ? undefined
      : focusHeldBackFinalByTurn(this.messages, this.transcriptProjection.turnActivities)
    const liveTailRootTurn = liveTailPlacement === undefined || !('turn' in liveTailPlacement.rootOwner)
      ? undefined
      : liveTailPlacement.rootOwner.turn
    const pending: StreamingToolPreview[] = []
    for (const turn of turns) {
      const previews = this.streamingToolPreviewsForTurn(turn)
      if (previews.length === 0) continue
      // Focus attaches a live call only to its still-open logical Turn root. A
      // completed (or never-opened) Turn has NO valid owner: its stale preview
      // fails open as one standalone row instead of updating a historical root.
      if (focusExpandedTurns !== undefined && this.transcriptProjection.turnActivities.get(turn)?.completed !== false) {
        pending.push(...previews)
        continue
      }
      const owner = this.workPreparingOwner(turn, spans, focusExpandedTurns !== undefined, liveTailPlacement)
      if (owner.kind === 'pending-run') {
        // The previous run was closed by a Conversation / Context / Attention
        // boundary (or none exists yet): the call is a NEW Process run.
        if (focusExpandedTurns === undefined) {
          pending.push(...previews)
        } else if (focusExpandedTurns.has(turn)) {
          const insertion = this.focusPreparingInsertionIndex(blocks, turn, heldBackFinalByTurn?.get(turn))
          if (insertion !== undefined) {
            // §3.3: Focus ancestry only while this Turn's PRIMARY projected
            // region actually reaches the raw tail. A turn-less boundary, a
            // replay fence or a later fail-open region of the same Turn keeps
            // the live run standalone AFTER it; an exact trailing Work is
            // handled by the Work branch above, never re-adopted here.
            const containerPath = liveTailRootTurn === turn && liveTailPlacement?.workOwner === undefined
              ? [{ kind: 'focus-root' as const, turn }]
              : undefined
            blocks.splice(insertion, 0, {
              kind: 'streaming-tool-previews',
              turn,
              previews,
              ...(containerPath === undefined ? {} : { containerPath }),
            })
          } else {
            // Explicit §3.3 no-root fail-open: an expanded preview with no
            // projected Activity root renders once standalone, never dropped.
            pending.push(...previews)
          }
        } else if (!blocks.some(block => block.kind === 'activity' && block.activity.turn === turn)) {
          // A collapsed preview with no projected root cannot own the header
          // Action slot: fail open standalone instead of silently dropping it.
          pending.push(...previews)
        }
        continue
      }
      if (focusExpandedTurns !== undefined && !focusExpandedTurns.has(turn)) continue
      const span = owner.span
      const workIndex = blocks.findIndex(block => block.kind === 'work' && block.span.owner === span.owner)
      if (workIndex < 0) {
        pending.push(...previews)
        continue
      }
      const workBlock = blocks[workIndex]
      if (this.workSpanExpanded(span)) {
        // The open run renders the live call after its durable parts. A Work
        // can carry a nested Context-cluster HEADER block, so counting flat
        // members would overshoot; walk the blocks owned by this Work instead.
        const containerPath = workBlock?.kind === 'work' ? workBlock.containerPath : undefined
        let insertion = workIndex + 1
        while (insertion < blocks.length) {
          const candidate = blocks[insertion]!
          const candidatePath = 'containerPath' in candidate ? candidate.containerPath : undefined
          // Focus nests the Work under its Thought root, so match the Work
          // owner ANYWHERE in the ancestry — never assume it is the first node.
          if (candidatePath?.some(node => node.kind === 'work' && node.owner === span.owner) !== true) break
          insertion += 1
        }
        blocks.splice(insertion, 0, {
          kind: 'streaming-tool-previews',
          turn,
          previews,
          ...(containerPath === undefined ? {} : { containerPath }),
        })
        continue
      }
      // The collapsed run's Tool slot owns the live call (plan §36).
      const preparingSummary = compactPreparingSummary(previews)
      if (workBlock?.kind === 'work' && preparingSummary !== undefined) {
        blocks[workIndex] = { ...workBlock, preparingSummary }
      }
    }
    if (pending.length > 0) {
      blocks.push({ kind: 'streaming-tool-previews', previews: pending })
    }
  }

  /**
   * The Work owner of one live Preparing call, decided from the CURRENT
   * projection snapshot:
   * - the turn's trailing Process run must still be OPEN (the last turn-bearing
   *   raw message belongs to that turn and is Process-classified), and
   * - that run's projected span must be the last span of the turn.
   * Otherwise the call starts a NEW run (`pending-run`) and must never be drawn
   * back across the closed boundary.
   */
  private workPreparingOwner(
    turn: number,
    spans: readonly TranscriptWorkSpan[],
    focusMode: boolean,
    focusPlacement?: { readonly rootOwner: TranscriptMessage; readonly workOwner?: TranscriptMessage },
  ): WorkPreparingOwner {
    if (focusMode) {
      // Focus: the ACTUAL projected region tail decides. A later fail-open
      // region of the same Turn may end in a canonical Work the projection did
      // not materialize; that Work must never re-adopt the live call.
      if (focusPlacement === undefined) return { kind: 'pending-run' }
      const rootTurn = 'turn' in focusPlacement.rootOwner ? focusPlacement.rootOwner.turn : undefined
      if (rootTurn !== turn) return { kind: 'pending-run' }
      if (focusPlacement.workOwner === undefined) return { kind: 'pending-run' }
      const span = spans.find(candidate => candidate.owner === focusPlacement.workOwner && candidate.turn === turn)
      return span === undefined ? { kind: 'pending-run' } : { kind: 'trailing-run', span }
    }
    // Compact keeps its existing canonical-tail ownership rule.
    let trailing: TranscriptWorkSpan | undefined
    for (const span of spans) {
      if (span.turn === turn) trailing = span
    }
    if (trailing === undefined || !this.workRunOpenForTurn(turn)) return { kind: 'pending-run' }
    return { kind: 'trailing-run', span: trailing }
  }

  /** Render live Preparing rows with the formal tool identity, early summary
   * and exact UTF-8 argument bytes. The bounded scan prefix never reaches the
   * presentation layer. */
  private streamingToolPreviewComponent(
    previews: readonly StreamingToolPreview[],
    width: number,
  ): Component {
    const safeWidth = Math.max(1, Math.floor(width))
    const lines = previews.map(preview => {
      const name = preview.name ?? ''
      const head = `${iconPrefix(toolIconSemantic(name), this.iconStyle)}Preparing ${toolTitle(name)}`
      const summary = preview.summary === undefined
        ? ''
        : sanitizeDisplayText(relativizeToCwd(preview.summary, this.workspaceRoot)).replace(/\r\n|\r|\n/g, ' ')
      const tail = `... · ${formatBytes(preview.argumentBytes)}`
      const tailShown = truncateToWidth(tail, Math.min(safeWidth, visibleWidth(tail)), '…')
      let remaining = Math.max(0, safeWidth - visibleWidth(tailShown))
      const headShown = remaining === 0
        ? ''
        : remaining >= visibleWidth(head)
          ? head
          : truncateToWidth(head, remaining, '…')
      remaining = Math.max(0, remaining - visibleWidth(headShown))
      const summaryShown = summary === '' || remaining < 2
        ? ''
        : truncateToWidth(` ${summary}`, remaining, '…')
      return color.textDim(`${headShown}${summaryShown}${tailShown}`)
    })
    return new Text(lines.join('\n'), 0, 0, undefined, layoutSelectionRowsForText(lines.join('\n')))
  }

  private transcriptRenderWidth(): number {
    return this.transcriptProjection.transcriptRenderWidth()
  }



  /** The content signature of one Work card: everything the collapsed header
   * and previews render from. Member topology is compared separately (a
   * boundary change is structural); this only decides content refresh. The
   * effective Action signature AND the span timing are part of the
   * signature (post-F6 plan §9.4; addendum v2 §40): a nested
   * child starting/stopping, a corrected durable timing (a same-step
   * replacement with identical text), or a NEW synthetic Action (a
   * subagent/command/retry landing) must refresh the collapsed Activity
   * even when nothing else changes. `showPreview` is part of the signature
   * (the 2026-09-29 compact historical compaction plan §5.2B): the
   * latest → historical transition changes ONLY this flag while the span's
   * own summary stays identical, so without it the cached component would
   * keep rendering the stale Think/Action preview. All inputs stay bounded —
   * the Think text is the span's bounded tail and the Action signature is
   * the same one-line presentation the slot renders, never a raw payload
   * (post-F6 plan §20). Takes the ALREADY-SUMMARIZED span so one Activity
   * refresh walks its members exactly once. */
  /** The owning turn's boundary epoch for the Work cache signature: a turn
   *  completing (or gaining an end) changes what a still-open Activity can be,
   *  so a cached card must not survive it. */
  private workTurnEpoch(turn: number): string {
    const activity = this.transcriptProjection.turnActivities.get(turn)
    if (activity === undefined) return ''
    return `${activity.completed ? '1' : '0'}\u0000${activity.endedAt ?? ''}`
  }

  /** Resolve one block's live component without rendering it. */
  private componentForTranscriptBlock(
    block: TranscriptRenderBlock,
    projectionExpanded: ReadonlySet<number>,
    boundary: number,
    userBoundary: number,
    width: number,
  ): Component {
    if (block.kind === 'activity') {
      // One logical current Turn owns ONE collapsed Action slot; a settled
      // (or foreign/historical) root never receives a live Preparing summary.
      const livePreparing = isFocusDisplayPreset(this.displayState.preset)
        && !block.activity.completed
        && !projectionExpanded.has(block.activity.turn)
        ? compactPreparingSummary(this.streamingToolPreviewsForTurn(block.activity.turn))
        : undefined
      return this.transcriptProjection.focusActivityComponentFor(
        block.owner,
        block.activity,
        projectionExpanded.has(block.activity.turn),
        this.transcriptProjection.compactActionPresentationFor(block.action),
        block.actionStats,
        livePreparing,
      )
    }
    if (block.kind === 'work') {
      return this.transcriptProjection.compactWorkComponentFor(block.span, 'preparingSummary' in block ? block.preparingSummary : undefined)
    }
    if (block.kind === 'context-cluster') return this.transcriptProjection.contextClusterComponentFor(block.cluster, block.expanded)
    if (block.kind === 'streaming-tool-previews') {
      // Ownerless live Preparing evidence fails open: with no canonical
      // TranscriptWorkSpan there is no disclosure owner, so every preview —
      // pending-run or not — renders as an ordinary standalone row through
      // the ONE streaming preview renderer.
      return this.streamingToolPreviewComponent(block.previews, width)
    }
    if (block.kind === 'pending-tail') {
      return block.item.kind === 'user'
        ? this.pendingUserComponentFor(block.item.row)
        : this.pendingContextComponentFor(block.item.row)
    }
    if (block.kind === 'inherited-history-fold') {
      return this.inheritedHistoryFoldComponent(block, width)
    }
    return this.componentForMessage(block.message, boundary, width, userBoundary)
  }

  /** Render one projected transcript block. The same helper serves the
   * structural mount and the content-only refresh path. */
  private renderTranscriptBlock(
    block: TranscriptRenderBlock,
    projectionExpanded: ReadonlySet<number>,
    boundary: number,
    userBoundary: number,
    width: number,
    resolvedComponent?: Component,
  ): RenderedTranscriptBlock {
      const component = resolvedComponent ?? this.componentForTranscriptBlock(block, projectionExpanded, boundary, userBoundary, width)
      const rendered = component.render(width)
      let truncatedMarker = false
      let attachments: ReadonlyArray<TranscriptImageHit> = []
      let visuals: ReadonlyArray<TranscriptVisualHit> = []
      let deliverables: ReadonlyArray<TranscriptDeliverableHit> = []
      let actionCards: ReadonlyArray<TranscriptActionCardHit> = []
      let subCallHits: ReadonlyArray<{ top: number; height: number; subCallId: string }> | undefined
      let subCallRegions: Parameters<TranscriptSearchController['decorateBlock']>[4]
      let deliverableRegions: Parameters<TranscriptSearchController['decorateBlock']>[5]
      let workflowHits: ReadonlyArray<{ top: number; height: number; hit: WorkflowHit }> | undefined
      let userDisclosureHits: readonly UserDisclosureHit[] | undefined
      const containerPath = rowContainerPath(block)
      if (block.kind === 'pending-tail' && block.item.kind === 'user') {
        userDisclosureHits = this.userDisclosureHitsFor(component, {
          kind: 'pending',
          key: pendingUserDisclosureKey(block.item.row),
        })
      } else if (block.kind === 'message') {
        truncatedMarker = block.truncated === true
        attachments = this.transcriptProjection.attachmentHitsOf(component, width, block.message)
        visuals = this.visualHitsOf(block.message, width)
        deliverables = this.deliverableActionHitsOf(component, width, block.message)
        actionCards = this.actionCardsHost.actionCardActionHitsOf(component, width, block.message)
        if (isUserMessageDisclosureCandidate(block.message)) {
          userDisclosureHits = this.userDisclosureHitsFor(component, {
            kind: 'durable',
            message: block.message,
          })
        }
        const subCallInfo = this.transcriptProjection.subCallHitsByMessage.get(block.message)
        subCallHits = subCallInfo === undefined
          ? undefined
          : subCallInfo.hits.map(hit => ({ ...hit, top: hit.top + rendered.length - subCallInfo.total }))
        if (subCallInfo !== undefined) {
          const offset = rendered.length - subCallInfo.total
          subCallRegions = subCallInfo.regions.map(region => ({
            ...region,
            anchorRow: region.anchorRow + offset,
            rowStart: region.rowStart + offset,
            rowEnd: region.rowEnd + offset,
          }))
        }
        deliverableRegions = deliverableFieldRegionsOf(component, width, block.message)
        const workflowInfo = this.workflowHitsByMessage.get(block.message)
        workflowHits = workflowInfo === undefined
          ? undefined
          : workflowInfo.hits.map(hit => ({ ...hit, top: hit.top + rendered.length - workflowInfo.total }))
      }
      const { mountedComponent, searchSelection, searchSelector } =
        this.transcriptSearch.decorateBlock(block, component, rendered, width, subCallRegions, deliverableRegions)
      const componentVersion = block.kind === 'message'
        ? this.messageComponents.get(block.message)?.contentVersion
        : undefined
      return {
        block,
        component,
        ...(componentVersion === undefined ? {} : { componentVersion }),
        ...(mountedComponent === undefined ? {} : { mountedComponent }),
        rendered,
        ...(searchSelection === undefined ? {} : { searchSelection }),
        ...(searchSelector === undefined ? {} : { searchSelector }),
        truncatedMarker,
        attachments,
        visuals,
        deliverables,
        actionCards,
        ...(containerPath === undefined ? {} : { containerPath }),
        ...(subCallHits === undefined ? {} : { subCallHits }),
        ...(workflowHits === undefined ? {} : { workflowHits }),
        ...(userDisclosureHits === undefined ? {} : { userDisclosureHits }),
      }
  }

  /** Render every projected transcript block once for a structural rebuild. */
  private renderTranscriptBlocks(
    projectionExpanded: ReadonlySet<number>,
    width: number,
    blocks: readonly TranscriptRenderBlock[] = this.transcriptBlocks(projectionExpanded),
  ): RenderedTranscriptBlock[] {
    const boundary = this.expandBoundary()
    const userBoundary = this.userExpandBoundary()
    const rendered = blocks.map(block =>
      this.renderTranscriptBlock(block, projectionExpanded, boundary, userBoundary, width),
    )
    this.transcriptSearch.decorateCurrentOwnerHeader(rendered, width)
    return rendered
  }














  /**
   * The PAINTED action cells of an Assistant card's delivered-files tail
   * (Delivered files PR1): the component records the row/column spans of the
   * `Details` / `Browse all` verbs it ACTUALLY painted on its last
   * `render(width)`; this walker only adds the component's block-relative
   * offset (the prior children's painted heights).
   *
   * A card without a real pointer owner paints no verbs and therefore mints no
   * targets, and a stale width yields none (the component's own fence).
   */
  private deliverableActionHitsOf(
    component: Component,
    width: number,
    message: TranscriptMessage,
  ): ReadonlyArray<TranscriptDeliverableHit> {
    if (message.kind !== 'assistant' || message.deliverables === undefined || message.deliverables.length === 0) return []
    if (!(component instanceof Container)) return []
    const token = this.identityToken(message)
    let row = 0
    for (const child of component.children) {
      if (child instanceof DeliveredFilesComponent) {
        return child.paintedFileActionHits(width).map(hit => ({
          ...hit,
          row: row + hit.row,
          hitId: hit.action === 'details'
            ? `deliverable:details:${token}:${hit.fileIndex ?? 0}`
            : `deliverable:browse:${token}`,
        }))
      }
      row += child.render(width).length
    }
    return []
  }

  /** The visible long-user disclosure hit range of a long-user bubble
   * (durable or pending): the WHOLE bubble BODY is the local disclosure
   * surface in either state — a plain single click anywhere on a collapsed
   * bubble (head text, marker, or tail text) expands that one message, and a
   * plain single click anywhere on an expanded bubble collapses it (the
   * Claude-style local block toggle). The compact marker stays as the visual
   * affordance naming the behavior; it is not the only hit target. The
   * pending wrapper's status line (`steering…` / `sending…` / `waiting…`)
   * sits outside the hit range, and in fullscreen the message BODY is the
   * only hit target (the dedicated tail label was retired) while Ctrl+O
   * remains the keyboard owner in every surface. */
  private userDisclosureHitsFor(
    component: Component,
    target: UserDisclosureTarget,
  ): readonly UserDisclosureHit[] | undefined {
    const bubble = userDisclosureComponentOf(component)
    if (bubble === undefined) return undefined
    if (bubble.compactMarkerRow() !== undefined) {
      return [{ startRow: 0, endRow: bubble.disclosureBodyRowCount(), action: 'expand', target }]
    }
    if (this.fullscreen === undefined) return undefined
    if (!bubble.expandedBodyCollapsible()) return undefined
    return [{ startRow: 0, endRow: bubble.disclosureBodyRowCount(), action: 'collapse', target }]
  }

  /**
   * Re-measure an already-mounted transcript batch without touching component
   * lifecycle: the SAME `entry.component` instances are re-rendered at the
   * current width and the height-derived geometry (attachment ranges, sub-call
   * and workflow hit offsets) is re-derived. No projection, no
   * `componentForMessage`, no cache replacement, no new component batch.
   */
  private remeasureTranscriptBlocks(
    mounted: readonly RenderedTranscriptBlock[],
    width: number,
  ): RenderedTranscriptBlock[] {
    return mounted.map(entry => {
      const rendered = entry.component.render(width)
      if (entry.block.kind === 'pending-tail' && entry.block.item.kind === 'user') {
        const userDisclosureHits = this.userDisclosureHitsFor(entry.component, {
          kind: 'pending',
          key: pendingUserDisclosureKey(entry.block.item.row),
        })
        return {
          ...entry,
          rendered,
          ...(userDisclosureHits === undefined ? { userDisclosureHits: undefined } : { userDisclosureHits }),
        }
      }
      if (entry.block.kind !== 'message') {
        return { ...entry, rendered }
      }
      const attachments = this.transcriptProjection.attachmentHitsOf(entry.component, width, entry.block.message)
      const visuals = this.visualHitsOf(entry.block.message, width)
      const deliverables = this.deliverableActionHitsOf(entry.component, width, entry.block.message)
      const actionCards = this.actionCardsHost.actionCardActionHitsOf(entry.component, width, entry.block.message)
      const userDisclosureHits = isUserMessageDisclosureCandidate(entry.block.message)
        ? this.userDisclosureHitsFor(entry.component, {
            kind: 'durable',
            message: entry.block.message,
          })
        : undefined
      const subCallInfo = this.transcriptProjection.subCallHitsByMessage.get(entry.block.message)
      const subCallHits = subCallInfo === undefined
        ? undefined
        : subCallInfo.hits.map(hit => ({ ...hit, top: hit.top + rendered.length - subCallInfo.total }))
      const subCallRegions = subCallInfo === undefined
        ? undefined
        : subCallInfo.regions.map(region => ({
          ...region,
          anchorRow: region.anchorRow + (rendered.length - subCallInfo.total),
          rowStart: region.rowStart + (rendered.length - subCallInfo.total),
          rowEnd: region.rowEnd + (rendered.length - subCallInfo.total),
        }))
      const deliverableRegions = deliverableFieldRegionsOf(entry.component, width, entry.block.message)
      const workflowInfo = this.workflowHitsByMessage.get(entry.block.message)
      const workflowHits = workflowInfo === undefined
        ? undefined
        : workflowInfo.hits.map(hit => ({ ...hit, top: hit.top + rendered.length - workflowInfo.total }))
      const searchPresentation = this.transcriptSearch.blockSearchPresentation(
        entry.block, entry.component, rendered, width, subCallRegions, deliverableRegions,
      )
      const searchSelection = searchPresentation.selection
      return {
        ...entry,
        rendered,
        attachments,
        visuals,
        deliverables,
        actionCards,
        ...(searchSelection === undefined ? { searchSelection: undefined } : { searchSelection }),
        ...(searchPresentation.selector === undefined ? { searchSelector: undefined } : { searchSelector: searchPresentation.selector }),
        ...(subCallHits === undefined ? { subCallHits: undefined } : { subCallHits }),
        ...(workflowHits === undefined ? { workflowHits: undefined } : { workflowHits }),
        ...(userDisclosureHits === undefined ? { userDisclosureHits: undefined } : { userDisclosureHits }),
      }
    })
  }

  private focusLivePaddingFor(
    renderedBlocks: readonly RenderedTranscriptBlock[],
    projectionExpanded: ReadonlySet<number>,
    width: number,
  ): ReadonlyMap<number, number> {
    return this.transcriptViewport.focusLivePaddingFor(renderedBlocks, projectionExpanded, width)
  }




  /**
   * Set the agent-busy flag (pi parity): while busy, a single Esc stops
   * the current activity. The runner pushes it at turn/start, turn/end,
   * compaction/start and compaction/end boundaries.
   */
  setBusy(busy: boolean): void {
    this.busy = busy
    // The store notify re-renders the footer (the unified render path).
    this.projectActivity()
    // The extension surface snapshot reports the busy flag (the activity
    // phase is a projection of it) — keep it live.
    this.syncExtensionState()
  }

  /**
   * Advertise the compaction lifecycle phase: the working row (above the
   * editor border) shows "Compacting context…" while summarizing and
   * "Applying compacted context…" while the replacement commits, each
   * with an indeterminate progress bar driven by the indicator's own
   * frame tick — pi's status-indicator parity. The runner derives the
   * phase from compaction/start → compaction/summary → compaction/end
   * (foldCompactionEvent); on end it re-derives the row from the turn
   * state (a turn-enclosed compaction hands back to the turn animation,
   * a standalone one clears the row).
   */
  setCompactionPhase(phase: CompactionPhase): void {
    const wasSuspended = this.terminalPresentation.clearCompactionSuspension()
    if (this.compactionPhase === phase) {
      if (wasSuspended) this.projectActivity()
      return
    }
    this.compactionPhase = phase
    this.reconcileWorkingRow()
    // The activity projection's store notify re-renders the footer.
    this.projectActivity()
    this.requestRender()
    this.syncExtensionState()
  }

  /** Compatibility wrapper for the pre-phase boolean API: active maps to
   * the summarizing phase (the runner now uses {@link setCompactionPhase}
   * so the applying stage is expressible). */
  setCompacting(active: boolean): void {
    this.setCompactionPhase(active ? 'summarizing' : 'idle')
  }

  /** Discard any open scroll-profiler frame window WITHOUT emitting. Called
   * by every seam that terminates or pauses the paint loop (fullscreen
   * swap/exit, external-editor suspend, stop, dispose): the suspended
   * lifecycle cannot paint, so a window latched across it would attribute
   * the pause to whatever frame repaints after the resume. */
  private resetScrollProfileFrame(): void {
    this.scrollFramePending = false
    this.scrollFrameWriteMs = 0
    this.scrollFrameBytes = 0
    this.scrollFrameRowsRewritten = 0
    this.scrollFrameRemeasureMs = 0
  }

  /** An async image settle invalidates ONLY the thumbnail component: the
   * resolved bytes can change the attachment's rendered rows, so the next
   * paint-snapshot commit must remeasure instead of reusing the committed
   * row geometry (geometry epoch — docs/architecture/transcript.md). Every
   * `ImageThumbnail` render-request wiring MUST go through here. */
  private settleThumbnailRender(): void {
    this.fullscreenRowsDirty = true
    this.transcriptSearch.bumpQualificationEpoch()
    // A pixel settle changes an image body's painted geometry. On the
    // fullscreen surface the scroll view can otherwise consider the frame
    // unchanged, so force the repaint that publishes the new row map/hits.
    this.requestRender(this.fullscreen !== undefined)
  }

  /**
   * Show or hide the busy indicator on the row directly above the editor
   * border: while a turn is streaming or a tool is running (the runner
   * derives it from turn/start and turn/end). A compaction in flight keeps
   * the row live under its own label (see {@link setCompactionPhase}).
   */
  setWorking(active: boolean): void {
    this.workingActive = active
    this.reconcileWorkingRow()
    // The activity notify re-renders the footer.
    this.projectActivity()
    this.requestRender()
    this.syncExtensionState()
  }

  /**
   * Show or clear the local submit acknowledgement on the row directly
   * above the editor: 'submit' → "Submitting…", 'queued' → "Queued…",
   * undefined clears. This is the ONLY local feedback between the editor
   * clearing and the first authoritative DSH event (the runner clears it
   * on the inbox/user-message/turn-start events, on session switches and
   * from its failure sinks) — a working-row status, never a transcript
   * row, so the authoritative user/message never collides with a fake.
   */
  setSubmitPending(detail: SubmitPendingDetail | undefined): void {
    this.submitPendingDetail = detail
    this.reconcileWorkingRow()
    this.requestRender()
    this.syncExtensionState()
  }

  /**
   * Converge the Store's undo leases to the HOST editor's real Undo
   * snapshots. The Editor owns the history; the Store owns the bytes and the
   * bounded budget; this bridge runs after every host-editor mutation and
   * after a seat handoff, and keeps no mirror of either fact.
   */
  private reconcileDraftImageUndo(): void {
    const undo = this.draftImagePreviewUndo
    if (undo === undefined) return
    undo.reconcileUndoOwner(this.editor, this.editor.undoImagePlaceholders())
  }

  /** The working row's effective label: the base Working label (or the
   * Phase-4 plugin override, or the pending-submit ack) ALWAYS leads, and
   * a running compaction appends its stage — one unified row whether the
   * turn is busy, the compaction is standalone, a submission is pending,
   * or several are. */
  private effectiveWorkingMessage(): string {
    const base = this.workingMessageOverride
      ?? (this.submitPendingDetail !== undefined ? submitAckLabel(this.submitPendingDetail) : 'Working...')
    switch (this.compactionPhase) {
      case 'summarizing':
        return `${base} · Compacting context…`
      case 'applying':
        return `${base} · Applying compacted context…`
      case 'idle':
        return base
    }
  }

  /** Reconcile the working row against the COMMITTED display subject.
   *
   * MAIN: the row animates while any of its drivers is live (turn activity,
   * compaction, pending submit), with the label chosen by
   * {@link effectiveWorkingMessage} and an indeterminate progress-bar suffix
   * while a compaction runs.
   *
   * SUBAGENT (child viewer): the SAME row shows the DISPLAYED child's own
   * activity — `Working...` while the child runs, zero rows while it is
   * inactive. The Main machine fields keep updating underneath (the runner
   * keeps calling {@link setWorking} / {@link setCompactionPhase} /
   * {@link setSubmitPending}), but their label, progress suffix and plugin
   * override never leak into the child surface; the next commit of the main
   * subject (viewer exit) shows the LATEST Main state, not an entry-time
   * snapshot. */
  private reconcileWorkingRow(): void {
    const subject = this.statusStore.snapshot().view.subject
    if (subject.kind === 'subagent') {
      this.working.setSuffixAnimation(undefined)
      if (subject.activity === 'running') {
        this.working.setMessage('Working...')
        this.working.start()
      } else {
        // `stop()`/`setText('')` request no repaint of their own (unlike
        // `start()`'s display update), so the zero-row state is painted here.
        this.working.stop()
        this.working.setText('')
        this.requestRender()
      }
      return
    }
    if (subject.kind === 'side') {
      const compacting = subject.compacting === true || subject.applyingCompaction === true
      this.working.setMessage('Working...')
      this.working.setSuffixAnimation(compacting ? { frames: COMPACTION_PROGRESS_FRAMES } : undefined)
      if (subject.activity === 'running' || compacting) {
        this.working.start()
      } else {
        this.working.stop()
        this.working.setText('')
        this.requestRender()
      }
      return
    }
    this.working.setMessage(this.effectiveWorkingMessage())
    if (this.compactionPhase === 'idle') {
      this.working.setSuffixAnimation(undefined)
    } else {
      this.working.setSuffixAnimation({ frames: COMPACTION_PROGRESS_FRAMES })
    }
    if (this.workingActive || this.compactionPhase !== 'idle' || this.submitPendingDetail !== undefined) {
      this.working.start()
    } else {
      this.working.stop()
      this.working.setText('')
      this.requestRender()
    }
  }

  /** Whether the CURRENTLY DISPLAYED subject is running: the viewed child's
   * own committed activity, or the Main turn drivers on the main subject. This
   * is the ONLY liveness authority the Activity clock consumes — the other
   * subject's facts are never substituted (a Main `workingActive` must not make
   * a viewed child's Activity live, and vice versa). */
  private displaySubjectRunning(): boolean {
    const subject = this.statusStore.snapshot().view.subject
    if (subject.kind === 'subagent') return subject.activity === 'running'
    if (subject.kind === 'side') return subject.activity === 'running'
    return this.workingActive
  }

  /** Whether the CURRENTLY DISPLAYED subject is itself busy. In a side
   *  conversation the hidden main session's busy state is never consulted. */
  private isDisplayedSubjectBusy(): boolean {
    return this.sideMode !== undefined
      ? (this.displaySubjectRunning() || this.sideLocalShellRunning())
      : this.busy
  }

  /** Whether a local shell card belonging to the displayed side is running.
   *  Side local-shell cards are tagged by the user-shell owner from the active
   *  subject; the main session's hidden cards never count here. */
  private sideLocalShellRunning(): boolean {
    if (this.sideMode === undefined) return false
    return this.localMessages.some(entry =>
      entry.message.kind === 'tool'
      && isLocalShellCard(entry.message)
      && entry.message.status === 'running'
      && entry.placement.sideSessionId === this.sideMode?.sideSessionId)
  }

  captureTranscriptViewportAnchor(): TranscriptViewportAnchor | undefined {
    return this.transcriptViewport.captureTranscriptViewportAnchor()
  }

  restoreTranscriptViewportAnchor(
    anchor: TranscriptViewportAnchor,
    edge: TranscriptViewportAnchorEdge = 'top',
  ): boolean {
    return this.transcriptViewport.restoreTranscriptViewportAnchor(anchor, edge)
  }



  /**
   * Anchor the transcript view to its END (the latest content). Fullscreen
   * scrolls its ScrollView; the regular surface has no scroll view (it draws
   * into the terminal scrollback), so a forced full repaint re-renders from
   * row 0 and the main screen's viewport tracking lands on the bottom — the
   * same mechanism the fullscreen-toggle path uses to redraw cleanly.
   */
  scrollToBottom(options: { disableFollow?: boolean } = {}): void {
    if (this.fullscreenScroll !== undefined) {
      if (options.disableFollow === true) {
        // ScrollView intentionally exposes this as scrollTo(...): its
        // scrollToEnd() operation always re-arms follow-end.
        this.fullscreenScroll.scrollTo(Number.MAX_SAFE_INTEGER, { disableFollow: true })
      } else {
        this.fullscreenScroll.scrollToEnd()
      }
    } else {
      this.tui.requestRender(true)
    }
  }

  /** Scroll the fullscreen transcript to the top (the symmetric
   * counterpart of scrollToBottom). */
  scrollToTop(options: { disableFollow?: boolean } = {}): void {
    if (this.fullscreenScroll !== undefined) {
      if (options.disableFollow === true) {
        this.fullscreenScroll.scrollTo(0, { disableFollow: true })
      } else {
        this.fullscreenScroll.scrollToStart()
      }
    } else {
      this.tui.requestRender(true)
    }
  }

  /** M5 test hook: the fullscreen ScrollView's live geometry (plan §14.2 —
   * tests assert `scrollTop` / `isFollowingEnd` / `viewportHeight` /
   * `maxScrollTop` directly, never a terminal screenshot). `contentHeight`
   * is the rendered transcript height the layout engine feeds the scroll
   * view (the same line count the frame paints); `maxScrollTop` is the
   * clamp — tests can then assert an anchored view is NOT at the max.
   * Undefined while not fullscreen. */
  /** Headless-test hook: the installed slash-command rows (the host catalog
   * merged with the live client command contributions). */
  commandCompletionsForTest(): readonly SlashCommand[] {
    return [...this.installedCommandCompletions]
  }

  /**
   * The app's LIVE transient notice, for the ACTIVE screen's own chrome: the Job
   * workspace renders it on a row of its own while it owns the terminal, so a
   * Stop settlement stays visible there. It is the SAME notice the transcript
   * chrome renders (one authority, one lifetime timer) — never a second
   * presentation state.
   */
  private currentNotice(): { readonly text: string; readonly kind: 'info' | 'error' } | undefined {
    return this.notifyText === '' ? undefined : { text: this.notifyText, kind: this.notifyKind }
  }

  /** Headless-test hook: the CURRENT transient notice text ('' = none). */
  notifyTextForTest(): string {
    return this.notifyText
  }

  /** Headless-test hook: the current pending-input presentation rows (queue
   * plus the ordered tail; context rows included). */
  pendingInputForTest(): { queued: readonly QueueItem[]; tail: readonly PendingTailRow[] } {
    return { queued: this.queueItems, tail: this.transcriptProjection.pendingTailRows() }
  }

  fullscreenScrollForTest(): { scrollTop: number; isFollowingEnd: boolean; viewportHeight: number; contentHeight: number; maxScrollTop: number } | undefined {
    if (this.fullscreenScroll === undefined) return undefined
    const contentHeight = this.messagesView.render(this.terminal.columns).length
    const viewportHeight = this.fullscreenScroll.viewportHeight
    return {
      scrollTop: this.fullscreenScroll.scrollTop,
      isFollowingEnd: this.fullscreenScroll.isFollowingEnd,
      viewportHeight,
      contentHeight,
      maxScrollTop: Math.max(0, contentHeight - viewportHeight),
    }
  }

  /** Test hook: the footer Text's RENDERED physical rows — the EXACT
   * component output both screens' root VStacks lay out with (the same
   * `footer.render(width)` call the layout engine itself makes; never a
   * viewport reconstruction). The footer's physical-line budget and
   * per-row width contracts are asserted against this, so no other
   * chrome (below-editor widget zones, todo, working) can be mistaken
   * for footer lines and footer content cannot fake its own count (plan
   * 2026-08-31 §6.1/§13.2). `render` is pure — the hook cannot perturb
   * the frame. */
  footerRenderRowsForTest(): readonly string[] {
    // Defensive copy: Text may cache its rendered rows; a caller mutating
    // the returned array must not be able to corrupt subsequent layout.
    return [...this.footer.render(Math.max(1, this.terminal.columns))]
  }

  /** Test hook: the viewer subject bar's rendered rows (empty on the main
   * subject, exactly one line while a child is displayed). A pure read of
   * the committed projection — usable from a REGULAR surface where the bar
   * can have scrolled out of the captured viewport. */
  viewerSubjectBarRenderRowsForTest(): readonly string[] {
    return [...this.viewerSubjectBar.render(Math.max(1, this.terminal.columns))]
  }

  /** Test hook: the header's rendered rows. The header is contractually ONE
   * physical row (long titles are truncated, never wrapped); a pure read so
   * the single-line rule can be asserted at any width/surface. */
  headerRenderRowsForTest(): readonly string[] {
    return [...this.header.render(Math.max(1, this.terminal.columns))]
  }

  focusExpandedTurnsForTest(): ReadonlySet<number> {
    return new Set(this.transcriptDisclosure.focusExpandedTurns())
  }

  expandedWorkOwnersForTest(): ReadonlySet<TranscriptMessage> {
    return new Set(this.transcriptDisclosure.expandedWorkOwners())
  }

  expandedContextClusterOwnersForTest(): ReadonlySet<TranscriptMessage> {
    return new Set(this.transcriptDisclosure.expandedContextClusterOwners())
  }

  expandAllWorkSpansForTest(): void {
    this.transcriptDisclosure.expandAllWorkSpansForTest()
    this.transcriptViewport.clearFocusLiveHeightState()
    this.transcriptProjection.rebuildMessages('focus-disclosure')
  }



  /** Test hook: the app-owned Focus timer store (the live duration facts a
   * headless test asserts without a rendered header). */
  focusTimingForTest(): FocusTimingStore {
    return this.focusTiming
  }

  /**
   * Set the live session's auto-generated title (from the session/title
   * log) for the header; undefined clears it.
   */
  setSessionTitle(title: string | undefined): void {
    this.sessionTitleText = title ?? ''
    this.renderHeader()
    // The LIVE session's title (v2 semantics, M3-5 PR1 contract decision); the
    // display subject's own title is `session.displaySubject.title`.
    this.extensionHost?.updateSession({ title: title ?? '' })
    this.events.onTitleChanged?.()
  }

  /**
   * The current session presentation title ('' when none) — the runner's
   * terminal-title policy derives the OSC title from this, never directly
   * from the session's internal id.
   */
  getSessionTitle(): string {
    return this.sessionTitleText
  }

  /** Commit the last-painted fullscreen geometry snapshot (called at the
   * fork's onFramePainted boundary — the END of every painted frame,
   * after the layout pass has committed). Reads the painted chrome
   * heights through the fork's narrow getPaintedBox query (the frame the
   * user actually SAW — never a re-measure), the welcome card height
   * from its last-painted render (it lives inside the scroll content, so
   * it has no layout box of its own), the scroll state from the
   * ScrollView (final after the layout pass), and the transcript
   * projection from the GEOMETRY EPOCH: the row map is re-measured here
   * only when `fullscreenRowsDirty` says transcript geometry may have
   * changed (a row-map writer ran, an async image settled, the terminal
   * resized) or no snapshot exists yet; a pure repaint — a scroll, an
   * editor keystroke, a chrome tick — reuses the committed rows verbatim.
   * Async image staleness is owned by the settle
   * seam (`settleThumbnailRender`), NOT by this boundary. The
   * click-time live re-checks keep their own `refreshMessageRows` calls,
   * so the press/release fence still measures live state. Chrome heights
   * and scroll state are re-read fresh on EVERY commit. Contract:
   * docs/architecture/transcript.md ("Fullscreen geometry-epoch snapshot reuse"). The snapshot
   * keeps STABLE values only. */
  /** Re-project image/visual hit descriptors after a committed SIXEL frame.
   *  Only messages that actually own image or published-visual occurrences are
   *  re-read (their components are cached); transcript heights/layout and every
   *  non-image block stay untouched. */
  private refreshCommittedPixelHitRows(): void {
    const width = this.transcriptRenderWidth()
    let changed = false
    const entries = this.messageRows.map(entry => {
      if (entry.message === undefined) return entry
      if (entry.attachments.length === 0 && entry.visuals.length === 0) return entry
      const block = this.mountedTranscriptBlocks.find(candidate =>
        candidate.block.kind === 'message' && candidate.block.message === entry.message)
      if (block === undefined) return entry
      const attachments = this.transcriptProjection.attachmentHitsOf(block.component, width, entry.message)
      const visuals = this.visualHitsOf(entry.message, width)
      changed = true
      return { ...entry, attachments, visuals }
    })
    if (!changed) return
    this.messageRows = entries
    const snapshot = this.fullscreenPaintSnapshot
    if (snapshot === undefined || snapshot.rows.length !== entries.length) return
    this.fullscreenPaintSnapshot = {
      ...snapshot,
      rows: snapshot.rows.map((row, index) => {
        const entry = entries[index]!
        if (entry.height !== row.height) return row
        return {
          ...row,
          ...(entry.attachments.length === 0 ? {} : { imageHits: this.fullscreenImageRowHits(entry) }),
          ...(entry.visuals.length === 0 ? {} : { visualHits: this.fullscreenVisualRowHits(entry) }),
        }
      }),
    }
  }

  private commitFullscreenPaintSnapshot(): void {
    const snapshotStart = this.scrollProfiler.enabled ? performance.now() : 0
    const previousSnapshot = this.fullscreenPaintSnapshot
    const columns = this.terminal.columns
    const termRows = this.terminal.rows
    const resized = previousSnapshot !== undefined
      && (previousSnapshot.columns !== columns || previousSnapshot.termRows !== termRows)
    if (resized) {
      this.clearFullscreenPointerGestures()
      // A resize re-wraps every block at the new width: the committed row
      // geometry cannot survive it even when no rebuild ran yet.
      this.fullscreenRowsDirty = true
      this.transcriptSearch.bumpQualificationEpoch()
    }
    const scroll = this.fullscreenScroll
    const paintedHeight = (component: Component): number => this.fullscreen?.getPaintedBox(component)?.height ?? 0
    // Geometry epoch (perf plan §19 candidate 1): the expensive row snapshot
    // (remeasure + per-row hit identities) is only recomputed when transcript
    // geometry may actually have changed. A pure repaint — a scroll, an
    // editor keystroke, a footer/activity tick — reuses the committed `rows`
    // verbatim; chrome heights and scroll state below are still re-read fresh
    // from the painted frame. The click-time re-checks
    // keep their own `refreshMessageRows` calls, so press/release validation
    // measures live state exactly as before.
    const rowsDirty = this.fullscreenRowsDirty
    let rows: ReadonlyArray<FullscreenPaintedRow>
    const refreshStart = this.scrollProfiler.enabled ? performance.now() : 0
    let refreshEnd = refreshStart
    let hitsEnd = refreshStart
    if (previousSnapshot === undefined || rowsDirty) {
      this.transcriptProjection.refreshMessageRows()
      this.fullscreenRowsDirty = false
      refreshEnd = this.scrollProfiler.enabled ? performance.now() : 0
      const hitsStart = this.scrollProfiler.enabled ? performance.now() : 0
      rows = this.messageRows.map((entry, index) => ({
        ownerId: this.fullscreenRowOwnerId(entry, index),
        height: entry.height,
        hits: this.fullscreenRowHits(entry, index),
        ...(entry.attachments.length === 0 ? {} : { imageHits: this.fullscreenImageRowHits(entry) }),
        ...(entry.visuals.length === 0 ? {} : { visualHits: this.fullscreenVisualRowHits(entry) }),
        ...(entry.deliverables.length === 0 ? {} : { deliverableHits: fullscreenDeliverableRowHits(entry) }),
        ...(entry.actionCards.length === 0 ? {} : { actionCardHits: fullscreenActionCardRowHits(entry) }),
      }))
      hitsEnd = this.scrollProfiler.enabled ? performance.now() : 0
    } else {
      rows = previousSnapshot.rows
    }
    this.fullscreenPaintSnapshot = {
      columns: this.terminal.columns,
      termRows: this.terminal.rows,
      // The REAL transcript-top pinned chrome total (viewer UX plan §4.3):
      // the header PLUS the viewer subject bar (zero rows on the main
      // subject). The field name is kept for its existing consumers, but
      // every reader now gets the combined top offset.
      headerHeight: paintedHeight(this.header) + paintedHeight(this.viewerSubjectBar),
      welcomeHeight: this.welcomeCard.lastRenderedHeight,
      footerHeight: paintedHeight(this.footer),
      editorHeight: paintedHeight(this.editorSeat),
      workingHeight: paintedHeight(this.working),
      queueHeight: paintedHeight(this.queuePane),
      worktreeDockHeight: paintedHeight(this.worktreeDock),
      goalHeight: paintedHeight(this.goalLine),
      todoHeight: paintedHeight(this.todoPanel),
      dockHeight: paintedHeight(this.dock),
      widgetAboveHeight: paintedHeight(this.widgetsAbove),
      widgetBelowHeight: paintedHeight(this.widgetsBelow),
      draftPreviewHeight: paintedHeight(this.draftImagePreview),
      draftPreviewTop: this.fullscreen?.getPaintedBox(this.draftImagePreview)?.y ?? 0,
      draftPreviewHitHeight: this.draftImagePreview.hitMap()?.height ?? 0,
      draftPreviewRemoves: this.draftImagePreview.hitMap()?.removes,
      taskQuickHeight: paintedHeight(this.taskQuick),
      scrollTop: scroll?.scrollTop ?? 0,
      viewportHeight: scroll?.viewportHeight ?? 0,
      rows,
      viewerBack: this.paintedViewerBack(paintedHeight(this.header), paintedHeight(this.viewerSubjectBar)),
    }
    // PR3: commit the footer's painted click geometry with the SAME frame
    // boundary as the transcript snapshot — never a re-measured estimate.
    this.commitFooterPaintProjection()
    this.commitWorktreeDockPaintProjection()
    if (effectiveImageProtocol(this.graphics, this.imageProtocolPreference) === 'sixel') this.refreshCommittedPixelHitRows()
    // A resize re-wraps the transcript and may move the overlay: the current
    // target gets ONE re-solve against the new real boxes, and only while a
    // Search target still exists. No target, no scroll.
    if (resized) this.transcriptSearch.registerSearchOcclusionCorrection()
    if (this.transcriptSearch.applyPendingSearchOcclusionCorrection()) this.requestRender()
    if (this.scrollProfiler.enabled && this.scrollFramePending) {
      const now = performance.now()
      this.scrollProfiler.emit({
        latency: now - this.scrollFrameStart,
        write: this.scrollFrameWriteMs,
        snapshot: now - snapshotStart,
        refresh: refreshEnd - refreshStart,
        remeasure: this.scrollFrameRemeasureMs,
        hits: hitsEnd - refreshEnd,
        bytes: this.scrollFrameBytes,
        rowsRewritten: this.scrollFrameRowsRewritten,
        blocks: this.mountedTranscriptBlocks.length,
        rows: this.messageRows.reduce((total, entry) => total + entry.height, 0),
        viewport: scroll?.viewportHeight ?? 0,
        scrollTop: scroll?.scrollTop ?? 0,
        preset: this.displayPreset(),
        searchActive: this.transcriptSearch.isSearching() || this.transcriptSearch.isOpeningSearch(),
      })
      this.scrollFramePending = false
    }
  }

  /** PR3: commit the footer projection that belongs to the frame just
   * PAINTED — the REAL painted box plus the composer hits translated to
   * absolute screen cells. A composition whose rows do not match what the
   * footer Text actually wrapped and painted publishes NO hit (fail closed;
   * never a guessed coordinate map, never a second wrap pass). */
  private commitFooterPaintProjection(): void {
    const screen = this.fullscreen
    const pending = this.footerPendingProjection
    if (screen === undefined || pending === undefined) {
      this.footerPaintedProjection = undefined
      return
    }
    const box = screen.getPaintedBox(this.footer)
    if (box === undefined || box.width <= 0 || box.height <= 0) {
      this.footerPaintedProjection = undefined
      return
    }
    const columns = this.terminal.columns
    const termRows = this.terminal.rows
    const rows = pending.projection.text === '' ? [] : pending.projection.text.split('\n')
    // Text (padding 0) may only ADD right padding to each composed row: a
    // row-count change, a second wrap, or a tab expansion means the
    // composer's cells do not describe the painted frame.
    const painted = this.footer.render(columns)
    let matches = box.width === columns && box.height === painted.length && painted.length === rows.length
    if (matches) {
      for (let index = 0; index < rows.length; index += 1) {
        if (stripTerminalSequences(painted[index]!).trimEnd() !== stripTerminalSequences(rows[index]!).trimEnd()) {
          matches = false
          break
        }
      }
    }
    if (!matches) {
      this.footerPaintedProjection = undefined
      return
    }
    const hits: PaintedFooterHit[] = []
    for (const hit of pending.projection.hits) {
      if (hit.row < 0 || hit.row >= rows.length) continue
      if (hit.startCol < 0 || hit.endCol > box.width) continue
      hits.push({
        id: hit.id,
        placement: hit.placement,
        row: box.y + hit.row,
        startCol: box.x + hit.startCol,
        endCol: box.x + hit.endCol,
      })
    }
    this.footerPaintedProjection = {
      screen,
      revision: pending.revision,
      subjectKind: pending.subjectKind,
      columns,
      termRows,
      top: box.y,
      left: box.x,
      width: box.width,
      height: box.height,
      hits,
    }
  }

  /** Commit the Worktree Dock's painted action hit at the SAME frame boundary
   * as the transcript snapshot. Any mismatch fails closed (no hit). */
  private commitWorktreeDockPaintProjection(): void {
    const screen = this.fullscreen
    if (screen === undefined) {
      this.dockOverlays.setWorktreeDockPaint(undefined)
      return
    }
    const box = screen.getPaintedBox(this.worktreeDock)
    const columns = this.terminal.columns
    if (box === undefined || box.width !== columns || box.width <= 0 || box.height <= 0) {
      this.dockOverlays.setWorktreeDockPaint(undefined)
      return
    }
    const layout = this.worktreeDock.layout(columns)
    const version = this.worktreeDock.modelVersion()
    const action = this.worktreeDock.actionKind()
    if (box.height !== layout.lines.length
      || this.lastPaintWorktreeVersion !== version
      || layout.actionSpan === undefined
      || action === undefined) {
      this.dockOverlays.setWorktreeDockPaint(undefined)
      return
    }
    this.dockOverlays.setWorktreeDockPaint({
      version,
      action,
      screen,
      box: { x: box.x, y: box.y, width: box.width, height: box.height },
      row: box.y + layout.actionSpan.row,
      startCol: box.x + layout.actionSpan.startCol,
      endCol: box.x + layout.actionSpan.endCol,
      columns,
      termRows: this.terminal.rows,
      geometryRevision: this.worktreePointerGeometryRevision,
    })
  }

  /** Rebase the committed Footer pointer frame after a mouse press cleared
   * the exit confirmation and synchronously recomposed the Footer. The
   * screen has not repainted yet; a press may therefore resolve against the
   * successor projection ONLY when the exact same fully visible placement
   * occupies the exact same cells and the physical height is unchanged.
   * Every other pending-revision case keeps the ordinary fail-closed fence. */
  private rebasePointerFrameAfterExitClear(chunk: {
    readonly x: number
    readonly y: number
  }): void {
    const painted = this.footerPaintedProjection
    const pending = this.footerPendingProjection
    if (painted === undefined || pending === undefined) return
    if (pending.revision === painted.revision) return
    if (pending.subjectKind !== painted.subjectKind) return
    const successorHeight = pending.projection.text === '' ? 0 : pending.projection.text.split('\n').length
    if (successorHeight !== painted.height) return
    const pressed = painted.hits.find(candidate => candidate.row === chunk.y
      && chunk.x >= candidate.startCol && chunk.x < candidate.endCol)
    if (pressed === undefined) return
    const successorHits = pending.projection.hits.map(hit => ({ ...hit, row: painted.top + hit.row }))
    const successor = successorHits.find(candidate =>
      candidate.id === pressed.id
      && candidate.placement === pressed.placement
      && candidate.row === pressed.row
      && candidate.startCol === pressed.startCol
      && candidate.endCol === pressed.endCol)
    if (successor === undefined) return
    // Expose ONLY hits that were ALSO present in the painted frame at the
    // exact same cells: the successor may contain a hit on the row the
    // instruction covered, which was never painted and must stay unreachable
    // until a real repaint publishes it.
    this.footerPaintedProjection = {
      ...painted,
      revision: pending.revision,
      subjectKind: pending.subjectKind,
      hits: successorHits.filter(candidate => painted.hits.some(previous =>
        previous.id === candidate.id
        && previous.placement === candidate.placement
        && previous.row === candidate.row
        && previous.startCol === candidate.startCol
        && previous.endCol === candidate.endCol)),
    }
  }

  /** PR3: the root Footer box half of a fullscreen press. Returns true when
   * the cell belongs to the painted footer: a complete first-party hit
   * starts the one-shot gesture, every other footer cell (separator, gap,
   * truncated/dropped item, child-subject, command-mode, blocked owner) is
   * inert and never falls through to the transcript/todo ladder. */
  private beginFooterPress(x: number, y: number): boolean {
    if (!this.isInertFooterClickCell(x, y)) return false
    const gesture = this.resolveFooterPress(x, y)
    this.pointerGesture = gesture === undefined ? undefined : { kind: 'footer', gesture }
    return true
  }

  /** Shared, read-only admission for the pre-viewport selection reset and
   * the actual press callback. Only a current navigation target is eligible;
   * neither a modal's own text nor ordinary transcript selection is reset. */
  private resolveFooterPress(x: number, y: number): FooterPressGesture | undefined {
    const painted = this.footerPaintedProjection
    if (painted === undefined || !this.isInertFooterClickCell(x, y)) return undefined
    // A composition newer than the painted frame consumes the press without
    // starting a gesture: the press may never name a hit of a footer the
    // app has already replaced on its side.
    const pending = this.footerPendingProjection
    if (pending === undefined || pending.revision !== painted.revision) return undefined
    // Inside the painted footer box the press is CONSUMED even when no hit
    // applies: the footer is not a transcript surface.
    // The transcript-search box's passthrough exception belongs to transcript
    // inspection ONLY: any visible modal — search included — blocks footer
    // navigation, as does a non-capturing overlay actually painted here.
    if (this.activeQuestions !== undefined || this.approvals.isActive() || this.activeSaveLocation !== undefined) return undefined
    if (this.overlayBroker.hasVisibleModalOverlay()) return undefined
    if (this.taskQuick.focused || this.optionalSeatOwnsKeyboard()) return undefined
    if (this.overlayBroker.coversVisibleNonCapturingCell(x, y)) return undefined
    const hit = painted.hits.find(candidate =>
      candidate.row === y && x >= candidate.startCol && x < candidate.endCol)
    if (hit === undefined) return undefined
    if (painted.subjectKind === 'subagent') {
      if (hit.id !== 'model') return undefined
      const viewing = this.viewerMode
      if (viewing === undefined
        || !isViewerAccessInteractive(resolveViewerAccess(viewing.mode, viewing.access))
        || this.footerModelAvailable?.() !== true) return undefined
    } else if (painted.subjectKind === 'side') {
      if (hit.id !== 'model') return undefined
      if (this.sideMode === undefined || this.footerModelAvailable?.() !== true) return undefined
    }
    const subjectKind = painted.subjectKind
    return {
      screen: painted.screen,
      compositionRevision: painted.revision,
      subjectKind,
      ...(subjectKind === 'main' ? {} : { viewerGeneration: this.viewerGeneration }),
      id: hit.id,
      placement: hit.placement,
      row: hit.row,
      startCol: hit.startCol,
      endCol: hit.endCol,
      pressX: x,
      pressY: y,
      columns: painted.columns,
      termRows: painted.termRows,
    }
  }

  /** PR3: complete (or reject) the ONE footer press gesture. The gesture is
   * already cleared by the caller BEFORE this runs — the business callback
   * can never observe or re-enter a stale latch. */
  private completeFooterPress(pressed: FooterPressGesture, x: number, y: number): void {
    const painted = this.footerPaintedProjection
    if (painted === undefined || painted.screen !== pressed.screen) return
    if (this.fullscreen !== pressed.screen || this.activeScreen !== pressed.screen) return
    if (this.terminal.columns !== pressed.columns || this.terminal.rows !== pressed.termRows) return
    if (painted.revision !== pressed.compositionRevision) return
    // A composition NEWER than the painted frame — a synchronous recompose
    // (command-mode switch, content change) that has not repainted yet —
    // retires the press immediately (plan §9.1–9.2): the release may never
    // act on a footer the app has already replaced on its side, paint or no
    // paint.
    const pending = this.footerPendingProjection
    if (pending === undefined || pending.revision !== painted.revision) return
    if (painted.subjectKind !== pressed.subjectKind) return
    if (this.statusStore.snapshot().view.subject.kind !== pressed.subjectKind) return
    if (this.taskQuick.focused || this.optionalSeatOwnsKeyboard()) return
    if (this.activeQuestions !== undefined || this.approvals.isActive() || this.activeSaveLocation !== undefined) return
    if (this.overlayBroker.hasVisibleModalOverlay()) return
    if (this.overlayBroker.coversVisibleNonCapturingCell(x, y)) return
    // The release must be the SAME cell of the SAME hit the press resolved.
    if (y !== pressed.row || x < pressed.startCol || x >= pressed.endCol) return
    const current = painted.hits.find(candidate =>
      candidate.id === pressed.id
      && candidate.placement === pressed.placement
      && candidate.row === pressed.row
      && candidate.startCol === pressed.startCol
      && candidate.endCol === pressed.endCol)
    if (current === undefined) return
    // The painted geometry is not a capability: re-read the live business
    // availability the original owner exposes.
    if (pressed.subjectKind === 'subagent' || pressed.subjectKind === 'side') {
      if (pressed.id !== 'model') return
      if (this.viewerGeneration !== pressed.viewerGeneration) return
      if (pressed.subjectKind === 'subagent') {
        const viewing = this.viewerMode
        if (viewing === undefined
          || !isViewerAccessInteractive(resolveViewerAccess(viewing.mode, viewing.access))) return
      } else if (this.sideMode === undefined) return
      if (this.footerModelOpen === undefined || this.footerModelAvailable?.() !== true) return
      this.footerModelOpen()
      return
    }
    if (pressed.id === 'model') {
      if (this.footerModelOpen === undefined || this.footerModelAvailable?.() !== true) return
      this.footerModelOpen()
      return
    }
    if (this.footerTasksOpen === undefined || this.footerTasksAvailable?.() !== true) return
    this.footerTasksOpen()
  }

  /** PR3: whether one click cell is part of the CURRENT painted footer box.
   * A click here without a matching press gesture is inert (a drag/second
   * click never becomes a transcript or Task Quick action). */
  private isInertFooterClickCell(x: number, y: number): boolean {
    const painted = this.footerPaintedProjection
    if (painted === undefined) return false
    if (this.fullscreen !== painted.screen || this.activeScreen !== painted.screen) return false
    if (this.terminal.columns !== painted.columns || this.terminal.rows !== painted.termRows) return false
    return y >= painted.top && y < painted.top + painted.height
      && x >= painted.left && x < painted.left + painted.width
  }

  /** The viewer subject bar's PAINTED `‹ back` band for the frame being
   * committed, or `undefined` when the bar painted no row / no navigation
   * glyph. The band is captured at the frame-paint boundary (never re-derived
   * at click time) so the gesture can only resolve what the user actually
   * saw, and it carries the viewer subject + generation the frame belongs to. */
  private paintedViewerBack(
    headerHeight: number,
    barHeight: number,
  ): { top: number; cells: number; subjectId: string; generation: number } | undefined {
    if (barHeight <= 0 || this.viewerSubjectBarNavigationCells <= 0) return undefined
    const subject = this.statusStore.snapshot().view.subject
    if (subject.kind !== 'subagent' && subject.kind !== 'side') return undefined
    return {
      top: headerHeight,
      cells: this.viewerSubjectBarNavigationCells,
      subjectId: subject.id,
      generation: this.viewerGeneration,
    }
  }

  /** The per-row SEMANTIC hit identities of one painted transcript block
   * (mouse parity): one immutable string per row, naming the row's
   * ACTUAL action target at the last paint — the card toggle, a PTC
   * sub-call header, a Workflow run/phase/member/agents row, an image
   * occurrence, or a Focus owner collapse. The release click recomputes
   * the CURRENT identity of the pressed cell and requires equality, so a
   * repaint that reinterprets the row (a Workflow 5→6 aggregate switch, a
   * PTC settle reflow, an async image growth) can never pass the fence.
   * Image rows additionally carry their column-ranged identities in
   * {@link fullscreenImageRowHits}; this row-level array is what the
   * column-independent routes read (column 0 resolution). */
  private fullscreenRowHits(entry: FullscreenRowEntry, index: number): ReadonlyArray<string> {
    const nextVisible = this.nextVisibleRowEntry(index)
    return Array.from({ length: entry.height }, (_, row) =>
      this.fullscreenRowHitIdentity(entry, row, nextVisible, 0))
  }

  /** The column-ranged image descriptors painted in one row-map entry (Image
   * UX PR2): the info row's right-edge control (collapse) and one descriptor
   * per visible body row (view). The descriptors are STABLE values recorded
   * into the frame snapshot, so a press resolves exactly the geometry the
   * user saw. */
  private fullscreenImageRowHits(entry: FullscreenRowEntry): ReadonlyArray<FullscreenImageRowHit> {
    const rows: FullscreenImageRowHit[] = []
    for (const hit of entry.attachments) {
      const token = this.identityToken(hit.occurrence.message)
      const ordinal = hit.occurrence.imageIndex
      rows.push({
        row: hit.infoRow,
        kind: 'info',
        controlStartCol: hit.controlStartCol,
        controlEndCol: hit.controlEndCol,
        hitId: `attachment:collapse:${token}:${ordinal}`,
      })
      for (let row = hit.bodyStart; row < hit.bodyEnd; row += 1) {
        rows.push({
          row,
          kind: 'body',
          controlStartCol: 0,
          // Same painted-cells ceiling the live classifier uses: the painted
          // snapshot must describe the geometry the user actually saw.
          controlEndCol: hit.bodyEndCol,
          hitId: `attachment:view:${token}:${ordinal}`,
        })
      }
    }
    return rows
  }

  /** The painted published-visual cells of one row-map entry (PR2.5): each
   * real action verb gets its exact painted cell range, the SVG thumbnail's
   * real pixel rows are a `view` target, and every other figure row is `inert`
   * so a click inside the figure never folds the whole Assistant card. */
  private fullscreenVisualRowHits(entry: FullscreenRowEntry): ReadonlyArray<FullscreenVisualRowHit> {
    const rows: FullscreenVisualRowHit[] = []
    for (const hit of entry.visuals) {
      const token = this.identityToken(hit.handle.message)
      const byRow = new Map<number, Array<{ startCol: number; endCol: number; hitId: string }>>()
      for (const action of hit.actions) {
        const row = hit.top + action.row
        const segments = byRow.get(row) ?? []
        segments.push({
          startCol: action.startCol,
          endCol: action.endCol,
          hitId: `visual:${action.action}:${token}:${hit.handle.ref}`,
        })
        byRow.set(row, segments)
      }
      for (let offset = 0; offset < hit.height; offset += 1) {
        const row = hit.top + offset
        const segments = byRow.get(row)
        if (segments !== undefined) {
          rows.push({
            row,
            kind: 'action',
            startCol: 0,
            endCol: Math.max(...segments.map(segment => segment.endCol)),
            segments,
          })
          continue
        }
        const body = hit.thumbnailBody
        // `thumbnailBody.startRow/endRow` are FIGURE-relative; `row` is the
        // entry-relative row this loop walks (exactly like `hit.top + action.row`
        // above). Comparing them unrebased lifted the pixel band onto the
        // figure's own title/description rows and left the real pixels inert.
        if (body !== undefined
          && row >= hit.top + body.startRow
          && row < hit.top + body.endRow) {
          rows.push({
            row,
            kind: 'body',
            startCol: body.startCol,
            endCol: body.endCol,
            hitId: `visual:view:${token}:${hit.handle.ref}`,
          })
          continue
        }
        rows.push({ row, kind: 'inert', startCol: 0, endCol: Math.max(1, this.terminal.columns) })
      }
    }
    return rows
  }

  /** Resolve one PAINTED visual descriptor against a press/release column. A
   * row listed here NEVER falls through to the card/container ladder: an
   * action row outside every verb resolves `inert` (plan §1.1: clicking a
   * title/description/loading row must not open the Viewer or fold the card). */
  private resolvePaintedVisualRowHit(
    visualHits: ReadonlyArray<FullscreenVisualRowHit> | undefined,
    inMessage: number,
    x: number,
  ): { hitId: string; span: { startCol: number; endCol: number } } | undefined {
    const hit = visualHits?.find(candidate => candidate.row === inMessage)
    if (hit === undefined) return undefined
    if (hit.kind === 'action') {
      for (const segment of hit.segments ?? []) {
        if (segment.endCol > segment.startCol && x >= segment.startCol && x < segment.endCol) {
          return { hitId: segment.hitId, span: { startCol: segment.startCol, endCol: segment.endCol } }
        }
      }
      const segments = hit.segments ?? []
      const span = segments.length === 0
        ? { startCol: 0, endCol: hit.endCol }
        : {
            startCol: Math.min(...segments.map(segment => segment.startCol)),
            endCol: hit.endCol,
          }
      return { hitId: 'inert', span }
    }
    if (hit.kind === 'body' && hit.hitId !== undefined) {
      const span = { startCol: hit.startCol, endCol: hit.endCol }
      if (span.endCol <= span.startCol || x < span.startCol || x >= span.endCol) {
        return { hitId: 'inert', span }
      }
      return { hitId: hit.hitId, span }
    }
    return { hitId: 'inert', span: { startCol: 0, endCol: Math.max(1, this.terminal.columns) } }
  }

  /** Resolve one LIVE visual row against a column (PR2.5): a painted action
   * verb is its intent, the SVG thumbnail's painted pixel rows open the same
   * Viewer, and every other figure row is inert. `undefined` means this row
   * carries no figure occurrence. */
  private visualRowActionAt(
    entry: Readonly<{ visuals: ReadonlyArray<TranscriptVisualHit> }>,
    inMessage: number,
    x: number,
  ):
    | {
        readonly hitId: string
        readonly kind: 'copy' | 'view' | 'inert'
        readonly handle?: TranscriptVisualHandle
        readonly span: { startCol: number; endCol: number }
      }
    | undefined {
    for (const hit of entry.visuals) {
      if (inMessage < hit.top || inMessage >= hit.top + hit.height) continue
      const token = this.identityToken(hit.handle.message)
      const row = inMessage - hit.top
      for (const action of hit.actions) {
        if (action.row !== row || x < action.startCol || x >= action.endCol) continue
        return {
          hitId: `visual:${action.action}:${token}:${hit.handle.ref}`,
          kind: action.action,
          handle: hit.handle,
          span: { startCol: action.startCol, endCol: action.endCol },
        }
      }
      const body = hit.thumbnailBody
      // `row` is already figure-relative (the same coordinate the action verbs
      // compare against); the body rows are figure-relative too.
      if (body !== undefined && row >= body.startRow && row < body.endRow) {
        const span = { startCol: body.startCol, endCol: body.endCol }
        return span.endCol > span.startCol && x >= span.startCol && x < span.endCol
          ? { hitId: `visual:view:${token}:${hit.handle.ref}`, kind: 'view', handle: hit.handle, span }
          : { hitId: 'inert', kind: 'inert', span }
      }
      const segmentSpan = hit.actions.length === 0
        ? 0
        : Math.max(...hit.actions.map(action => action.endCol))
      return {
        hitId: 'inert',
        kind: 'inert',
        span: { startCol: 0, endCol: Math.max(1, segmentSpan) },
      }
    }
    return undefined
  }

  private imageRowActionAt(
    entry: Readonly<{ attachments: ReadonlyArray<TranscriptImageHit> }>,
    inMessage: number,
    x: number,
  ):
    | {
        readonly hitId: string
        readonly kind: 'collapse' | 'view' | 'inert'
        readonly occurrence: TranscriptImageOccurrence
        readonly span: { startCol: number; endCol: number }
      }
    | undefined {
    for (const hit of entry.attachments) {
      const token = this.identityToken(hit.occurrence.message)
      const ordinal = hit.occurrence.imageIndex
      if (inMessage === hit.infoRow) {
        const span = { startCol: hit.controlStartCol, endCol: hit.controlEndCol }
        if (span.endCol > span.startCol && x >= span.startCol && x < span.endCol) {
          return { hitId: `attachment:collapse:${token}:${ordinal}`, kind: 'collapse', occurrence: hit.occurrence, span }
        }
        return { hitId: 'inert', kind: 'inert', occurrence: hit.occurrence, span }
      }
      if (inMessage >= hit.bodyStart && inMessage < hit.bodyEnd) {
        // Only the cells the painted image actually occupies are a viewer
        // target: the thumbnail caps its own painted width, so the empty space
        // to the right of a narrow image is INERT — consumed here so it can
        // never fall through to the card/container disclosure ladder.
        const span = { startCol: 0, endCol: hit.bodyEndCol }
        if (hit.bodyEndCol <= 0 || x >= hit.bodyEndCol) {
          return { hitId: 'inert', kind: 'inert', occurrence: hit.occurrence, span }
        }
        return {
          hitId: `attachment:view:${token}:${ordinal}`,
          kind: 'view',
          occurrence: hit.occurrence,
          span,
        }
      }
    }
    return undefined
  }

  /** The next VISIBLE transcript block after `index` (the blank-row
   * escape hatch's boundary test needs it: a spacer whose following
   * entries are all zero-height is the Thought's BOUNDARY spacer). */
  private nextVisibleRowEntry(index: number): FullscreenRowEntry | undefined {
    for (let next = index + 1; next < this.messageRows.length; next += 1) {
      const candidate = this.messageRows[next]!
      if (candidate.height > 0) return candidate
    }
    return undefined
  }

  /** The per-row SEMANTIC hit identity of one transcript row (mouse
   * parity): the row's ACTUAL action target, following the click-path
   * priority EXACTLY (long-user disclosure > blank-row escape hatch > Focus
   * activity > PTC sub-call > Workflow > image occurrence > Focus-secondary/
   * card). The long-user control wins first because the bubble BODY must never
   * fall through to the blank-row escape hatch or a container owner; a row
   * inside a Workflow card that
   * matches no hit is INERT (the card consumes every click — it must never
   * fall through to the owner/card branch). Shared by the paint-snapshot
   * commit and the release-click validation so both sides compute the EXACT
   * same identity string.
   *
   * `x` is consulted ONLY for image rows (plan §6.5): the info row's
   * right-edge control is `attachment:collapse:…`, its other columns are
   * `inert`, and a visible body row is `attachment:view:…`. Every other
   * route stays row-only — the F6/Question/Approval pointer semantics are
   * deliberately unchanged. */
  private fullscreenRowHitIdentity(
    entry: FullscreenRowEntry,
    inMessage: number,
    nextVisible: FullscreenRowEntry | undefined,
    x: number,
  ): string {
    // The long-user disclosure targets win FIRST: the bubble BODY is the local
    // disclosure surface and must never fall through to a Work/Thought
    // container owner. Only rows inside a hit range act; every other row of the
    // entry (the pending status line) is INERT so chrome never becomes an
    // implicit button.
    if (entry.userDisclosureHits !== undefined) {
      const hit = userDisclosureHitAt(entry, inMessage)
      return hit === undefined ? 'inert' : this.userDisclosureHitIdentity(hit)
    }
    if (entry.inheritedFoldSideId !== undefined) {
      return `inherited-fold:toggle:${entry.inheritedFoldSideId}:${entry.inheritedFolded === true ? 'folded' : 'expanded'}`
    }
    // The blank-row escape hatch: the click collapses the NEAREST shared
    // semantic container of this row and the next VISIBLE row (the boundary
    // spacer is unclaimed → inert).
    if (entry.hasTrailingSpacer && inMessage === entry.height - 1) {
      const owner = blankRowContainerCollapseOwner(entry, nextVisible)
      return owner === undefined ? 'inert' : this.containerCollapseHitIdentity(owner)
    }
    // A Focus Thought block: the whole rendered block toggles the turn.
    if (entry.activity !== undefined) {
      return `focus:toggle:${entry.activity.turn}`
    }
    // A Compact/Focus Work span / ambient Context cluster: the whole rendered
    // block (header AND its collapsed preview rows) toggles that span's
    // disclosure. The owner identity is the span/cluster OWNER message.
    if (entry.workOwner !== undefined) return `work:toggle:${this.identityToken(entry.workOwner)}`
    if (entry.clusterOwner !== undefined) return `cluster:toggle:${this.identityToken(entry.clusterOwner)}`
    const message = entry.message
    if (message === undefined) return 'inert'
    const token = this.identityToken(message)
    // PTC sub-call header rows win FIRST (their own disclosure is
    // independent of the root card).
    if (entry.subCallHits !== undefined) {
      const hit = entry.subCallHits.find(candidate => inMessage >= candidate.top && inMessage < candidate.top + candidate.height)
      if (hit !== undefined) return `ptc:${token}:${hit.subCallId}`
    }
    // Workflow card rows: EVERY row of the card consumes the click — a
    // row matching no hit is inert (it must never fall through to the
    // owner/card branch).
    if (entry.workflowHits !== undefined) {
      const hit = entry.workflowHits.find(candidate => inMessage >= candidate.top && inMessage < candidate.top + candidate.height)
      if (hit !== undefined) return workflowHitIdentity(hit.hit)
      return 'inert'
    }
    // Image occurrence rows: the info row's right-edge control folds THIS
    // occurrence, a visible body row opens the Viewer, and any other info
    // column is inert. The image rows win before the nearest container/card
    // so an expanded Tool card's image body never folds the card.
    const imageAction = this.imageRowActionAt(entry, inMessage, x)
    if (imageAction !== undefined) return imageAction.hitId
    // PR2.5: published-visual figure rows are their OWN action surface — a
    // painted verb is its intent, the thumbnail's real pixel body opens the
    // Viewer, and every other figure row is inert (never a card fold).
    const visualAction = this.visualRowActionAt(entry, inMessage, x)
    if (visualAction !== undefined) return visualAction.hitId
    // Delivered files (PR1): a painted `Details` / `Browse all` verb is its own
    // action surface; every other cell of a tail row is inert so it can never
    // fold the Assistant card.
    const deliverableAction = deliverableRowActionAt(entry, inMessage, x)
    if (deliverableAction !== undefined) return deliverableAction.hitId
    const actionCardAction = actionCardRowActionAt(entry, inMessage, x)
    if (actionCardAction !== undefined) return actionCardAction.hitId
    // Nearest semantic container from the PROJECTED ancestry: a foldable card
    // toggles ITSELF; every other process row collapses the nearest container
    // (nested Work beats the outer Thought).
    const container = nearestRowContainer(entry)
    if (container !== undefined) {
      if (isFoldableMessageDisclosure(message)) return `message:disclosure:${token}`
      return this.containerCollapseHitIdentity(container)
    }
    // The card-level toggle. Generic foldable message cards get a distinct
    // identity so the modal inspection whitelist can never reinterpret an
    // ordinary message toggle as a disclosure after a repaint.
    return isFoldableMessageDisclosure(message)
      ? `message:disclosure:${token}`
      : `message:toggle:${token}`
  }

  /** The per-row semantic hit identity of one container collapse target. */
  private containerCollapseHitIdentity(owner: TranscriptContainerOwner): string {
    if (owner.kind === 'focus-root') return `focus:collapse:${owner.turn}`
    if (owner.kind === 'work') return `work:collapse:${this.identityToken(owner.owner)}`
    return `cluster:collapse:${this.identityToken(owner.owner)}`
  }

  /** The press/release semantic identity of one long-user disclosure hit:
   * the durable message token or the stable pending key, ALWAYS qualified by
   * the direction. A stale press must never transfer an expand target to a
   * collapse target (or to a different pending row) that repainted onto the
   * same cell. */
  private userDisclosureHitIdentity(hit: UserDisclosureHit): string {
    if (hit.target.kind === 'durable') {
      return `user:${hit.action}:${this.identityToken(hit.target.message)}`
    }
    return `pending-user:${hit.action}:${hit.target.key}`
  }

  /** Stable per-object identity tokens for the fullscreen press-time
   * identity (mouse parity): content-derived kind+turn is NOT unique —
   * local shell cards all carry turn Infinity, parallel/sequential tool
   * calls can share kind+turn, and a NEW session can reuse the same turn
   * numbers — and the projection index shifts when a card is removed.
   * The token is assigned to the message/activity OBJECT (stable across
   * rebuilds, which reuse the same objects; activities are mutated in
   * place) and transferred on a running → settled replacement
   * (updateLocalMessage / updateLastLocalMessage), so the same logical
   * card keeps its identity across the object swap. */
  private readonly identityTokens = new WeakMap<object, number>()
  private identityTokenCounter = 0

  private identityToken(target: object): number {
    let token = this.identityTokens.get(target)
    if (token === undefined) {
      token = this.identityTokenCounter
      this.identityTokenCounter += 1
      this.identityTokens.set(target, token)
    }
    return token
  }

  /** The press-time semantic identity of a transcript row (mouse parity):
   * the message/activity/pending-user owner (kind + turn + the per-object
   * identity token, the stable pending key, or the entry index for truly
   * ownerless rows). Shared by the paint-snapshot commit and the release-click
   * validation so both sides compute the EXACT same identity string. */
  private fullscreenRowOwnerId(
    entry: { message?: TranscriptMessage; activity?: TurnActivity; pendingKey?: string; workOwner?: TranscriptMessage; clusterOwner?: TranscriptMessage; inheritedFoldSideId?: string },
    entryIndex: number,
  ): string {
    return entry.message !== undefined
      ? `msg:${entry.message.kind}:${'turn' in entry.message ? entry.message.turn : 0}:${this.identityToken(entry.message)}`
      : entry.activity !== undefined
        ? `activity:${entry.activity.turn}:${this.identityToken(entry.activity)}`
        : entry.pendingKey !== undefined
          ? `pending-user:${entry.pendingKey}`
          : entry.workOwner !== undefined
            ? `work:${this.identityToken(entry.workOwner)}`
            : entry.clusterOwner !== undefined
              ? `cluster:${this.identityToken(entry.clusterOwner)}`
              : entry.inheritedFoldSideId !== undefined
                ? `inherited-fold:${entry.inheritedFoldSideId}`
                : `entry:${entryIndex}`
  }

  /** The current Question frame's screen bounds, using the same footer and
   * frame rows as the existing Question click path. PR-D: the frame occupies
   * the shared editor seat, and the below widget zone is a pinned row
   * BETWEEN that seat and the footer — subtracting only the footer would
   * shift every option hit by the widget's height and answer the wrong
   * option. B4-B (Owner revision 2026-10-15): the on-demand Task Quick band
   * moved UNDER the whole footer — it is the LAST pinned row of the stack, so
   * the overlay region (the question frame included) still ends above it and
   * its painted height (divider included, from the alt screen's LAST PAINTED
   * box — never a live re-render) remains part of the same bottom offset. */
  private questionFrameBounds(question: QuestionState): { top: number; bottom: number } | undefined {
    const frame = question.frame
    if (frame === undefined) return undefined
    return this.seatFrameBounds(frame)
  }

  /** The screen bounds of one seat-owned frame (Question / Approval): the
   * bottom edge is the last painted pinned chrome below the shared editor seat
   * and the top edge is derived from the frame's own last render. */
  private seatFrameBounds(frame: { readonly rows: number }): { top: number; bottom: number } {
    const width = Math.max(1, this.terminal.columns)
    const footerHeight = this.footer.render(width).length
    const belowWidgetHeight = this.widgetsBelow.render(width).length
    const taskQuickHeight = this.fullscreen?.getPaintedBox(this.taskQuick)?.height ?? 0
    const bottom = this.terminal.rows - footerHeight - belowWidgetHeight - taskQuickHeight
    return { top: bottom - frame.rows, bottom }
  }

  /** The live owner of the collapsed Peek bar, auto-clearing stale state. */
  private activeModalPeek(): ModalPeekState | undefined {
    const peek = this.modalPeek
    if (peek === undefined) return undefined
    const clearStale = (): undefined => {
      this.clearModalPeekState()
      return undefined
    }
    if (this.activeScreen.mode !== 'fullscreen' || this.fullscreenScroll === undefined) {
      return clearStale()
    }
    if (peek.kind === 'question') {
      const owner = peek.owner
      if (this.activeQuestions !== owner || owner.flow.isPlanReviewFlow()
        || owner.frame === undefined || this.seatFallbackComponent() !== owner.frame) {
        return clearStale()
      }
      return peek
    }
    if (!this.approvals.isActive() || this.approvals.activeFrame() !== peek.owner
      || this.seatFallbackComponent() !== peek.owner) {
      return clearStale()
    }
    return peek
  }

  /** Enter the one-line Peek state for an owned, focused ordinary modal. */
  private enterModalPeek(): void {
    if (this.activeScreen.mode !== 'fullscreen' || this.fullscreenScroll === undefined) return
    const question = this.activeQuestions
    if (question !== undefined) {
      if (question.flow.isPlanReviewFlow()) return
      const frame = question.frame
      if (frame === undefined) return
      if (!this.ownsPhysicalKeyboard(frame) || this.overlayBlocksTranscriptPointer()) return
      this.modalPeek = { kind: 'question', owner: question }
    } else if (this.approvals.isActive()) {
      const frame = this.approvals.activeFrame()
      if (frame === undefined) return
      if (!this.ownsPhysicalKeyboard(frame) || this.overlayBlocksTranscriptPointer()) return
      this.modalPeek = { kind: 'approval', owner: frame }
    } else {
      return
    }
    this.clearFullscreenPointerGestures()
    this.syncQueueLayout(this.terminal.columns, this.terminal.rows)
    this.requestRender()
  }

  /** Leave Peek while keeping the same mounted modal and its state. */
  private exitModalPeek(repaint: boolean): void {
    this.clearModalPeekState()
    this.clearFullscreenPointerGestures()
    this.syncQueueLayout(this.terminal.columns, this.terminal.rows)
    if (repaint) this.requestRender()
  }

  /** Drop Peek ownership and its press latch without repainting. */
  private clearModalPeekState(): void {
    this.modalPeek = undefined
    this.clearPointerGestureIf('modal-peek')
  }

  /** Toggle Peek for a live ordinary modal in Fullscreen only. */
  private toggleModalPeek(): void {
    if (this.activeModalPeek() !== undefined) {
      this.exitModalPeek(true)
      return
    }
    this.enterModalPeek()
  }

  /** Copy the active Question or Approval as Markdown through the clipboard owner. */
  private copyActiveModalMarkdown(): void {
    const question = this.activeQuestions
    if (question !== undefined) {
      this.copyWorkspaceText(formatQuestionMarkdown(
        question.flow.questionsForMarkdown(),
        question.flow.draftSnapshot(),
      ))
      return
    }
    if (this.approvals.isActive()) {
      const request = this.approvals.activeRequest()
      if (request === undefined) return
      this.copyWorkspaceText(formatApprovalMarkdown(request))
    }
  }

  /** Move the fullscreen transcript viewport by a signed row delta. */
  private scrollFullscreenTranscriptBy(delta: number): void {
    const scroll = this.fullscreenScroll
    if (scroll === undefined) return
    scroll.updateLayout(this.transcriptContentHeight, scroll.viewportHeight, () => this.requestRender())
    scroll.scrollBy(delta)
    this.requestRender()
  }

  /** Jump the fullscreen transcript viewport to its start or end. */
  private scrollFullscreenTranscriptEdge(edge: 'start' | 'end'): void {
    const scroll = this.fullscreenScroll
    if (scroll === undefined) return
    scroll.updateLayout(this.transcriptContentHeight, scroll.viewportHeight, () => this.requestRender())
    if (edge === 'start') scroll.scrollToStart()
    else scroll.scrollToEnd()
    this.requestRender()
  }

  /**
   * Fullscreen Question wheel: a wheel while an ordinary Question frame owns
   * the visible seat belongs to the QUESTION, never to the transcript behind
   * it. A wheel over the painted body scrolls that body by the configured
   * line delta; every other wheel while the question is front is consumed as
   * inert chrome. The official plan-review branch keeps its own reading path
   * and returns `undefined` here.
   */
  private handleQuestionWheel(data: string): TuiInputListenerResult | undefined {
    if (this.activeScreen.mode !== 'fullscreen') return undefined
    const wheel = parseModalWheel(data)
    if (wheel === undefined) return undefined
    const state = this.activeQuestions
    if (state === undefined) return undefined
    // PlanReview owns its own reading/feedback step machine: the generic
    // question wheel must never invent a second scroll owner there.
    if (state.flow.isPlanReviewFlow()) return undefined
    const frame = state.frame
    if (frame === undefined) return undefined
    // Only the CURRENT seat occupant may scroll, and only while it really
    // holds the physical input seat: a focused managed overlay raised above
    // the modal owns its own pointer plane, so the Question must not swallow
    // its wheel (the fork's overlay dispatch handles it).
    if (this.seatFallbackComponent() !== frame || !this.ownsPhysicalKeyboard(frame)) return undefined
    this.clearPointerGestureIf('modal-peek')
    this.clearExitConfirmation()
    // A frame that has not rendered at the current terminal size has no
    // authoritative body geometry: consume the wheel here so it can never
    // fall through and scroll the transcript behind the modal.
    if (this.terminal.columns !== frame.termColumns || this.terminal.rows !== frame.termRows) {
      return { consume: true }
    }
    const bounds = this.questionFrameBounds(state)
    if (bounds === undefined) return { consume: true }
    const width = Math.max(1, this.terminal.columns)
    if (wheel.y < bounds.top) {
      if (this.overlayBlocksTranscriptPointer()) return { consume: true }
      this.clearPointerGestureIf('question-transcript')
      return undefined
    }
    if (this.activeModalPeek() !== undefined) return { consume: true }
    if (wheel.y >= bounds.bottom || wheel.x < 2 || wheel.x >= width - 2) return { consume: true }
    if (state.flow.wheelBy(wheel.direction * this.wheelScrollLines, wheel.y - bounds.top - 1)) {
      this.requestRender()
    }
    return { consume: true }
  }

  /**
   * Fullscreen approval wheel: a wheel over the painted body viewport scrolls
   * the sheet; any other wheel while the blocking sheet is active is inert (the
   * modal's pointer plane owns it). Regular never calls this — it has no
   * approval pointer surface at all.
   */
  private handleApprovalWheel(data: string): TuiInputListenerResult | undefined {
    if (this.activeScreen.mode !== 'fullscreen' || !this.approvals.isActive()) return undefined
    const wheel = parseModalWheel(data)
    if (wheel === undefined) return undefined
    const frame = this.approvals.activeFrame()
    if (frame === undefined) return { consume: true }
    // Only the CURRENT seat occupant may scroll: a Question/Save/newer blocker
    // can outrank an active-but-hidden Approval, and the wheel must stay on the
    // visible owner's existing path instead of mutating the hidden sheet.
    if (this.seatFallbackComponent() !== frame || !this.ownsPhysicalKeyboard(frame)) return undefined
    this.clearPointerGestureIf('modal-peek')
    this.clearExitConfirmation()
    const width = Math.max(1, this.terminal.columns)
    if (this.terminal.columns !== frame.termColumns || this.terminal.rows !== frame.termRows) {
      return { consume: true }
    }
    const bounds = this.seatFrameBounds(frame)
    if (wheel.y < bounds.top) {
      if (this.overlayBlocksTranscriptPointer()) return { consume: true }
      this.clearPointerGestureIf('approval-transcript')
      return undefined
    }
    if (this.activeModalPeek() !== undefined) return { consume: true }
    if (wheel.y >= bounds.bottom || wheel.x < 2 || wheel.x >= width - 2) return { consume: true }
    if (frame.wheelBy(wheel.direction * this.wheelScrollLines, wheel.y - bounds.top - 1, wheel.x - 2)) {
      this.requestRender()
    }
    return { consume: true }
  }

  /** A hit identity that is safe to inspect while a response modal owns
   * the screen. This is an explicit positive allowlist: only presentation or
   * disclosure targets pass, while workflow viewers/actions and unknown hits
   * remain inert. */
  private isModalInspectionSafeHit(hitId: string): boolean {
    return isModalInspectionSafeHit(hitId)
  }

  /** Apply one already-fenced modal inspection hit. The caller has checked
   * the painted and current semantic identities; this helper intentionally
   * has no fallback to the ordinary fullscreen action ladder. */
  private applyModalInspectionHit(entry: FullscreenRowEntry, entryIndex: number, inMessage: number, x: number): void {
    const nextVisible = this.nextVisibleRowEntry(entryIndex)
    if (entry.userDisclosureHits !== undefined) {
      const hit = userDisclosureHitAt(entry, inMessage)
      if (hit !== undefined) this.transcriptDisclosure.applyUserDisclosureHit(hit)
      return
    }
    if (entry.hasTrailingSpacer && inMessage === entry.height - 1) {
      const owner = blankRowContainerCollapseOwner(entry, nextVisible)
      if (owner !== undefined) this.collapseRowContainer(owner)
      return
    }
    if (entry.activity !== undefined) {
      this.toggleFocusTurn(entry.activity.turn)
      return
    }
    // Compact Work / ambient Context cluster disclosures are proven read-only:
    // they participate in the modal inspection plane exactly like the Focus
    // root and the generic foldable cards.
    if (entry.workOwner !== undefined) {
      this.toggleWorkSpan(entry.workOwner)
      return
    }
    if (entry.clusterOwner !== undefined) {
      this.toggleContextCluster(entry.clusterOwner)
      return
    }
    const message = entry.message
    if (message === undefined) return
    if (entry.subCallHits !== undefined) {
      const hit = entry.subCallHits.find(candidate => inMessage >= candidate.top && inMessage < candidate.top + candidate.height)
      if (hit !== undefined) {
        this.toggleSubCallExpanded(hit.subCallId)
        return
      }
    }
    if (entry.workflowHits !== undefined) {
      const hit = entry.workflowHits.find(candidate => inMessage >= candidate.top && inMessage < candidate.top + candidate.height)
      if (hit !== undefined && (hit.hit.kind === 'run' || hit.hit.kind === 'phase')) {
        this.handleWorkflowHit(hit.hit)
      }
      return
    }
    // Image rows are resolved by column: only the info control is inspection-
    // safe (the whitelist rejected a body view before this point).
    const imageAction = this.imageRowActionAt(entry, inMessage, x)
    if (imageAction !== undefined) {
      if (imageAction.kind === 'collapse') {
        this.transcriptDisclosure.toggleAttachmentCollapsed(imageAction.occurrence.message, imageAction.occurrence.imageIndex)
      }
      return
    }
    const container = nearestRowContainer(entry)
    if (container !== undefined) {
      if (isFoldableMessageDisclosure(message)) this.toggleMessageExpanded(message)
      else this.collapseRowContainer(container)
      return
    }
    this.toggleMessageExpanded(message)
  }

  private fullscreenTodoHit(
    snapshot: {
      termRows: number
      footerHeight: number
      editorHeight: number
      workingHeight: number
      queueHeight: number
      worktreeDockHeight: number
      goalHeight: number
      todoHeight: number
      dockHeight: number
      widgetAboveHeight: number
      widgetBelowHeight: number
      taskQuickHeight: number
      draftPreviewHeight: number
    },
    y: number,
  ): 'todo:dock' | 'todo:panel' | undefined {
    // PR-D: the stack order from the screen bottom is task Quick, footer,
    // below widget zone, editor seat, above widget zone, working, queue,
    // goal, todo, dock (B4-B moved the band under the whole footer — it is
    // the LAST pinned row, so it stays FIRST in this bottom-anchored offset
    // and its height is the painted band including the separator).
    const todoBottom = Math.max(0, Math.min(snapshot.termRows,
      snapshot.termRows - snapshot.taskQuickHeight - snapshot.footerHeight
      - snapshot.widgetBelowHeight
      - snapshot.editorHeight
      - snapshot.draftPreviewHeight
      - snapshot.widgetAboveHeight - snapshot.workingHeight
      - snapshot.queueHeight - snapshot.goalHeight))
    const todoTop = fullscreenTodoTop(snapshot)
    if (snapshot.dockHeight > 0 && y >= todoTop - snapshot.dockHeight && y < todoTop) return 'todo:dock'
    if (todoTop < todoBottom && y >= todoTop && y < todoBottom) return 'todo:panel'
    return undefined
  }

  /** Record one blocking-owner inspection press against the last painted
   * snapshot. The owner identity is stored with the gesture so a
   * settle/replacement cannot hand the release to another owner. `x` is
   * consulted for the image info control (its painted column span), exactly
   * like the normal fullscreen path. */
  private beginModalTranscriptInspection<T extends object>(owner: T, y: number, x: number): ModalTranscriptGesture<T> | undefined {
    const snapshot = this.fullscreenPaintSnapshot
    if (snapshot === undefined) return undefined
    if (this.terminal.columns !== snapshot.columns || this.terminal.rows !== snapshot.termRows) return undefined
    const todoHit = this.fullscreenTodoHit(snapshot, y)
    if (todoHit !== undefined) {
      if (this.dockOverlays.timelineOwnsDockOrOverlay()) return undefined
      return {
        owner,
        ownerId: todoHit,
        row: 0,
        hitId: 'todo',
        columns: snapshot.columns,
        termRows: snapshot.termRows,
        target: 'todo',
      }
    }
    const cell = resolveFullscreenTranscriptCell(y, snapshot)
    if (cell === undefined) return undefined
    const painted = snapshot.rows[cell.entryIndex]!
    const imageHit = resolvePaintedImageRowHit(painted.imageHits, cell.inMessage, x)
    const hitId = imageHit?.hitId ?? painted.hits[cell.inMessage] ?? 'inert'
    if (!this.isModalInspectionSafeHit(hitId)) return undefined
    return {
      owner,
      ownerId: painted.ownerId,
      row: cell.inMessage,
      hitId,
      columns: snapshot.columns,
      termRows: snapshot.termRows,
      ...(imageHit === undefined ? {} : { imageSpan: imageHit.span }),
      target: 'transcript',
    }
  }

  /** Resolve one screen row against the LAST-PAINTED composer preview band
   * (image UX PR1). `undefined` means the row is not part of the band; a
   * band without a removal control returns an empty `removes` array (inert).
   * The band is pinned chrome above the editor seat, so its top is
   * derived from the same painted heights as the layout, never a live
   * re-render. */
  private draftPreviewHitAt(y: number): {
    top: number
    removes: readonly DraftPreviewRemoveHit[]
    columns: number
    termRows: number
  } | undefined {
    const snapshot = this.fullscreenPaintSnapshot
    if (snapshot === undefined) return undefined
    if (snapshot.columns !== this.terminal.columns || snapshot.termRows !== this.terminal.rows) return undefined
    if (snapshot.draftPreviewHeight <= 0) return undefined
    const hitHeight = snapshot.draftPreviewHitHeight
    if (hitHeight <= 0) return undefined
    // The component's own last-painted box is authoritative: the pinned band
    // can include a leading blank row, so a sibling-height reconstruction can
    // be off by one after a composer repaint.
    const hitTop = snapshot.draftPreviewTop
    if (y < hitTop || y >= hitTop + hitHeight) return undefined
    return {
      top: hitTop,
      removes: snapshot.draftPreviewRemoves ?? [],
      columns: snapshot.columns,
      termRows: snapshot.termRows,
    }
  }

  /** Complete one blocking-owner inspection click with the same live semantic
   * re-check as the normal fullscreen path. The snapshot supplies what the
   * user pressed; the refreshed live row map proves that target still means
   * the same disclosure before any action runs. */
  private completeModalTranscriptInspection<T extends object>(pressed: ModalTranscriptGesture<T>, y: number, x: number): void {
    const snapshot = this.fullscreenPaintSnapshot
    if (snapshot === undefined) return
    if (this.terminal.columns !== snapshot.columns || this.terminal.rows !== snapshot.termRows) return
    if (snapshot.columns !== pressed.columns || snapshot.termRows !== pressed.termRows) return
    if (pressed.target === 'todo') {
      if (this.dockOverlays.timelineOwnsDockOrOverlay()) return
      const todoHit = this.fullscreenTodoHit(snapshot, y)
      if (todoHit !== pressed.ownerId) return
      if (todoHit === 'todo:dock') this.toggleTodoPanel()
      else this.handleTodoPanelClick()
      return
    }
    this.transcriptProjection.refreshMessageRows()
    const cell = resolveFullscreenTranscriptCell(y, {
      headerHeight: snapshot.headerHeight,
      welcomeHeight: snapshot.welcomeHeight,
      scrollTop: snapshot.scrollTop,
      viewportHeight: snapshot.viewportHeight,
      rows: this.messageRows,
    })
    if (cell === undefined) return
    const entry = this.messageRows[cell.entryIndex]
    if (entry === undefined) return
    const ownerId = this.fullscreenRowOwnerId(entry, cell.entryIndex)
    const hitId = this.fullscreenRowHitIdentity(entry, cell.inMessage, this.nextVisibleRowEntry(cell.entryIndex), x)
    const imageAction = this.imageRowActionAt(entry, cell.inMessage, x)
    const sameImageSpan = pressed.imageSpan === undefined
      ? imageAction === undefined
      : imageAction !== undefined
        && imageAction.span.startCol === pressed.imageSpan.startCol
        && imageAction.span.endCol === pressed.imageSpan.endCol
    if (!this.isModalInspectionSafeHit(hitId)
      || pressed.ownerId !== ownerId
      || pressed.row !== cell.inMessage
      || pressed.hitId !== hitId
      || !sameImageSpan) return
    this.applyModalInspectionHit(entry, cell.entryIndex, cell.inMessage, x)
  }

  private beginQuestionTranscriptInspection(question: QuestionState, y: number, x: number): void {
    const gesture = this.beginModalTranscriptInspection(question, y, x)
    if (gesture !== undefined) this.pointerGesture = { kind: 'question-transcript', gesture }
  }

  private completeQuestionTranscriptInspection(question: QuestionState, y: number, x: number): void {
    const pressed = this.pointerGestureOf('question-transcript')
    this.clearPointerGestureIf('question-transcript')
    if (pressed === undefined || pressed.owner !== question) return
    this.completeModalTranscriptInspection(pressed, y, x)
  }

  private beginApprovalTranscriptInspection(frame: ApprovalSheetFrame, y: number, x: number): void {
    const gesture = this.beginModalTranscriptInspection(frame, y, x)
    if (gesture !== undefined) this.pointerGesture = { kind: 'approval-transcript', gesture }
  }

  private completeApprovalTranscriptInspection(frame: ApprovalSheetFrame, y: number, x: number): void {
    const pressed = this.pointerGestureOf('approval-transcript')
    this.clearPointerGestureIf('approval-transcript')
    if (pressed === undefined || pressed.owner !== frame) return
    this.completeModalTranscriptInspection(pressed, y, x)
  }

  /**
   * Map a fullscreen click (0-based screen cell, from the alt screen's
   * onCellClick) onto a transcript message and toggle its individual
   * expansion — the web's click-to-disclose behavior for one card at a time.
   * Fullscreen Focus disclosures are mouse-owned: the per-card override
   * decides, and the Ctrl+O keyboard fold does not pierce them.
   */
  private handleFullscreenPress(x: number, y: number): void {
    this.clearFullscreenPointerGestures()
    // A pixel body that was painted after the last snapshot commit changes the
    // row-hit map without any chrome change. Re-commit the row geometry before
    // resolving this press, so the press-time identity is the one the user
    // actually clicked instead of a stale inert row.
    // Image UX PR1: the composer preview band is pinned chrome above the
    // editor. A modal owner or a capturing overlay consumes it as inert
    // (never a hidden draft edit); only the last-painted `×` cell starts a
    // removal gesture that the release re-proves against the same snapshot.
    const preview = this.draftPreviewHitAt(y)
    if (preview !== undefined) {
      // PR2/F3: a held draft's preview band is display-only — a press never
      // arms a removal gesture against the submitted document.
      if (!this.draftWriteAdmitted()) return
      if (this.activeQuestions !== undefined || this.approvals.isActive()) return
      if (this.overlayBlocksTranscriptPointer() || this.transcriptSearch.searchOverlayCoversCell(x, y)) return
      const row = y - preview.top
      const remove = preview.removes.find(candidate =>
        candidate.row === row
        && x >= candidate.startCol && x < candidate.endCol)
      if (remove !== undefined) {
        this.pointerGesture = {
          kind: 'draft-preview',
          gesture: {
            remove,
            columns: preview.columns,
            termRows: preview.termRows,
            viewerGeneration: this.viewerGeneration,
          },
        }
      }
      return
    }
    // The press half of a same-cell click: while a question owns the
    // modal front, record the flow's press-time semantic identity (the
    // release click in handleFullscreenClick validates it — a question
    // advance / repaint between press and release must never transfer
    // the click to a different target).
    const question = this.activeQuestions
    if (question !== undefined) {
      // The question owns the response frame: its fixed surface remains local,
      // while a separate Question-owned latch may name one proven
      // presentation/inspection target outside the frame.
      const frame = question.frame
      // A question being remounted has no authoritative frame yet; consume
      // the press rather than guessing background geometry.
      if (frame === undefined) return
      if (this.overlayBlocksTranscriptPointer() || !this.ownsPhysicalKeyboard(frame)) {
        return
      }
      // A stale-geometry press cannot name a valid target: consume any prior
      // gesture so a later release can never match it.
      if (this.terminal.rows !== frame.termRows || this.terminal.columns !== frame.termColumns) return
      const width = this.terminal.columns
      const bounds = this.questionFrameBounds(question)
      if (bounds === undefined) return
      if (y >= bounds.top && y < bounds.bottom) {
        if (this.activeModalPeek()?.owner === question && x >= 0 && x < width) {
          this.pointerGesture = {
            kind: 'modal-peek',
            gesture: {
              owner: question,
              columns: this.terminal.columns,
              termRows: this.terminal.rows,
              row: y,
            },
          }
          return
        }
        if (x >= 2 && x <= width - 3) {
          const gesture = question.flow.beginMousePress(y - bounds.top - 1, x - 2)
          if (gesture !== undefined) this.pointerGesture = { kind: 'question-press', gesture }
        }
        return
      }
      this.beginQuestionTranscriptInspection(question, y, x)
      return
    }
    // The approval action sheet owns the modal front in fullscreen: only its
    // LAST-PAINTED action cells are decision targets, and an outside press may
    // name only the modal-safe transcript inspection hit (never a workflow
    // action or an ordinary background click).
    if (this.approvals.isActive()) {
      const frame = this.approvals.activeFrame()
      if (frame === undefined) return
      if (this.overlayBlocksTranscriptPointer() || !this.ownsPhysicalKeyboard(frame)) {
        return
      }
      if (this.terminal.rows !== frame.termRows || this.terminal.columns !== frame.termColumns) return
      const bounds = this.seatFrameBounds(frame)
      if (y >= bounds.top && y < bounds.bottom) {
        const width = this.terminal.columns
        if (this.activeModalPeek()?.owner === frame && x >= 0 && x < width) {
          this.pointerGesture = {
            kind: 'modal-peek',
            gesture: {
              owner: frame,
              columns: this.terminal.columns,
              termRows: this.terminal.rows,
              row: y,
            },
          }
          return
        }
        if (x >= 2 && x <= width - 3) {
          const gesture = frame.beginMousePress(y - bounds.top - 1, x - 2)
          if (gesture !== undefined) this.pointerGesture = { kind: 'approval-press', gesture: { frame, gesture } }
        }
        return
      }
      this.beginApprovalTranscriptInspection(frame, y, x)
      return
    }
    // Any OTHER CAPTURING overlay owns the press: no transcript / dock /
    // todo identity below is reachable (the click is inert behind it). A
    // nonCapturing notice is non-modal, so background clicks still resolve.
    if (this.overlayBlocksTranscriptPointer()) {
      return
    }
    if (this.activeSaveLocation !== undefined) {
      return
    }
    if (this.dockOverlays.handleWorktreeDockPress(x, y)) return
    // PR3: the root Footer's whole painted box is a first-party navigation
    // surface. A press inside it either starts the ONE footer gesture or is
    // inert — it never falls through to the transcript/todo ladder.
    if (this.beginFooterPress(x, y)) return
    // The press resolves ONLY against the last-painted frame snapshot
    // (committed by the trailing paint-commit probe at the frame
    // boundary): no render() call, no refresh — a re-measure between
    // paint and press would hand the click to a target the user never
    // saw (the seat's render() in particular would refresh its
    // mouseLayout cache and defeat the pre-repaint fence).
    const snapshot = this.fullscreenPaintSnapshot
    if (snapshot === undefined) {
      return
    }
    // Stale-geometry guard: the snapshot is the LAST PAINTED frame; a
    // press at a terminal size no frame has been drawn at yet cannot
    // name a target (the release would resolve a projection the user
    // never saw).
    if (this.terminal.columns !== snapshot.columns || this.terminal.rows !== snapshot.termRows) {
      return
    }
    // The pinned viewer subject bar's `‹ back` glyph is the ONE navigable cell
    // of that chrome row (viewer UX plan §6.2): it is resolved against the
    // PAINTED band recorded by the frame commit, never against a live
    // re-render, and it carries the viewer subject + generation so the release
    // can prove the SAME child is still displayed. A passthrough search box
    // that actually covers the cell owns the press instead.
    const viewerBack = snapshot.viewerBack
    if (viewerBack !== undefined && y === viewerBack.top && x < viewerBack.cells
      && !this.transcriptSearch.searchOverlayCoversCell(x, y)) {
      this.pointerGesture = {
        kind: 'fullscreen-cell',
        gesture: {
          ownerId: viewerBackOwnerId(viewerBack),
          row: 0,
          hitId: VIEWER_BACK_HIT,
          columns: snapshot.columns,
          termRows: snapshot.termRows,
        },
      }
      return
    }
    // The todo dock/panel is ONE semantic target (the first click MUTATES
    // the layout — the dock vanishes, the panel takes its rows): record
    // the todo identity so a release on the repainted panel still acts.
    // The dock and the panel are DISTINCT press identities (they run
    // different actions — toggleTodoPanel vs handleTodoPanelClick): a
    // keyboard todo-toggle between press and release repaints the dock
    // into the panel, and the same cell must not run the panel action
    // for a dock press.
    const todoHit = this.fullscreenTodoHit(snapshot, y)
    if (todoHit !== undefined) {
      if (this.dockOverlays.timelineOwnsDock()) {
        const dockRow = fullscreenTodoTop(snapshot) - snapshot.dockHeight
        if (todoHit === 'todo:panel' || y !== dockRow) return
      }
      this.pointerGesture = {
        kind: 'fullscreen-cell',
        gesture: {
          ownerId: todoHit,
          row: 0,
          hitId: 'todo',
          columns: snapshot.columns,
          termRows: snapshot.termRows,
        },
      }
      return
    }
    // Transcript cells: record the press-time semantic identity (the
    // message/activity owner + the block-relative row + the row's per-row
    // SEMANTIC hit identity) so a release on a repainted projection
    // cannot activate whatever moved onto the cell. Image rows additionally
    // record the pressed COLUMN SPAN (the info control range or the body
    // row's full span) so a release can prove the same actionable segment.
    const cell = resolveFullscreenTranscriptCell(y, snapshot)
    if (cell !== undefined) {
      const painted = snapshot.rows[cell.entryIndex]!
      const imageHit = resolvePaintedImageRowHit(painted.imageHits, cell.inMessage, x)
      const visualHit = this.resolvePaintedVisualRowHit(painted.visualHits, cell.inMessage, x)
      const deliverableHit = resolvePaintedDeliverableRowHit(painted.deliverableHits, cell.inMessage, x)
      const actionCardHit = resolvePaintedActionCardRowHit(painted.actionCardHits, cell.inMessage, x)
      if (actionCardHit !== undefined && this.activeSaveLocation !== undefined) {
        return
      }
      this.pointerGesture = {
        kind: 'fullscreen-cell',
        gesture: {
          ownerId: painted.ownerId,
          row: cell.inMessage,
          hitId: imageHit?.hitId ?? visualHit?.hitId ?? deliverableHit?.hitId ?? actionCardHit?.hitId ?? painted.hits[cell.inMessage] ?? 'inert',
          columns: snapshot.columns,
          termRows: snapshot.termRows,
          ...(imageHit === undefined ? {} : { imageSpan: imageHit.span }),
          ...(visualHit === undefined ? {} : { visualSpan: visualHit.span }),
          ...(deliverableHit === undefined ? {} : { deliverableSpan: deliverableHit.span }),
          ...(actionCardHit === undefined ? {} : { actionCardSpan: actionCardHit.span }),
        },
      }
      return
    }
  }

  /** Whether a visible modal overlay blocks fullscreen transcript pointer
   * inspection gestures. The transcript-search box is the ONE exception (fork
   * seam X058): it is a viewport-passthrough overlay, so while it is the ONLY
   * VISIBLE modal the background inspection clicks stay live. Any other modal —
   * including one that SUPPRESSES the search box (the box itself is then
   * hidden) — blocks exactly as before. */
  private overlayBlocksTranscriptPointer(): boolean {
    if (!this.overlayBroker.hasVisibleModalOverlay()) return false
    return !this.transcriptSearch.searchOverlayIsOnlyVisibleModal()
  }

  private handleFullscreenClick(x: number, y: number): void {
    // PR3: a press that began on the root Footer can only complete or
    // reject the SAME footer target. The latch is cleared FIRST, before any
    // callback, and the release never falls into the modal/transcript
    // ladders — a modal that opened between press and release makes this
    // release inert, not a click on the modal.
    const pressedFooter = this.pointerGestureOf('footer')
    if (pressedFooter !== undefined) {
      this.clearPointerGestureIf('footer')
      // A completed footer release consumes the fork's same-word click
      // history: the navigation control must never inherit the text-selection
      // double-click window, or a close-and-reopen within 500 ms would be
      // swallowed as a word selection. The fork's shared resetTextSelection
      // seam clears both; sibling click paths are untouched.
      pressedFooter.screen.resetTextSelection()
      this.completeFooterPress(pressedFooter, x, y)
      return
    }
    // Image UX PR1: complete a composer-preview `×` gesture before the
    // transcript/modal ladders. The pressed occurrence must still occupy the
    // exact same painted row/columns and draft text; a repaint, a draft edit
    // or a newly opened modal drops the gesture without acting.
    const pressedPreview = this.pointerGestureOf('draft-preview')
    if (pressedPreview !== undefined) {
      this.clearPointerGestureIf('draft-preview')
      if (pressedPreview.viewerGeneration !== this.viewerGeneration) return
      if (this.activeQuestions !== undefined || this.approvals.isActive()) return
      if (this.overlayBlocksTranscriptPointer() || this.transcriptSearch.searchOverlayCoversCell(x, y)) return
      const preview = this.draftPreviewHitAt(y)
      if (preview === undefined) return
      if (preview.columns !== pressedPreview.columns || preview.termRows !== pressedPreview.termRows) return
      const pressed = pressedPreview.remove
      const current = preview.removes.find(candidate =>
        candidate.imageId === pressed.imageId
        && candidate.ordinal === pressed.ordinal
        && candidate.startOffset === pressed.startOffset
        && candidate.endOffset === pressed.endOffset
        && candidate.draftText === pressed.draftText)
      if (current === undefined) return
      if (y - preview.top !== current.row) return
      if (x < current.startCol || x >= current.endCol) return
      this.removeDraftPreviewOccurrence(current)
      return
    }
    // A question owns the modal front: clicks inside its frame (the editor
    // seat, pinned above the footer) route to the flow — option rows select,
    // the body scroll marker toggles the expanded region. The seat's screen
    // range is derived from the bottom: footer height + the frame's last
    // rendered height.
    const question = this.activeQuestions
    if (question !== undefined) {
      // The question owns the modal front. Its frame keeps the existing
      // editor-seat click behavior; outside the frame only the separately
      // fenced transcript disclosure gesture is eligible.
      this.clearPointerGestureIf('fullscreen-cell')
      const frame = question.frame
      // A question being remounted has no authoritative frame yet; consume
      // the release rather than guessing background geometry.
      if (frame === undefined) {
        this.clearPointerGestureIf('modal-peek', 'question-press', 'question-transcript')
        return
      }
      if (this.overlayBlocksTranscriptPointer() || !this.ownsPhysicalKeyboard(frame)) {
        this.clearPointerGestureIf('modal-peek', 'question-press', 'question-transcript')
        return
      }
      // A stale-geometry release cannot act against either the question or
      // the background frame.
      if (this.terminal.rows !== frame.termRows || this.terminal.columns !== frame.termColumns) {
        this.clearPointerGestureIf('modal-peek', 'question-press', 'question-transcript')
        return
      }
      const width = this.terminal.columns
      const bounds = this.questionFrameBounds(question)
      if (bounds === undefined) {
        this.clearPointerGestureIf('modal-peek', 'question-press', 'question-transcript')
        return
      }
      if (y >= bounds.top && y < bounds.bottom) {
        const peek = this.activeModalPeek()
        if (peek?.kind === 'question' && peek.owner === question && x >= 0 && x < width) {
          const peekPressed = this.pointerGestureOf('modal-peek')
          this.clearPointerGestureIf('modal-peek', 'question-press', 'question-transcript')
          if (peekPressed !== undefined
            && peekPressed.owner === question
            && peekPressed.columns === this.terminal.columns
            && peekPressed.termRows === this.terminal.rows
            && peekPressed.row === y) {
            this.exitModalPeek(true)
          }
          return
        }
        // Inside the frame: its side borders + padding occupy columns 0-1
        // and the last two; content rows start below the top border.
        const gesture = this.pointerGestureOf('question-press')
        this.clearPointerGestureIf('modal-peek', 'question-press', 'question-transcript')
        if (x >= 2 && x <= width - 3) {
          // The flow's content starts at seat column 2 (borders + padding);
          // the flow validates the exact press-time question identity.
          question.flow.completeMouseClick(gesture, y - bounds.top - 1, x - 2)
          this.requestRender()
        }
        return
      }
      this.clearPointerGestureIf('question-press')
      this.completeQuestionTranscriptInspection(question, y, x)
      return
    }
    // Approval owns the modal front: a release inside the action sheet may run
    // only the action segment recorded at press time of THIS SAME frame; an
    // outside release may complete only the modal-safe inspection gesture.
    if (this.approvals.isActive()) {
      this.clearPointerGestureIf('fullscreen-cell')
      const frame = this.approvals.activeFrame()
      const pressed = this.pointerGestureOf('approval-press')
      this.clearPointerGestureIf('approval-press')
      if (frame === undefined) {
        this.clearPointerGestureIf('modal-peek', 'approval-transcript')
        return
      }
      if (this.overlayBlocksTranscriptPointer() || !this.ownsPhysicalKeyboard(frame)) {
        this.clearPointerGestureIf('modal-peek', 'approval-transcript')
        return
      }
      if (this.terminal.rows !== frame.termRows || this.terminal.columns !== frame.termColumns) {
        this.clearPointerGestureIf('modal-peek', 'approval-transcript')
        return
      }
      const bounds = this.seatFrameBounds(frame)
      const width = this.terminal.columns
      if (y >= bounds.top && y < bounds.bottom) {
        const peek = this.activeModalPeek()
        if (peek?.kind === 'approval' && peek.owner === frame && x >= 0 && x < width) {
          const peekPressed = this.pointerGestureOf('modal-peek')
          this.clearPointerGestureIf('modal-peek', 'approval-transcript')
          if (peekPressed !== undefined
            && peekPressed.owner === frame
            && peekPressed.columns === this.terminal.columns
            && peekPressed.termRows === this.terminal.rows
            && peekPressed.row === y) {
            this.exitModalPeek(true)
          }
          return
        }
        const gesture = pressed !== undefined && pressed.frame === frame ? pressed.gesture : undefined
        this.clearPointerGestureIf('modal-peek', 'approval-transcript')
        if (x >= 2 && x <= width - 3 && gesture !== undefined) {
          frame.completeMouseClick(gesture, y - bounds.top - 1, x - 2)
          this.requestRender()
        }
        return
      }
      this.completeApprovalTranscriptInspection(frame, y, x)
      return
    }
    this.clearPointerGestureIf('approval-press', 'approval-transcript', 'modal-peek', 'question-press', 'question-transcript')
    // Any OTHER managed overlay (search / settings / extension overlays) owns
    // the click: with one up, NO transcript / dock / todo interaction below is
    // reachable — concrete rows AND the blank-row fallback stay inert behind it
    // (plan §17/§23.7). The question/approval frames above are the only seat
    // owners that route clicks themselves. Any pre-overlay todo/transcript
    // gesture is dead (a cross-mode close before the release must not resurrect
    // it on the background surface). A nonCapturing notice is non-modal and
    // does not own the release.
    if (this.overlayBlocksTranscriptPointer()) {
      this.clearPointerGestureIf('fullscreen-cell')
      return
    }
    if (this.activeSaveLocation !== undefined) {
      this.clearPointerGestureIf('fullscreen-cell')
      return
    }
    // PR3: a click inside the painted Footer box that did not begin with a
    // matching footer press is inert — never a transcript/todo fall-through.
    // A completed footer-box release consumes the fork's same-word click
    // history as well: its press armed the multi-click counter, and the
    // footer must never feed the text-selection double-click window.
    if (this.isInertFooterClickCell(x, y)) {
      this.clearPointerGestureIf('fullscreen-cell')
      this.footerPaintedProjection?.screen.resetTextSelection()
      return
    }
    // The region determination uses the SAME last-painted snapshot as the
    // press (the fork's click detection already restricted the release to
    // the pressed cell): no render() call here either — the seat's
    // render() in particular would refresh its mouseLayout cache and
    // defeat the pre-repaint fence for the NEXT gesture.
    const snapshot = this.fullscreenPaintSnapshot
    if (snapshot === undefined) {
      // The identity-fence invariant is literal: every click consumes the
      // stale latch before any early return (a retained latch must never
      // survive a click that could not resolve it).
      this.clearPointerGestureIf('fullscreen-cell')
      return
    }
    // Stale-geometry guard (mirrors the press path): the snapshot is the
    // LAST PAINTED frame — a release at a terminal size no frame has been
    // drawn at yet (a resize between press and release, before the next
    // repaint) must not act against the stale frame. Consume any prior
    // gesture so it can never match a later click.
    if (this.terminal.columns !== snapshot.columns || this.terminal.rows !== snapshot.termRows) {
      this.clearPointerGestureIf('fullscreen-cell')
      return
    }
    // Press-frame guard: the release may only act on the frame the press
    // resolved against. A resize + repaint between press and release
    // commits a NEW snapshot at the new dimensions — the same owner/row
    // may sit on the release cell, but the press began on the OLD
    // geometry, so the gesture must not transfer to the new frame.
    if (
      this.pointerGestureOf('fullscreen-cell') !== undefined &&
      (snapshot.columns !== this.pointerGestureOf('fullscreen-cell')?.columns || snapshot.termRows !== this.pointerGestureOf('fullscreen-cell')?.termRows)
    ) {
      this.clearPointerGestureIf('fullscreen-cell')
      return
    }
    if (this.dockOverlays.completeWorktreeDockClick(x, y)) return
    // The `‹ back` release (viewer UX plan §6.2): the press-time owner must
    // still describe the CURRENT viewer — same painted subject, same viewer
    // generation, same committed display subject — and the cell must still be
    // part of the glyph in BOTH the painted frame and the current layout (a
    // narrow reflow can move the glyph off the cell). Only then does the click
    // run the ORIGINAL Esc route, which owns every lifecycle effect
    // (`exitView` → draft/ingress/anchor/focus restoration). The gesture is
    // dropped BEFORE the callback: a synchronous teardown/re-enter must never
    // see a stale latch or receive a second exit.
    const pressedBack = this.pointerGestureOf('fullscreen-cell')
    if (pressedBack?.hitId === VIEWER_BACK_HIT) {
      this.clearPointerGestureIf('fullscreen-cell')
      const viewerBack = snapshot.viewerBack
      if (viewerBack === undefined || y !== viewerBack.top) return
      if (pressedBack.ownerId !== viewerBackOwnerId(viewerBack)) return
      if (this.viewerGeneration !== viewerBack.generation) return
      const subject = this.statusStore.snapshot().view.subject
      if ((subject.kind !== 'subagent' && subject.kind !== 'side') || subject.id !== viewerBack.subjectId) return
      if (x >= viewerBack.cells || x >= this.viewerSubjectBarNavigationCells) return
      if (this.transcriptSearch.searchOverlayCoversCell(x, y)) return
      this.lastEscapeAt = undefined
      if (this.events.onViewerBack !== undefined) this.events.onViewerBack()
      else this.events.onSingleEscape?.()
      return
    }
    // The dock strip (the todo summary row) sits directly above the panel:
    // clicking it opens the panel (mouse parity with the todo-toggle action).
    // A panel click runs the compact → full list → summary presentation loop.
    const todoHit = this.fullscreenTodoHit(snapshot, y)
    if (todoHit !== undefined) {
      if (this.dockOverlays.timelineOwnsDock()) {
        const dockRow = fullscreenTodoTop(snapshot) - snapshot.dockHeight
        if (todoHit === 'todo:panel' || y !== dockRow) {
          this.clearPointerGestureIf('fullscreen-cell')
          return
        }
      }
      // The dock and the panel are ONE coalescing family, and the first
      // click MUTATES the layout (the dock vanishes, the panel takes its
      // rows): a rapid second click at the same coordinate would land on
      // the panel and immediately undo the first — the todo "flashes and
      // vanishes". Pi's double-click detection cannot see the pair (the
      // word range under the coordinate changed), so coalesce the whole
      // family here: a second todo click inside the window is one gesture.
      // The release may only act on the EXACT surface it pressed: a dock
      // press must still be on the dock, a panel press on the panel (a
      // keyboard todo-toggle between press and release repaints the dock
      // into the panel — the same cell must not run the panel action for
      // a dock press). The coalescing identity and the press semantic
      // identity are different concepts.
      const pressed = this.pointerGestureOf('fullscreen-cell')
      if (pressed === undefined || (pressed.ownerId !== 'todo:dock' && pressed.ownerId !== 'todo:panel')) {
        this.clearPointerGestureIf('fullscreen-cell')
        return
      }
      if (pressed.ownerId !== todoHit) {
        this.clearPointerGestureIf('fullscreen-cell')
        return
      }
      this.clearPointerGestureIf('fullscreen-cell')
      const now = Date.now()
      if (now < this.todoClickCoalesceUntil) return
      this.todoClickCoalesceUntil = now + TODO_CLICK_COALESCE_MS
      if (todoHit === 'todo:dock') this.toggleTodoPanel()
      else this.handleTodoPanelClick()
      return
    }
    // Any other click is a DIFFERENT gesture: the next todo click starts
    // a fresh coalescing window (a deliberate open after a transcript
    // click must never be swallowed).
    this.todoClickCoalesceUntil = 0
    // Fullscreen layout: header row(s), then the transcript scroll pane.
    // The STRICT viewport clip (review P1) lives inside the resolver: the
    // transcript hit-test is valid ONLY inside the ScrollView's rows.
    // The release click REFRESHES the live projection (a thumbnail that
    // just finished loading, a turn settling) and resolves the CURRENT
    // cell against the last-painted frame geometry — the press-time
    // identity recorded from the paint snapshot must match the CURRENT
    // identity, or the click is rejected (a repaint between press and
    // release must not transfer it to whatever moved onto the cell).
    this.transcriptProjection.refreshMessageRows()
    const cell = resolveFullscreenTranscriptCell(y, {
      headerHeight: snapshot.headerHeight,
      welcomeHeight: snapshot.welcomeHeight,
      scrollTop: snapshot.scrollTop,
      viewportHeight: snapshot.viewportHeight,
      rows: this.messageRows,
    })
    if (cell === undefined) {
      // The identity-fence invariant is literal: a click that resolves to
      // no cell consumes the stale latch (a retained latch must never
      // survive a click that could not resolve it).
      this.clearPointerGestureIf('fullscreen-cell')
      return
    }
    const entry = this.messageRows[cell.entryIndex]!
    const inMessage = cell.inMessage
    // The release may only act on the EXACT press-time identity: an async
    // transcript projection change between press and release (a thumbnail
    // finishing its load, a turn settling, a reflow) must not transfer
    // the click to whatever repainted onto the same cell. The per-row
    // SEMANTIC hit identity is the decisive check: the card object and
    // the relative row can both be unchanged while the row's ACTUAL
    // action target changed (a Workflow 5→6 aggregate switch, a PTC
    // settle reflow, an async image growth) — the release recomputes the
    // CURRENT hit identity and requires equality.
    const ownerId = this.fullscreenRowOwnerId(entry, cell.entryIndex)
    const hitId = this.fullscreenRowHitIdentity(entry, inMessage, this.nextVisibleRowEntry(cell.entryIndex), x)
    const imageAction = this.imageRowActionAt(entry, inMessage, x)
    const visualAction = this.visualRowActionAt(entry, inMessage, x)
    const deliverableAction = deliverableRowActionAt(entry, inMessage, x)
    const actionCardAction = actionCardRowActionAt(entry, inMessage, x)
    const pressed = this.pointerGestureOf('fullscreen-cell')
    // A pressed image/visual hit must still resolve the SAME actionable column
    // span: a repaint/reflow that moved the control (or turned the pressed body
    // row into an info/action row) drops the gesture even if a same-shaped
    // target moved under the cell.
    const sameImageSpan = pressed?.imageSpan === undefined
      ? imageAction === undefined
      : imageAction !== undefined
        && imageAction.span.startCol === pressed.imageSpan.startCol
        && imageAction.span.endCol === pressed.imageSpan.endCol
    const sameVisualSpan = pressed?.visualSpan === undefined
      ? visualAction === undefined
      : visualAction !== undefined
        && visualAction.span.startCol === pressed.visualSpan.startCol
        && visualAction.span.endCol === pressed.visualSpan.endCol
    const sameDeliverableSpan = pressed?.deliverableSpan === undefined
      ? deliverableAction === undefined
      : deliverableAction !== undefined
        && deliverableAction.span.startCol === pressed.deliverableSpan.startCol
        && deliverableAction.span.endCol === pressed.deliverableSpan.endCol
    const sameActionCardSpan = pressed?.actionCardSpan === undefined
      ? actionCardAction === undefined
      : actionCardAction !== undefined
        && actionCardAction.span.startCol === pressed.actionCardSpan.startCol
        && actionCardAction.span.endCol === pressed.actionCardSpan.endCol
    if (
      pressed?.ownerId !== ownerId ||
      pressed?.row !== inMessage ||
      pressed?.hitId !== hitId ||
      !sameImageSpan ||
      !sameVisualSpan ||
      !sameDeliverableSpan ||
      !sameActionCardSpan
    ) {
      this.clearPointerGestureIf('fullscreen-cell')
      return
    }
    this.clearPointerGestureIf('fullscreen-cell')
    {
      if (entry.inheritedFoldSideId !== undefined) {
        if (this.sideMode?.sideSessionId === entry.inheritedFoldSideId && this.shouldShowInheritedFoldBanner()) {
          this.toggleInheritedHistoryFold()
        }
        return
      }
      // The long-user disclosure targets are resolved FIRST (the bubble must
      // not fall through to a container owner). Only rows inside a hit range
      // act — the bubble BODY; every other row of the entry has an inert
      // identity and never reaches this branch.
      if (entry.userDisclosureHits !== undefined) {
        const hit = userDisclosureHitAt(entry, inMessage)
        if (hit !== undefined) this.transcriptDisclosure.applyUserDisclosureHit(hit)
        return
      }
      // NEW: the Thought internal blank-row escape hatch (plan §9/§23)
        // — a click on a blank visual row (the inter-block spacer charged
        // to this entry) that sits INSIDE an expanded Thought collapses
        // that Thought, even when its header scrolled out of view. The
        // row-based hit map is unchanged: content rows keep their own
        // owners, and a boundary spacer (the next Thought / a user message
        // / the final assistant follows) is unclaimed → no-op (plan
        // §14/§16). Overlays were already handled above.
        if (entry.hasTrailingSpacer && inMessage === entry.height - 1) {
          // Paint-accurate stale-frame guard (plan §23.8): the blank-row
          // collapse is the one destructive fullscreen click, so it only
          // fires against a frame the user actually SEES — the paint
          // probe (see paintProbe) stamps the geometry at every fork
          // paint. A click while the terminal reports a size no frame
          // has been drawn at yet (resize → rebuild → click in the same
          // tick included) is dropped; the re-measure above already
          // rebuilt the map for the next one.
          if (this.terminal.columns !== this.lastPaintColumns || this.terminal.rows !== this.lastPaintRows) {
            return
          }
          // The interior test follows the VISUAL sequence: zero-height
          // blocks render nothing, so the next VISIBLE block decides the
          // shared container (a reasoning-only process row at the tail must
          // not make the boundary look interior).
          let next: FullscreenRowEntry | undefined
          for (let nextIndex = cell.entryIndex + 1; nextIndex < this.messageRows.length; nextIndex += 1) {
            const candidate = this.messageRows[nextIndex]!
            if (candidate.height > 0) {
              next = candidate
              break
            }
          }
          const owner = blankRowContainerCollapseOwner(entry, next)
          if (owner !== undefined) this.collapseRowContainer(owner)
          return
        }
        // A Focus Thought block: the whole rendered block (collapsed body
        // AND expanded header) toggles the turn disclosure (plan §17.1 —
        // the header is always a hit area; the collapsed preview rows too).
        if (entry.activity !== undefined) {
          this.toggleFocusTurn(entry.activity.turn)
          return
        }
        // A Compact Work span / ambient Context cluster: the header and its
        // collapsed preview rows toggle that section's disclosure.
        if (entry.workOwner !== undefined) {
          this.toggleWorkSpan(entry.workOwner)
          return
        }
        if (entry.clusterOwner !== undefined) {
          this.toggleContextCluster(entry.clusterOwner)
          return
        }
        // A message row (activity rows never reach here): narrow the
        // optional message for the attachment/message toggles below.
        const message = entry.message
        if (message === undefined) return
        // PTC sub-call header rows win FIRST (their own disclosure is
        // independent of the root card): a click on a child header toggles
        // THAT child's body, never the parent card.
        if (entry.subCallHits !== undefined) {
          const hit = entry.subCallHits.find(candidate => inMessage >= candidate.top && inMessage < candidate.top + candidate.height)
          if (hit !== undefined) {
            this.toggleSubCallExpanded(hit.subCallId)
            return
          }
        }
        // Workflow card rows (PR2 plan §12.4/§12.5): the run/phase headers
        // toggle their own disclosure, an eligible running member and the
        // scoped-agent entries emit the semantic action. EVERY row of the
        // card consumes the click — a click inside the Workflow card never
        // falls through to the owning Focus collapse.
        if (entry.workflowHits !== undefined) {
          const hit = entry.workflowHits.find(candidate => inMessage >= candidate.top && inMessage < candidate.top + candidate.height)
          if (hit !== undefined) {
            this.handleWorkflowHit(hit.hit)
            return
          }
          return
        }
        // Image occurrence rows win FIRST (plan §6.4): the info row's
        // right-edge `[-]`/`[+]` folds THAT occurrence, a visible body row
        // opens the read-only Viewer, and every other info column is inert.
        // The image rows are resolved by column BEFORE the container/card
        // ladder, so an expanded Tool card's image body never folds the card
        // while its other rows keep the card disclosure.
        if (imageAction !== undefined) {
          if (imageAction.kind === 'collapse') {
            this.transcriptDisclosure.toggleAttachmentCollapsed(imageAction.occurrence.message, imageAction.occurrence.imageIndex)
          } else if (imageAction.kind === 'view') {
            this.openImageViewer(imageAction.occurrence)
          }
          return
        }
        // PR2.5: a painted figure verb runs its ONE intent; the thumbnail's
        // real pixel body opens the same leased SVG viewer. Every other figure
        // row is inert (consumed here, never a card fold).
        if (visualAction !== undefined) {
          if (visualAction.kind === 'copy' && visualAction.handle !== undefined) {
            this.copyVisualPayload(visualAction.handle)
          } else if (visualAction.kind === 'view' && visualAction.handle !== undefined) {
            this.openSvgViewer(visualAction.handle)
          }
          return
        }
        // Delivered files (PR1): a painted verb opens THIS message's Turn (or
        // that exact file's Details). The list verb and the per-file verb use
        // the SAME opener as `/deliverables`, never the "latest Turn".
        if (deliverableAction !== undefined) {
          if (deliverableAction.kind !== 'inert') {
            this.dockOverlays.activateDeliveredFiles(message, deliverableAction.kind, deliverableAction.fileIndex)
          }
          return
        }
        if (actionCardAction !== undefined) {
          if (actionCardAction.kind !== 'inert' && actionCardAction.cardId !== undefined && actionCardAction.actionId !== undefined) {
            this.actionCardsHost.activateActionCardHit(actionCardAction.cardId, actionCardAction.actionId)
          }
          return
        }
        // A message row REVEALED BY an expanded Thought/Work container (its
        // thinking / tool / result / intermediate rows carry the projected
        // ancestry, plan §8.8/§41): the click routes to the NEAREST disclosure
        // owner (attachment > secondary card > nearest container). Rows with
        // no projected container keep the ordinary card toggle.
        const container = nearestRowContainer(entry)
        if (container !== undefined) {
          // 2. nearest disclosure: a foldable card (thinking / tool / system /
          // compaction) toggles ITSELF — its container stays open.
          if (isFoldableMessageDisclosure(message)) {
            this.toggleMessageExpanded(message)
            return
          }
          // 3. outer disclosure: a NON-foldable process row (e.g. an
          // intermediate assistant) collapses the nearest container — nested
          // Work beats the outer Thought and the header stays anchored.
          this.collapseRowContainer(container)
          return
        }
        // 4. ordinary message toggle (the pre-Focus behavior).
        this.toggleMessageExpanded(message)
        return
      }
    }

  /** Collapse the container a blank-row/direct-row click resolved to, using a
   * semantic viewport anchor: the Focus root keeps its established anchor-turn
   * contract; a Work/cluster collapse brings its own header near the viewport
   * top (the escape hatch exists because the header may have scrolled away). */
  private collapseRowContainer(owner: TranscriptContainerOwner): void {
    if (owner.kind === 'focus-root') {
      this.transcriptDisclosure.collapseFocusTurn(owner.turn, { fullscreenViewport: 'anchor-turn' })
      return
    }
    const scroll = this.fullscreenScroll
    const wasFollowingEnd = scroll?.isFollowingEnd === true
    if (owner.kind === 'work') this.toggleWorkSpan(owner.owner)
    else this.toggleContextCluster(owner.owner)
    if (scroll !== undefined && !wasFollowingEnd) this.transcriptViewport.applyFullscreenContainerAnchor(owner)
  }

  private toggleMessageExpanded(message: TranscriptMessage): void {
    this.transcriptDisclosure.toggleMessageExpanded(message)
  }



  /** Dispatch one Workflow card hit (PR2 plan §12.4/§12.5): run/phase
   * headers toggle their disclosure; a running inline member and the
   * scoped-agent entries emit the semantic action for the HOST to resolve
   * (authority + viewer/task-browser opening). */
  private handleWorkflowHit(hit: WorkflowHit): void {
    switch (hit.kind) {
      case 'run':
        this.transcriptDisclosure.toggleWorkflowRun(hit.runId)
        return
      case 'phase':
        this.transcriptDisclosure.toggleWorkflowPhase(hit.runId, hit.phaseKey)
        return
      case 'member': {
        const message = this.workflowMessageOf(hit.runId)
        if (message === undefined) return
        // The model-side authority re-check at CLICK time: the member must
        // still be running (it may have settled since the row rendered),
        // and the hit's child identity must still match the member's — a
        // stale hit must never open a different child (review finding).
        const member = message.members.find(candidate => candidate.seq === hit.seq)
        if (member === undefined || member.status !== 'running') return
        if (String(member.childId) !== hit.childId) return
        this.onWorkflowAction?.({ kind: 'open-member', runId: hit.runId, seq: hit.seq, childId: hit.childId })
        return
      }
      case 'phase-agents': {
        const message = this.workflowMessageOf(hit.runId)
        if (message === undefined) return
        const phase = workflowPhasePresentations(message.members).find(candidate => candidate.key === hit.phaseKey)
        if (phase === undefined) return
        this.onWorkflowAction?.({
          kind: 'open-phase-agents',
          runId: hit.runId,
          name: message.name,
          phaseLabel: phase.label,
          childIds: phase.members.map(member => String(member.childId)),
        })
        return
      }
      case 'run-agents': {
        const message = this.workflowMessageOf(hit.runId)
        if (message === undefined) return
        this.onWorkflowAction?.({
          kind: 'open-run-agents',
          runId: hit.runId,
          name: message.name,
          childIds: message.members.map(member => String(member.childId)),
        })
        return
      }
    }
  }

  /** The current Workflow message for one runId (the click-time source of
   * the member/child identities — never a stale render snapshot). */
  private workflowMessageOf(runId: string): Extract<TranscriptMessage, { kind: 'workflow' }> | undefined {
    for (const message of this.messages) {
      if (message.kind === 'workflow' && message.runId === runId) return message
    }
    return undefined
  }

  clearSessionOverrides(): void {
    this.actionCardsHost.clearActionCardSubjectState(false)
    // The composer preview is session-scoped presentation: re-project the
    // new owner's draft and release the previous session's pixel caches. The
    // retained draft pins are NOT released here: a session switch does not
    // retire the host editor undo stack (the fork's clearHistory is prompt
    // recall only), so an undo after the switch must still resolve its
    // placeholder. Pins are released at Enter submit (undoStack retired) or
    // dispose.
    this.invalidateDraftPreviewCaches()
    this.draftImagePreview.invalidate()
    // A session switch is a terminal-ownership boundary: a leased workspace
    // screen (Job OR Settings) is retired FIRST, through the same close path Esc
    // uses, so it can never keep consuming input or hold a pointer/copy lease
    // across the switch.
    this.workspaceLeaseHost.closeLeasedWorkspaces('session switch')
    this.transcriptViewport.clearFocusLiveHeightState()
    this.transcriptDisclosure.clearSessionOverrides()
    // The temporary search presentation is session-scoped too: a switched-in
    // session must never inherit the old session's reveal/highlight or hold
    // its message objects.
    this.transcriptSearch.clearSessionOverrides()
    // A session switch is a pointer-gesture boundary too.
    this.clearFullscreenPointerGestures()
    this.fullscreenPaintSnapshot = undefined
    this.todoClickCoalesceUntil = 0
    this.openWorkRunMembers = new Set()
    // The live Focus timer's shared phase/pause timeline is session-scoped too.
    this.focusTiming.resetSessionScope()
    // The one-shot plan inspection is session-scoped too.
    this.planInspection = undefined
    this.planReviewRegularReveal = false
    this.planReviewRevealPending = false
    this.transcriptProjection.clearSessionOverrides()
    // The per-message render cache is session-scoped too: old messages are
    // unreachable after a switch, so drop their cached components — with
    // disposal so thumbnail loader subscriptions never leak.
    this.transcriptProjection.disposeMessageComponents()
  }



  /** Show or clear plan mode: header + footer badges, a warning-tinted editor
   * border and the empty-draft composer hint (`Plan mode · describe the task`,
   * or the pending variants while a selection awaits the next accepted step).
   * The viewer placeholder (a child viewer's `Message <label>…`) keeps its own
   * priority; the plan hint applies only to the MAIN subject's empty draft.
   * @param active - the official `plan` projection's effective flag.
   * @param pending - the projection's pending selection, when it reports one.
   */
  setPlanMode(active: boolean, pending?: boolean): void {
    this.planMode = active
    // The collaboration projection's store notify re-renders the footer AND
    // re-derives the composer hint from the SAME committed fact (one plan
    // projection, two presentations — never a second plan authority). An
    // omitted `pending` keeps the projection's own fact untouched.
    this.projectStatus({
      collaboration: {
        plan: pending === undefined
          ? { effective: active }
          : { effective: active, pending },
      },
    })
    this.renderHeader()
    const seat = this.seatEditor()
    seat.borderColor = active ? color.warning : this.editorBorder
    seat.invalidate()
    this.refreshComposerPlaceholder()
    this.requestRender()
    this.syncExtensionState()
  }

  /** The current plan-mode composer hint (undefined = none). */
  private planHint: string | undefined

  /** Re-derive the composer plan hint from the COMMITTED collaboration fact
   * (the official plan projection's effective/pending state) and repaint the
   * placeholder only when it actually changed. */
  private applyComposerPlanHint(): void {
    const plan = this.statusStore.snapshot().collaboration.plan
    const hint = plan.effective
      ? plan.pending === true
        ? 'Plan mode · change pending'
        : 'Plan mode · describe the task'
      : plan.pending === true
        ? 'Plan requested · pending'
        : undefined
    if (hint === this.planHint) return
    this.planHint = hint
    this.refreshComposerPlaceholder()
  }

  /** Refresh the host editor's placeholder: a child viewer's own placeholder
   * wins; the plan hint shows only for the MAIN subject's EMPTY prompt-mode
   * draft. Presentation-only — the hint is never part of the draft text. */
  private refreshComposerPlaceholder(): void {
    if (this.viewerMode !== undefined || this.sideMode !== undefined) return
    const hint = this.planHint
    if (hint === undefined) {
      this.clearViewerPlaceholder()
      return
    }
    this.editor.setPlaceholder(hint)
  }

  /**
   * Show a transient line under the transcript. Cleared by the next
   * `setTranscript` repaint or after {@link TuiApp.NOTIFY_DURATION_MS},
   * whichever comes first, so a one-off notice never lingers forever.
   * @param text - the notice text.
   * @param kind - `'info'` renders dim with a ℹ (default, the common case);
   * `'error'` renders red with a ✗ — pass it explicitly for failures.
   */
  notify(text: string, kind: 'error' | 'info' = 'info'): void {
    // A disposed surface is finally detached: a late async callback must not
    // arm a new auto-clear timer (or repaint) after `dispose()` retired the
    // one it owned. Old-generation callbacks are benign no-ops.
    if (this.disposed) return
    if (kind === 'error') recordClientCommandErrorNotice(text)
    this.notifyText = text
    this.notifyKind = kind
    if (this.notifyTimer !== undefined) clearTimeout(this.notifyTimer)
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = undefined
      this.notifyText = ''
      this.transcriptProjection.rebuildMessages()
    }, this.notifyDurationMs)
    this.transcriptProjection.rebuildMessages()
  }

  /** Clear the transient notify line and its pending auto-clear timer.
   * Called on fresh user input and session switches; repaints alone never
   * clear it (an active session would flash every notice away). Rebuilds
   * the transcript when a notice was actually showing. */
  clearNotify(): void {
    if (this.notifyText === '' && this.notifyTimer === undefined) return
    this.notifyText = ''
    if (this.notifyTimer !== undefined) {
      clearTimeout(this.notifyTimer)
      this.notifyTimer = undefined
    }
    this.transcriptProjection.rebuildMessages()
  }

  /**
   * Issue #8: arm the keyboard exit-confirmation window for one effective
   * trigger. The footer hint and the exit window share ONE timer, so a stale hint
   * can never outlive a dead confirmation. A timer identity check also makes
   * an already-queued callback from an older arm harmless after replacement.
   */
  private armExitConfirmation(trigger: ExitConfirmationTrigger): void {
    this.clearExitConfirmation()
    const armedAt = Date.now()
    this.exitConfirmTrigger = trigger
    this.exitConfirmAt = armedAt
    this.renderFooter()
    const timer = setTimeout(() => {
      if (this.exitConfirmTimer !== timer || this.exitConfirmAt !== armedAt) return
      this.exitConfirmTimer = undefined
      this.exitConfirmTrigger = undefined
      this.exitConfirmAt = undefined
      this.renderFooter()
      this.requestRender()
    }, this.exitConfirmWindowMs)
    this.exitConfirmTimer = timer
    this.exitConfirmTimer.unref?.()
  }

  /** Whether the current press is the armed trigger inside the live window. */
  private exitConfirmationMatches(trigger: ExitConfirmationTrigger, now: number): boolean {
    return this.exitConfirmTrigger?.identity === trigger.identity
      && this.exitConfirmAt !== undefined
      && now >= this.exitConfirmAt
      && now - this.exitConfirmAt < this.exitConfirmWindowMs
  }

  /**
   * Issue #8: disarm the keyboard exit confirmation and restore the footer.
   * Public so the runner clears it on session switches (a stale armed window
   * must not exit the NEW session). Idempotent; safe after dispose.
   */
  clearExitConfirmation(): void {
    if (this.exitConfirmTimer !== undefined) {
      clearTimeout(this.exitConfirmTimer)
      this.exitConfirmTimer = undefined
    }
    if (this.exitConfirmTrigger !== undefined || this.exitConfirmAt !== undefined) {
      this.exitConfirmTrigger = undefined
      this.exitConfirmAt = undefined
      if (this.footer !== undefined) this.renderFooter()
    }
  }

  /**
   * Replace the editor draft. The runner restores a submission that was
   * refused (stale send, transition fence), so the user's text survives
   * for a retry.
   * The text is a SERIALIZED user input (`!x` / `!!x`), so the host
   * editor decodes it into mode + body (the shell-editor-mode boundary);
   * a plugin editor (no mode) receives the raw text. While a CONTINUABLE
   * subagent viewer covers the editor, the write goes to the CHILD's
   * draft slot (serialized form) + the visible editor (decoded body; the
   * main draft stays untouched); a ONE-SHOT viewer keeps the main draft
   * write (the placeholder bar stays up; the main draft is restored on
   * exit).
   */
  setEditorText(text: string): void {
    this.clearExitConfirmation()
    if (!this.draftWriteAdmitted()) return
    this.invalidateDraftPreviewCaches()
    if (this.sideMode !== undefined) {
      this.sideDrafts.set(this.sideMode.sideSessionId, text)
      this.setSeatSerializedInput(text)
      this.editorSeatHolder.notifyChanged()
      this.requestRender()
      return
    }
    const target = this.viewerMode
    if (target !== undefined && isViewerAccessInteractive(resolveViewerAccess(target.mode, target.access))) {
      this.subagentDrafts.set(target.childSessionId, text)
      this.setSeatSerializedInput(text)
      this.editorSeatHolder.notifyChanged()
      this.requestRender()
      return
    }
    if (target !== undefined) {
      this.mainDraftBeforeViewer = text
      return
    }
    // M9: every public draft mutation targets the visible seat occupant, not
    // the hidden host editor left behind by an editor handoff.
    this.setSeatSerializedInput(text)
    this.editorSeatHolder.notifyChanged()
    this.requestRender()
  }

  /** The flat UTF-16 caret of the host editor's raw document. */
  private editorFlatCursor(): number {
    const cursor = this.editor.getCursor()
    const lines = this.editor.getText().split('\n')
    let offset = 0
    for (let line = 0; line < cursor.line && line < lines.length; line += 1) offset += (lines[line] ?? '').length + 1
    return offset + cursor.col
  }

  /**
   * Consume ONE editor change notification.
   *
   * The input's REAL pre-edit caret (announced by `TuiEditor.onInputStart`)
   * proves the single splice that changed the document. Only an exact proof
   * may shift or keep a paste lease; an async change, a multi-splice input or
   * any ambiguity retires every lease — the tracker never guesses.
   */
  private observePasteMutation(): void {
    const nextText = this.editor.getText()
    const anchor = this.pasteEditAnchor
    if (anchor !== undefined) {
      if (anchor.text === nextText) {
        // A change notification without a text change (mode toggle): the
        // anchor stays valid for the next mutation of the same input.
        return
      }
      const edit = proveCaretEdit(anchor.text, anchor.cursor, nextText)
      if (edit !== undefined) {
        this.pasteRanges.applyEdit(edit, nextText)
        this.pasteEditAnchor = { text: nextText, cursor: this.editorFlatCursor() }
        return
      }
    }
    this.pasteRanges.reset(nextText)
    this.pasteEditAnchor = undefined
  }

  /**
   * ONE completed bracketed paste of the default host composer.
   *
   * The renderer-side receipt is built from the paste's PROVEN raw span; the
   * application intake owner then applies the candidate grammar, reads the
   * file and replaces exactly that span. Viewer composers and shell modes are
   * never claimed: the viewer's child prompt has no image delivery path, and
   * shell words are the shell plane's authority. Plugin replacement editors
   * never route their paste through this host editor, so they are untouched
   * by construction.
   */
  private acceptHostPastedText(commit: TuiEditorPasteCommit): void {
    if (this.events.onTerminalPastedPath === undefined) return
    if (this.disposed) return
    const viewing = this.viewerMode
    if (viewing !== undefined
      && !isViewerAccessInteractive(resolveViewerAccess(viewing.mode, viewing.access))) return
    if (this.seatEditor().id !== 'host' || this.editor.getInputMode() !== 'prompt') return
    const id = this.pasteRanges.add(commit.span)
    if (id === undefined) return
    const startedInViewer = viewing !== undefined
    const capturedViewerGeneration = this.viewerGeneration
    const receipt: PastedPathReceipt = {
      text: commit.text,
      seatCurrent: () => !this.disposed
        && this.viewerGeneration === capturedViewerGeneration
        && (startedInViewer
          ? this.viewerMode !== undefined
            && isViewerAccessInteractive(resolveViewerAccess(this.viewerMode.mode, this.viewerMode.access))
          : this.viewerMode === undefined)
        && this.seatEditor().id === 'host'
        && this.editor.getInputMode() === 'prompt',
      hasLivePath: (path) => this.pasteRanges.live(id)?.expected === path,
      replacePastedPath: (path, placeholder) => this.replacePastedPathSpan(id, path, placeholder),
    }
    this.events.onTerminalPastedPath?.(receipt)
  }

  /**
   * Replace ONE live pasted-path span with the canonical image placeholder as
   * a real Undoable edit (the fork's existing seam — no new editor API). The
   * caret keeps its position RELATIVE to the surrounding text. Any failure of
   * identity proof retires the lease and returns false: no other occurrence
   * of the same path is ever touched.
   */
  private replacePastedPathSpan(id: number, path: string, placeholder: string): boolean {
    const span = this.pasteRanges.live(id)
    if (span === undefined || span.expected !== path) return false
    const seat = this.seatEditor()
    if (seat.id !== 'host' || seat.replaceTextUndoable === undefined) return false
    const raw = seat.getText()
    if (raw.slice(span.start, span.end) !== path || !raw.includes(path)) {
      this.pasteRanges.retire(id)
      return false
    }
    const cursor = seat.getCursor()
    let nextCursor = cursor
    if (cursor >= span.end) nextCursor += placeholder.length - path.length
    else if (cursor > span.start) nextCursor = span.start + placeholder.length
    const next = raw.slice(0, span.start) + placeholder + raw.slice(span.end)
    // The replacement is ONE known splice. Announce the resulting document so
    // the synchronous onChange is a no-op, then apply the splice to the OTHER
    // live leases: leases after the replaced span must shift, and this lease
    // must die (a replacement never keeps its own identity).
    this.pasteEditAnchor = { text: next, cursor: nextCursor }
    try {
      seat.replaceTextUndoable(next, nextCursor)
    } catch (error) {
      this.pasteEditAnchor = undefined
      this.pasteRanges.reset(this.seatEditor().getText())
      throw error
    }
    this.pasteEditAnchor = undefined
    this.pasteRanges.applyEdit(
      { start: span.start, oldEnd: span.end, newEnd: span.start + placeholder.length },
      next,
    )
    this.pasteRanges.retire(id)
    return true
  }

  /**
   * The read-only delivery predicate every host submit/steer clear consults
   * BEFORE clear/Undo retirement/history/ack/writer. A live pasted path whose
   * attachment read is in flight refuses the delivery and announces the ONE
   * retry notice; a plain prompt that does not carry that path is unaffected.
   */
  private blocksPastedPathDelivery(text: string): boolean {
    if (this.terminalPastedPath?.blocksDelivery(text) !== true) return false
    this.notify(PASTE_PENDING_NOTICE, 'info')
    return true
  }

  /**
   * Insert text at the editor cursor — the image-placeholder insertion
   * path (`/image`, Ctrl+V). A replacement editor without cursor insertion
   * falls back to appending at the end of the draft; the host editor
   * inserts at the cursor (fork `Editor.insertTextAtCursor`). In a
   * continuable viewer the insert targets the CHILD draft.
   */
  insertIntoEditor(text: string): void {
    this.clearExitConfirmation()
    if (!this.draftWriteAdmitted()) return
    this.invalidateDraftPreviewCaches()
    if (this.sideMode !== undefined) {
      const editor = this.seatEditor()
      if (editor.insertTextAtCursor !== undefined) editor.insertTextAtCursor(text)
      else editor.setText(editor.getText() + text)
      this.editorSeatHolder.notifyChanged()
      this.requestRender()
      return
    }
    const target = this.viewerMode
    if (target !== undefined && isViewerAccessInteractive(resolveViewerAccess(target.mode, target.access))) {
      const editor = this.seatEditor()
      if (editor.insertTextAtCursor !== undefined) {
        editor.insertTextAtCursor(text)
      } else {
        editor.setText(editor.getText() + text)
      }
      this.editorSeatHolder.notifyChanged()
      this.requestRender()
      return
    }
    if (target !== undefined) {
      this.mainDraftBeforeViewer = (this.mainDraftBeforeViewer ?? this.seatEditor().getText()) + text
      return
    }
    const editor = this.seatEditor()
    if (editor.insertTextAtCursor !== undefined) {
      editor.insertTextAtCursor(text)
    } else {
      editor.setText(editor.getText() + text)
    }
    this.editorSeatHolder.notifyChanged()
    this.requestRender()
  }

  /**
   * Enter, switch or leave the MODE-AWARE subagent viewer. The target
   * carries the exact direct parent + child + catalog mode + activity
   * (never guessed later):
   * - `continuable`: the editor shows the child's OWN draft (empty on the
   *   first visit, restored on re-entry); typing edits it; Enter submits
   *   a follow-up through {@link TuiAppEvents.onSubagentSubmit};
   * - `one-shot`: the editor bar is covered by a read-only placeholder.
   * The MAIN draft is preserved in {@link mainDraftBeforeViewer} on entry
   * and restored on exit; the child drafts live in {@link subagentDrafts}
   * and never mix with the main draft.
   * @param mode - the viewer target; `undefined` leaves the viewer.
   */
  setViewerMode(mode: SubagentViewerTarget | undefined): void {
    if (mode !== undefined && this.sideMode !== undefined) {
      throw new Error('the side conversation and subagent viewer are mutually exclusive')
    }
    this.invalidateDraftPreviewCaches()
    // Viewer entry, exit, and child switches are focus/session transitions;
    // an armed parent exit confirmation must not survive them.
    this.clearExitConfirmation()
    // M6: the viewer owns the input policy now — any pending leader
    // sequence is cancelled (focus-transition cancellation).
    this.keybindings.cancelLeader()
    this.leaveTaskQuick()
    this.closeTranscriptSearch('surface-change')
    this.dockOverlays.closeQueueInspector()
    if (mode !== undefined) {
      this.dockOverlays.closeWorktreeControllerOverlay()
      this.dockOverlays.closeTimelineControllerOverlay()
      this.dockOverlays.retireStaleQueueManager()
    }
    if (this.exclusiveTerminalInFlight) this.externalEditorStale = true
    if (mode === undefined) {
      if (this.viewerMode === undefined) return
      const leaving = this.viewerMode
      this.viewerMode = undefined
      this.actionCardsHost.clearActionCardSubjectState(true)
      this.viewerGeneration += 1
      // Save the outgoing child's unsent draft. The MAP is the child
      // slot's source of truth (onChange mirrors every edit; a map-only
      // stale restore may hold MORE than the visible text), so the
      // visible text is folded in ONLY when it carries something the map
      // does not already know (a replacement editor whose text never
      // mirrors through onChange). A visible text the map already
      // contains (equal or a substring of the merge) never duplicates —
      // a stale restore's merged text survives an exit exactly once.
      if (isViewerAccessInteractive(resolveViewerAccess(leaving.mode, leaving.access))) {
        this.parkSubagentDraft(leaving.childSessionId)
      }
      // M9 (round-2 finding 1): the viewer restore writes the preserved
      // main draft to the CURRENT seat occupant (a plugin editor's draft
      // returns to the plugin, never to a hidden host editor). The
      // preserved draft is the SERIALIZED wire form, so the host editor
      // decodes it back into mode + body.
      const seat = this.seatEditor()
      seat.borderColor = this.editorBorder
      this.clearViewerPlaceholder()
      // Back on the MAIN subject: the plan-mode composer hint (if the session
      // is in plan mode) re-applies beside the restored empty draft.
      this.refreshComposerPlaceholder()
      this.setSeatSerializedInput(this.mainDraftBeforeViewer ?? '')
      this.mainDraftBeforeViewer = undefined
      seat.invalidate()
      this.editorSeatHolder.notifyChanged()
      this.renderHeader()
      this.syncQueueLayout(this.terminal.columns, this.terminal.rows)
      this.requestRender()
      this.syncExtensionState()
      // M3-5 PR1: the display subject returns to main through the runner's
      // OWN atomic commitDisplaySubject call in the same synchronous tick —
      // never as a standalone patch here, so a store observer (the footer
      // command runner's refresh) can never read `main` + the child's
      // workspace/usage (the review's P2).
      return
    }
    const currentViewer = this.viewerMode
    const enteringViewer = currentViewer === undefined
    if (currentViewer === undefined) {
      // Preserve the main draft in its SERIALIZED wire form, so a
      // shell-mode draft round-trips through the viewer with its mode.
      this.mainDraftBeforeViewer = this.expandedSeatWireDraft()
      // Main-session local cards stay owned here but transcriptBlocks omits
      // them while the child viewer is active. Pending tail rows are subject-
      // scoped and are cleared before the child projection arrives.
      this.transcriptProjection.clearPendingTailRows()
    } else if (isViewerAccessInteractive(resolveViewerAccess(currentViewer.mode, currentViewer.access))) {
      // Switching child: park the outgoing child's draft first.
      this.parkSubagentDraft(currentViewer.childSessionId)
    }
    this.viewerMode = mode
    this.actionCardsHost.clearActionCardSubjectState(true)
    this.viewerGeneration += 1
    if (enteringViewer) this.transcriptProjection.rebuildMessages()
    // M3-5 PR1: the display subject follows the viewer — StatusRuntime
    // resolves the child and commits the view section together with the
    // child's Session-owned sections in ONE atomic `commitDisplaySubject`
    // update (never a standalone view patch here: `subagent` + the parent's
    // facts would be a mixed snapshot an observer can read — the review's P2).
    // M9: cover the CURRENT seat occupant (a plugin editor's component
    // receives the child draft / placeholder; the preserved drafts stay
    // in their own slots).
    const seat = this.seatEditor()
    seat.borderColor = color.accent
    if (isViewerAccessInteractive(resolveViewerAccess(mode.mode, mode.access))) {
      // The empty-draft placeholder advertises the viewer's OWN verbs
      // (Enter sends to the CHILD — never the parent — Esc returns). The
      // child slot holds the SERIALIZED wire form, decoded into mode +
      // body for the visible editor.
      this.setViewerPlaceholder(`Message ${mode.label}… — Enter send · Esc back`)
      this.setSeatSerializedInput(this.subagentDrafts.get(mode.childSessionId) ?? '')
    } else {
      this.clearViewerPlaceholder()
      // The one-shot placeholder bar is PLAIN text: route it through the
      // serialized-input setter so the host editor returns to PROMPT
      // mode — a stale shell mode from the pre-viewer draft must not
      // render as `! viewing subagent: …` (the preserved main draft is
      // serialized, so the exit restores the original mode).
      this.setSeatSerializedInput(`viewing subagent: ${mode.label} — ${viewerAccessHint(mode.mode, resolveViewerAccess(mode.mode, mode.access))} · Esc returns`)
    }
    seat.invalidate()
    this.editorSeatHolder.notifyChanged()
    this.renderHeader()
    this.syncQueueLayout(this.terminal.columns, this.terminal.rows)
    this.requestRender()
    this.syncExtensionState()
  }

  /** Enter, switch or leave the fullscreen side conversation surface. The
   *  side conversation is strictly exclusive with the subagent viewer and
   *  shares the ONE parked main-draft slot with it. */
  setSideMode(
    mode: SideSurfaceTarget | undefined,
    options?: { readonly restoreMainDraft?: boolean },
  ): void {
    if (mode !== undefined && this.viewerMode !== undefined) {
      throw new Error('the side conversation and subagent viewer are mutually exclusive')
    }
    this.invalidateDraftPreviewCaches()
    this.clearExitConfirmation()
    this.keybindings.cancelLeader()
    this.leaveTaskQuick()
    this.closeTranscriptSearch('surface-change')
    this.dockOverlays.closeQueueInspector()
    if (mode !== undefined) {
      this.dockOverlays.closeWorktreeControllerOverlay()
      this.dockOverlays.closeTimelineControllerOverlay()
    }
    if (this.exclusiveTerminalInFlight) this.externalEditorStale = true
    if (mode === undefined) {
      const leaving = this.sideMode
      if (leaving === undefined) return
      this.parkSideDraft(leaving.sideSessionId)
      this.sideMode = undefined
      this.inheritedHistoryFolded = false
      this.inheritedHistoryFacts = undefined
      this.lastCommittedInheritedFolded = false
      this.actionCardsHost.clearActionCardSubjectState(true)
      this.viewerGeneration += 1
      const seat = this.seatEditor()
      seat.borderColor = this.editorBorder
      this.clearViewerPlaceholder()
      this.refreshComposerPlaceholder()
      if (options?.restoreMainDraft !== false) {
        this.setSeatSerializedInput(this.mainDraftBeforeViewer ?? '')
      } else {
        this.setSeatSerializedInput('')
      }
      // The parked main draft belongs to the parent session that was left;
      // never carry it into a replacement session's composer.
      this.mainDraftBeforeViewer = undefined
      seat.invalidate()
      this.editorSeatHolder.notifyChanged()
      this.renderHeader()
      this.syncQueueLayout(this.terminal.columns, this.terminal.rows)
      this.requestRender()
      this.syncExtensionState()
      return
    }
    const previous = this.sideMode
    if (previous !== undefined) {
      this.parkSideDraft(previous.sideSessionId)
    } else {
      this.mainDraftBeforeViewer = this.expandedSeatWireDraft()
      this.transcriptProjection.clearPendingTailRows()
    }
    this.sideMode = mode
    if (previous?.sideSessionId !== mode.sideSessionId) this.inheritedHistoryFolded = true
    const nextMessages = this.computeDisplayedMessages()
    this.lastCommittedInheritedFolded = this.isInheritedHistoryFoldedActive()
    if (nextMessages !== this.messages) {
      this.transcriptProjection.setMessages(nextMessages)
      this.refreshTranscriptWindowHint()
      this.fullscreen?.resetTextSelection()
      this.transcriptViewport.clearFocusLiveHeightState()
      this.transcriptDisclosure.pruneTranscriptContainerDisclosuresToWindow()
    }
    this.actionCardsHost.clearActionCardSubjectState(true)
    this.viewerGeneration += 1
    this.transcriptProjection.rebuildMessages()
    const seat = this.seatEditor()
    seat.borderColor = color.accent
    const hint = this.events.lockedViewer === true ? '' : this.keybindings.keyHint('app.side.toggle')
    this.setViewerPlaceholder(hint === ''
      ? 'Message side conversation… — Enter send · /back returns to main'
      : `Message side conversation… — Enter send · ${hint} back to main`)
    this.setSeatSerializedInput(this.sideDrafts.get(mode.sideSessionId) ?? '')
    seat.invalidate()
    this.editorSeatHolder.notifyChanged()
    this.renderHeader()
    this.syncQueueLayout(this.terminal.columns, this.terminal.rows)
    this.requestRender()
    this.syncExtensionState()
  }

  /** Append text to the parked main draft without overwriting existing text. */
  insertIntoLiveMainDraft(text: string): 'inserted' | 'refused-not-viewing' | 'refused-busy' {
    if (this.sideMode !== undefined || this.viewerMode !== undefined) return 'refused-not-viewing'
    if (!this.draftWriteAdmitted() || this.exclusiveTerminalInFlight) return 'refused-busy'
    const current = this.expandedSeatWireDraft()
    const next = current === '' ? text : `${current}\n\n${text}`
    this.clearExitConfirmation()
    this.invalidateDraftPreviewCaches()
    this.setSeatSerializedInput(next)
    this.editorSeatHolder.notifyChanged()
    this.requestRender()
    return 'inserted'
  }

  /** Append text to the parked main draft without overwriting existing text. */
  appendToMainDraft(text: string): void {
    if (text === '') return
    const current = this.mainDraftBeforeViewer ?? ''
    this.mainDraftBeforeViewer = current === '' ? text : `${current}\n\n${text}`
  }

  /** Write one side's draft slot (and the visible composer while that side is
   *  active). Used when a `/side <prompt>` first submission fails or settles
   *  indeterminately. */
  setSideDraft(sideSessionId: string, text: string): void {
    this.sideDrafts.set(sideSessionId, text)
    if (this.sideMode?.sideSessionId !== sideSessionId) return
    this.setSeatSerializedInput(text)
    this.resetEditorMode()
    this.requestRender()
    this.editorSeatHolder.notifyChanged()
  }

  /** Read one side's parked/visible draft (the visible Side composer is the
   *  current authority while mounted). */
  getSideDraft(sideSessionId: string): string {
    return this.sideMode?.sideSessionId === sideSessionId
      ? this.expandedSeatWireDraft()
      : (this.sideDrafts.get(sideSessionId) ?? '')
  }

  /** Merge failed text into one side's draft without leaking it into Main. */
  restoreSideDraft(sideSessionId: string, text: string): 'merged-verbatim' | 'merged' {
    if (text === '') return 'merged-verbatim'
    const current = this.getSideDraft(sideSessionId)
    const merged = current === '' ? text : `${current}\n\n${text}`
    this.sideDrafts.set(sideSessionId, merged)
    if (this.sideMode?.sideSessionId === sideSessionId) {
      this.setSeatSerializedInput(merged)
      this.editorSeatHolder.notifyChanged()
      this.requestRender()
    }
    return merged === text ? 'merged-verbatim' : 'merged'
  }

  private parkSideDraft(sideSessionId: string): void {
    const visible = this.expandedSeatWireDraft()
    const slotted = this.sideDrafts.get(sideSessionId)
    if (visible === slotted) return
    if (slotted === undefined || slotted === '') {
      if (visible !== '') this.sideDrafts.set(sideSessionId, visible)
      return
    }
    if (visible === '') return
    this.sideDrafts.set(sideSessionId,
      slotted.startsWith(`${visible}\n\n`)
        ? slotted
        : `${slotted}\n\n${visible}`)
  }

  /** The viewer generation for stale-guards: async viewer-bound work
   * captures this value at start and must not touch the surface once it
   * changed (a viewer open/close/switch bumps it). */
  getViewerGeneration(): number {
    return this.viewerGeneration
  }

  /**
   * ONE atomic display-subject commit (M3-5 PR1 §9.7): the presentation
   * projection, the StatusStore sections (including the `view` subject) and
   * the legacy display fields all describe the SAME subject, and every piece
   * is installed BEFORE any notification. The projection is a plain local
   * assignment, the StatusStore publishes the whole subject in a single
   * `update()` (its subscribers read the committed snapshot synchronously),
   * and only then does the legacy merge publish the extension snapshot and the
   * chrome renders. No observer can therefore read `view=child` beside the
   * parent's sections, or the reverse.
   */
  commitDisplaySubject(
    patch: StatusPatch,
    legacy: Partial<StatusData>,
    presentation: DisplaySubjectPresentation | undefined,
  ): void {
    const previousSubject = this.statusStore.snapshot().view.subject
    const nextSubject = patch.view?.subject
    if (nextSubject !== undefined && (
      previousSubject.kind !== nextSubject.kind
      || previousSubject.kind === 'subagent'
        && nextSubject.kind === 'subagent'
        && previousSubject.id !== nextSubject.id
      || previousSubject.kind === 'side'
        && nextSubject.kind === 'side'
        && previousSubject.id !== nextSubject.id
    )) {
      this.clearRenderedViewSearch({ rebuild: false })
    }
    this.displaySubjectPresentation = presentation
    // The ACTIVITY section is display-subject-scoped too (its `todoCount` is
    // the display-subject list length): it must travel in the SAME store
    // update, or an observer reads `view=child` beside the parent's todo
    // count — and a visible todo panel/extension count would keep rendering
    // the previous subject until an unrelated event.
    this.projectStatus({ ...patch, activity: this.activityStatus(nextSubject ?? previousSubject) })
    // The working row reads the COMMITTED view subject
    // (`statusStore.snapshot().view.subject`), so it must re-derive here, in
    // the SAME logical transaction that published the new subject — before the
    // legacy/status-bar/todo/welcome projections below run. The synchronous
    // repaint requested by the indicator's own display update carries the
    // reconciled row.
    this.reconcileWorkingRow()
    if (presentation === undefined) {
      // MAIN: the legacy display fields are the live session's own — merge
      // them and let `setStatus` project + notify as before.
      this.setStatus(legacy)
    } else {
      // CHILD: the legacy `StatusData` slot stays the LIVE session's and must
      // stay CURRENT while the child is displayed — the extension v2
      // `SessionSnapshot` reads it. Merge the live facts WITHOUT the legacy
      // store projection (the child's own sections came from `patch` above:
      // the store must never receive the live sections on a child subject).
      // The display subject's own visible facts travel in the store patch and
      // in the presentation projection (todos/title/goal/identity).
      this.status = { ...this.status, ...legacy }
      this.renderDock()
      this.renderGoalLine()
      this.syncExtensionState()
    }
    // The presentation projection is part of the bar's INPUT but is NOT a
    // StatusStore section: a title-only change (a child session/title, first
    // appearance or clear) yields a content-equal/empty store patch, so the
    // store does not notify and the listener alone would leave the bar stale.
    // Re-project here at the ONE atomic commit point; the no-churn guard in
    // renderViewerSubjectBar() keeps an identical result free, and the bar
    // still reads the just-committed snapshot — never a second owner.
    this.renderViewerSubjectBar()
    // A VISIBLE todo panel renders the projection that just changed: refresh
    // it inside the same commit (plain text — this publishes nothing), so the
    // open panel follows enter / child A→B / child todo changes / exit instead
    // of waiting for an unrelated event.
    if (this.todoPanelVisible) this.renderTodoPanel()
    // The MAIN session's welcome card (model/workspace/session identity) must
    // not stay visible on the child surface: hide it while the display subject
    // is a viewed child and show it again for main. Its facts are untouched.
    // A visibility change re-measures the transcript rows (the card lives
    // inside the scroll content: `transcriptWelcomeHeight`, the fullscreen row
    // map and the scroll anchor all ride the measurement).
    if (this.welcomeCard.setHidden(presentation !== undefined)) {
      this.transcriptSearch.bumpQualificationEpoch()
      this.transcriptProjection.refreshMessageRows()
      this.requestRender()
    }
  }

  /** The display subject's todo list: the child projection while a child
   *  viewer is mounted, else the durable MAIN list. */
  private displayTodos(): readonly TodoItem[] {
    return this.displaySubjectPresentation?.todos ?? this.todoItems
  }

  /** The display subject's goal-badge text: the child projection while a child
   *  viewer is mounted, else the live session's folded goal. */
  private displayGoal(): string | undefined {
    const projection = this.displaySubjectPresentation
    return projection === undefined ? this.status.goal : projection.goal
  }

  /**
   * The ADDITIVE display-subject projection of the extension snapshot (M3-5
   * PR1 contract decision): `SessionSnapshot` keeps its v2 live-session
   * semantics, and the session the user is LOOKING AT is published beside it,
   * only while a child viewer is mounted. Every field comes from the SAME
   * committed display-subject commit (the presentation projection + the
   * StatusStore sections), never from the live/main session.
   */
  private displaySubjectSnapshot(): DisplaySubjectSnapshot | undefined {
    const projection = this.displaySubjectPresentation
    if (projection === undefined) return undefined
    const snapshot = this.statusStore.snapshot()
    const model = snapshot.composition.model
    const permission = snapshot.access.permissionPreset
    const summary = this.todoSummaryText(projection.todos)
    return {
      sessionId: projection.sessionId,
      title: projection.title,
      workspaceRoot: projection.workspaceRoot,
      cwd: snapshot.workspace.cwd,
      ...snapshot.workspace.branch === undefined ? {} : { branch: snapshot.workspace.branch },
      ...model === undefined
        ? {}
        : {
            model: model.reasoningEffort === undefined
              ? `${model.provider ?? ''}/${model.id}`
              : `${model.provider ?? ''}/${model.id} @${model.reasoningEffort}`,
          },
      ...permission === undefined ? {} : { permission: permission.id },
      turns: snapshot.usage.turns,
      steps: snapshot.usage.steps,
      todoCount: projection.todos.length,
      ...summary === '' ? {} : { todoSummary: summary },
    }
  }

  /** Park one child's unsent draft when its viewer session ends (exit or
   * child switch). The MAP is the child slot's source of truth, so the
   * visible text is folded in ONLY when it carries something the map does
   * not already know:
   * - the map is EMPTY/unset → the visible text becomes the slot;
   * - the visible text is the map's merge PREFIX (`visible` followed by
   *   `\n\n` — the exact shape a map-only restore produces: the older
   *   visible text on top, the restored submission beneath) → the map
   *   already contains the visible text, keep it (a stale restore's
   *   merged text survives an exit exactly once, never duplicated);
   * - otherwise (a replacement editor whose text never mirrors through
   *   onChange edited beyond the map — including DELETIONS, which a
   *   substring check would wrongly classify as "already known") → the
   *   visible text is appended beneath the map, nothing is lost.
   * Exact equality short-circuits as "already parked". */
  private parkSubagentDraft(childSessionId: string): void {
    // The slot stores the SERIALIZED wire form (mode + body), so the
    // visible text is serialized the same way before comparing/folding.
    const visible = this.expandedSeatWireDraft()
    const slotted = this.subagentDrafts.get(childSessionId)
    if (visible === slotted) return
    if (slotted === undefined || slotted === '') {
      if (visible !== '') this.subagentDrafts.set(childSessionId, visible)
      return
    }
    if (visible === '') return
    this.subagentDrafts.set(childSessionId,
      slotted.startsWith(`${visible}\n\n`)
        ? slotted
        : `${slotted}\n\n${visible}`)
  }

  /** The unsent draft of one child (the viewer's per-child slot), merged
   * with `text` so a FAILED follow-up never loses input: whatever the
   * child draft currently holds (possibly newer user input typed while
   * the request was in flight) stays on top, the failed submission is
   * preserved visibly beneath it. MAP-ONLY: a stale send (the viewer was
   * closed/switched/reopened since the send started — its generation
   * moved on) must NEVER touch the current surface, even when the user
   * re-opened the SAME child: the visible editor belongs to the NEW
   * viewer session, and the restored text surfaces through the map on
   * the next entry instead. The runner's CURRENT-session restore (the
   * viewer never moved) goes through setEditorText(mergeDraft(...)),
   * which updates the visible editor; this API is only for stale
   * restores. */
  restoreSubagentDraft(childSessionId: string, text: string): void {
    if (text === '') return
    const current = this.subagentDrafts.get(childSessionId) ?? ''
    this.subagentDrafts.set(childSessionId, current === '' ? text : `${current}\n\n${text}`)
  }

  /** The ONE interactive-viewer submit path shared by Enter, the semantic
   * submit action and the replacement-editor fallback: reserve the staged
   * images before the clear, recover them on refusal, and intercept only an
   * exact bare `/model` in prompt mode for the viewer's own model picker. */
  private submitInteractiveViewerDraft(
    target: SubagentViewerTarget,
    serialized: string,
    gesture: ComposerSubmitRequest,
  ): void {
    if (this.disposed) return
    if (!isViewerAccessInteractive(resolveViewerAccess(target.mode, target.access))) return
    if (this.blocksPastedPathDelivery(serialized)) return
    if (gesture === 'enter' && this.editor.getInputMode() === 'prompt' && serialized.trim() === '/queue') {
      // A2: the bare prompt-mode `/queue` is the SAME read-only inspection
      // intent as `app.queue.open` / the Dock Inspect entry. Admission is
      // checked BEFORE clearing the child draft; a refusal preserves the
      // child draft and never reaches the child or parent submit path.
      if (!this.dockOverlays.viewerQueueInspectAllowed(target)) {
        this.notify('Queue management is unavailable in a subagent viewer', 'info')
        return
      }
      if (!this.dockOverlays.queueEntryAllowed()) return
      this.clearNotify()
      this.subagentDrafts.set(target.childSessionId, '')
      this.seatEditor().setText('')
      this.editorSeatHolder.notifyChanged()
      this.resetEditorMode()
      this.requestRender()
      this.dockOverlays.openQueueInspector()
      return
    }
    if (gesture === 'enter' && this.editor.getInputMode() === 'prompt' && serialized.trim() === '/model') {
      this.clearNotify()
      this.subagentDrafts.set(target.childSessionId, '')
      this.seatEditor().setText('')
      this.editorSeatHolder.notifyChanged()
      this.resetEditorMode()
      this.requestRender()
      this.footerModelOpen?.()
      return
    }
    if (this.events.onSubagentSubmit === undefined) return
    this.clearNotify()
    const bridgeRelease = this.draftImagePreviewReserve?.(serialized)
    try {
      this.subagentDrafts.set(target.childSessionId, '')
      this.seatEditor().setText('')
      this.editorSeatHolder.notifyChanged()
      this.resetEditorMode()
      this.requestRender()
      this.events.onSubagentSubmit({
        parentSessionId: target.parentSessionId,
        childSessionId: target.childSessionId,
        text: serialized,
        gesture,
      })
    } finally {
      bridgeRelease?.()
    }
  }

  /** A composer submit gesture in a continuable viewer: snapshot the child draft, clear the
   * visible editor, and hand the follow-up to the runner through
   * {@link TuiAppEvents.onSubagentSubmit}. The draft is cleared BEFORE
   * the async delivery; a rejection restores it (merged) — the user's
   * input never silently disappears. */
  private submitSubagentDraft(gesture: ComposerSubmitGesture): void {
    if (this.disposed) return
    const target = this.viewerMode
    if (target === undefined || !isViewerAccessInteractive(resolveViewerAccess(target.mode, target.access))) return
    // The shell-editor-mode boundary: the visible body is re-serialized
    // into the wire form before it leaves the app (a shell-mode draft
    // reaches the child exactly as the user would have typed it) — with
    // paste markers EXPANDED (round-2 P1): the child wire must never
    // carry registry-bound marker text.
    const serialized = this.expandedSeatWireDraft()
    // Emptiness is judged on the SERIALIZED wire form: a bare `!` / `!!`
    // shell mode has an empty BODY but a non-empty wire form, and must
    // reach the child like the literal prefix did before the mode feature.
    // An empty accelerated submit is meaningful: it is the child-scoped
    // steer-all gesture, not an empty prompt. Enter remains a no-op.
    if (serialized.trim() === '' && !isEmptyAcceleratedViewerSubmit(serialized, gesture)) return
    this.submitInteractiveViewerDraft(target, serialized, gesture)
  }

  /** Keys the interactive (continuable) viewer consumes so they can never
   * act on the PARENT session: the host ladder handles them for the main
   * editor, and inside the viewer they must be inert (the child is the
   * only input target). ACTION-based (plan §1.2/M1): the key resolves
   * through the effective keymap, so a user remap of a parent action
   * stays blocked automatically — except `app.input.steer`, which is
   * explicitly retargeted to the child as the accelerated submit gesture.
   * The guard never maintains a physical key list. Esc/Ctrl+O/Enter are
   * deliberately NOT listed — they fall
   * through to the host's exit/fold/submit paths. */
  private viewerParentLockedKey(data: string): boolean {
    const action = this.keybindings.actionFor(data, this.keybindingContext())
    return action !== undefined && VIEWER_BLOCKED_PARENT_ACTIONS.has(action as AppKeybindingId)
  }

  /** Show a render-time placeholder hint on the host editor (empty draft
   * only — it is NEVER part of the draft text). A replacement editor in
   * the seat has no placeholder surface; the hint is host-editor-only. */
  private setViewerPlaceholder(text: string): void {
    this.editor.setPlaceholder(text)
  }

  /** Clear the host editor's render-time placeholder. */
  private clearViewerPlaceholder(): void {
    this.editor.setPlaceholder('')
  }

  /**
   * Set the session head rendered above the transcript: the session identity,
   * model, version, preset, and cwd, wrapped to the terminal width in the
   * responsive whale layout (side-by-side / stacked / compact). Replaces any
   * previous head.
   * @param facts - directory, session id, model, version, and the optional agent preset to display.
   */
  setWelcomeCard(facts: { cwd: string; sessionId: string; model?: string; version: string; preset?: string }): void {
    if (this.workspaceRoot !== facts.cwd) {
      this.workspaceRoot = facts.cwd
      // Path-bearing message components capture the root at construction;
      // discard them when a resumed/switched session changes its cwd.
      this.transcriptProjection.disposeMessageComponents()
    }
    this.welcomeCard.setFacts(facts)
    this.transcriptProjection.rebuildMessages()
    // Session identity mirrors into the extension snapshot (plan §7.2).
    // ALWAYS written, like `permission` below: the snapshot merge is PER FIELD,
    // so an OMITTED field kept the previous session's value alive — a switch to
    // a session whose model projection is unavailable (or a known -> missing
    // transition) reported the OLD model as the new session's fact. An explicit
    // `undefined` clears it; an unavailable fact must never masquerade as a
    // stale one. `cwd` is authoritative HERE (the identity commit carries the
    // session's own workspace), so it is written unconditionally too.
    //
    // ORDERING (whole-PR R15-2): this commit must NOT clear fields the
    // subject's STATUS commit has already proved. The production order is
    // `status.refresh()` (which writes model/cwd/branch for the NEW session,
    // with an explicit `undefined` when a fact is absent) FOLLOWED by this
    // identity commit — so a switch-clear here would overwrite a KNOWN branch
    // the new subject just wrote. `branch` is therefore never touched here.
    this.mainSessionIdText = facts.sessionId
    this.mainWorkspaceRootText = facts.cwd
    this.extensionHost?.updateSession({
      sessionId: facts.sessionId,
      workspaceRoot: facts.cwd,
      title: this.sessionTitleText,
      // The LIVE session's cwd/model: this identity commit is the live owner's,
      // never a display-subject re-point (M3-5 PR1 contract decision).
      cwd: facts.cwd,
      model: facts.model === '' ? undefined : facts.model,
      // The display subject rides along so the published state stays coherent
      // in one update when a viewer is mounted.
      displaySubject: this.displaySubjectSnapshot(),
    })
  }

  /**
   * Toggle the pre-session welcome state (deferred session creation): the
   * card invites the first message; the first real facts replace it.
   */
  setWelcomeIdle(idle: boolean): void {
    this.welcomeCard.setIdle(idle)
    this.transcriptProjection.rebuildMessages()
  }

  setWelcomeWorkspace(workspace: import('./app/surface/display-seam.ts').DisplayWelcomeWorkspace | undefined): void {
    this.welcomeCard.setWorkspace(workspace)
    this.transcriptProjection.rebuildMessages()
  }
  /** The turn threshold at or above which collapsible PROCESS entries
   * (thinking/system/tool) expand under the Ctrl+O master. Memoized on the
   * window identity + master flag: the boundary is consulted per projected
   * Work span / message state, so recomputing it (O(n log n)) per query would
   * be quadratic on a long window. */
  private expandBoundary(): number {
    const memo = this.expandBoundaryMemo
    if (memo !== undefined && memo.messages === this.messages && memo.master === this.transcriptDisclosure.isTranscriptDetailExpanded()) {
      return memo.boundary
    }
    const boundary = !this.transcriptDisclosure.isTranscriptDetailExpanded() || EXPAND_RECENT_TURNS <= 0
      ? Number.POSITIVE_INFINITY
      : recentTurnThreshold(this.messages, EXPAND_RECENT_TURNS, ['thinking', 'system', 'tool'])
    this.expandBoundaryMemo = { messages: this.messages, master: this.transcriptDisclosure.isTranscriptDetailExpanded(), boundary }
    return boundary
  }

  /** The turn threshold at or above which long USER prompts expand under the
   * Ctrl+O master. It measures USER turns only — reusing the process boundary
   * would let a sparse Thinking/System/Tool distribution decide the user fold,
   * and in a pure-chat transcript (no process turns) that threshold collapses
   * to 0 and expands EVERY prompt, defeating the fold's whole purpose. */
  private userExpandBoundary(): number {
    const memo = this.userExpandBoundaryMemo
    if (memo !== undefined && memo.messages === this.messages && memo.master === this.transcriptDisclosure.isTranscriptDetailExpanded()) {
      return memo.boundary
    }
    const boundary = !this.transcriptDisclosure.isTranscriptDetailExpanded() || EXPAND_RECENT_TURNS <= 0
      ? Number.POSITIVE_INFINITY
      : recentTurnThreshold(this.messages, EXPAND_RECENT_TURNS, ['user'])
    this.userExpandBoundaryMemo = { messages: this.messages, master: this.transcriptDisclosure.isTranscriptDetailExpanded(), boundary }
    return boundary
  }

  /** The already-proven Agent-sender display names of the CURRENT presentation
   * subject (`senderSessionId` → name). Owned by the app/surface enrichment
   * (`agent-context-identity.ts`); the renderer only reads it, and only the
   * relay/settled Context cards consume it. */
  private contextSenderLabels: SenderLabelLookup = new Map()

  /** M7: a renderer failure sink (the runner wires the extension
   * service's health ledger — round-1 finding 3: failures must be
   * observable, never swallowed). Optional. */
  private rendererError: ((record: { id: string; error: unknown; slot?: 'message' | 'tool'; owner: string }) => void) | undefined

  /** M7 (P1-08): a renderer RECOVERY sink — called when a renderer that
   * previously failed renders successfully again, so its health record
   * clears (the next failure starts a NEW error generation). */
  private rendererRecovered: ((record: { id: string; slot?: 'message' | 'tool'; owner: string }) => void) | undefined

  /** M7: wire the renderer-failure sink (the runner calls this with the
   * extension service's health recording). The OWNER rides the payload:
   * the health ledger keys records by (slot, owner, id) — two plugins
   * sharing a local renderer id must never conflate diagnostics. */
  setRendererErrorSink(sink: (record: { id: string; error: unknown; slot?: 'message' | 'tool'; owner: string }) => void): void {
    this.rendererError = sink
  }

  /** M7 (P1-08): wire the renderer-recovery sink (owner rides along). */
  setRendererRecoveredSink(sink: (record: { id: string; slot?: 'message' | 'tool'; owner: string }) => void): void {
    this.rendererRecovered = sink
  }

  /**
   * M8: mount a MANAGED overlay for a plugin (plan §13.3). The view is the
   * M4 component kit — the host compiles it, mounts it through the overlay
   * broker (modal stacking, focus, fullscreen migration, teardown) and
   * returns a generation-scoped lease whose close() is idempotent. The
   * surface's final dispose closes every still-owned lease.
   * @param view - the ExtensionView to present.
   * @param options - sizing/positioning hints.
   */
  showExtensionOverlay(
    view: import('./extension/public-types.ts').ExtensionView,
    options: import('./extension/public-types.ts').TuiOverlayOptions = {},
  ): import('./extension/public-types.ts').TuiOverlayHandle {
    // P1-09: a surface that was FINALLY disposed is inert — a late plugin
    // call must never mount on the dead app or mint a new lease (the
    // dispose cleanup already closed every owned lease; a new one would
    // resurrect a handle after teardown). The inert-lease shape matches
    // the no-surface-host path below.
    if (this.disposed) {
      return { close: () => {}, hide: () => {}, show: () => {} }
    }
    const mountOptions = overlayOptionsOf(options)
    // The lease KEEPS the view + options so a fullscreen screen swap can
    // RE-MOUNT it on the new active screen (round-1 finding 2 — a plugin
    // overlay must survive a fullscreen toggle, not become a stale handle
    // on the dead screen). The raw handle dies with the old screen; the
    // lease re-creates it after the swap.
    // The broker owns every logical state (visibility intent, focus intent,
    // z-order); the lease only holds the STABLE managed handle, whose raw
    // projection the broker rebinds after a screen swap.
    let handle: OverlayHandle | undefined
    let closed = false
    const remount = (logical: OverlayHandle): void => {
      if (closed) return
      const compiled = compileView(view)
      const component = compiled.isEmpty ? new Text('', 0, 0) : compiled.component
      this.rebindOverlayRaw(logical, component, mountOptions)
    }
    const mount = (): void => {
      if (closed || handle !== undefined) return
      const compiled = compileView(view)
      const component = compiled.isEmpty ? new Text('', 0, 0) : compiled.component
      handle = this.showOverlayOnHost(component, mountOptions, { remountable: true, remount })
    }
    mount()
    const lease: import('./extension/public-types.ts').TuiOverlayHandle = {
      close: () => {
        if (closed) return
        closed = true
        // Drop the lease from the owned set (round-1 finding 1: a closed
        // lease must not leak until dispose).
        this.extensionOverlayLeases.delete(lease)
        if (handle !== undefined) this.overlayRemounts.delete(handle)
        handle?.hide()
        handle = undefined
      },
      hide: () => {
        if (closed) return
        handle?.setHidden(true)
      },
      show: () => {
        if (closed) return
        handle?.setHidden(false)
      },
    }
    // The surface's dispose closes every still-owned lease: track it.
    this.extensionOverlayLeases.add(lease)
    return lease
  }

  /** M8 test hook: the number of still-owned plugin overlay leases
   * (asserts a closed lease is dropped and dispose clears the set). */
  ownedExtensionOverlayLeasesForTest(): number {
    return this.extensionOverlayLeases.size
  }

  // ── Phase 2: ADVANCED interactive overlays (plan §6/§8) ─────────────────

  /**
   * Phase 2: mount an INTERACTIVE managed overlay hosting a plugin's
   * focused interactive component (plan §8). The host wraps the plugin
   * component (render compiled through the M4 kit, input normalized by
   * the shared Host decoder, focus via the fork's Focusable protocol),
   * mounts it through the overlay broker (modal stacking, focus,
   * fullscreen migration, teardown) and returns a generation-scoped
   * lease. The surface's final dispose closes every still-owned lease.
   * @param component - the plugin's interactive component.
   * @param options - sizing/positioning hints.
   */
  showAdvancedInteractiveOverlay(
    component: import('./extension/advanced-types.ts').AdvancedInteractiveComponent,
    options: import('./extension/public-types.ts').TuiOverlayOptions = {},
  ): import('./extension/advanced-types.ts').AdvancedOverlayLease {
    // A finally-disposed surface is inert: a late plugin call must never
    // mount on the dead app or mint a new lease (same rule as the stable
    // overlay path).
    if (this.disposed) {
      return {
        id: 'inert',
        active: false,
        focused: false,
        focus: () => {},
        blur: () => {},
        invalidate: () => {},
        close: () => {},
        hide: () => {},
        show: () => {},
      }
    }
    const mountOptions = overlayOptionsOf(options)
    const id = `adv-overlay-${++this.advancedOverlayCounter}`
    // The lease KEEPS the component + options so a fullscreen screen swap
    // can RE-MOUNT it on the new active screen (the raw handle dies with
    // the old screen — same contract as the stable overlay lease).
    // The broker owns visibility intent, focus intent and z-order; the lease
    // only holds the STABLE managed handle plus the current host wrapper (the
    // plugin's own component survives the screen swap untouched).
    let wrapper: import('./extension/internal/advanced-overlay.ts').AdvancedOverlayComponent | undefined
    let handle: OverlayHandle | undefined
    let closed = false
    const createWrapper = (): import('./extension/internal/advanced-overlay.ts').AdvancedOverlayComponent =>
      new AdvancedOverlayComponent(
        component,
        () => this.advancedRenderContext(),
        (message: string) => this.notify(`advanced overlay: ${message}`, 'error'),
      )
    const remount = (logical: OverlayHandle): void => {
      if (closed) return
      if (wrapper !== undefined) this.advancedOverlayWrappers.delete(wrapper)
      const created = createWrapper()
      wrapper = created
      this.advancedOverlayWrappers.add(created)
      this.rebindOverlayRaw(logical, created, mountOptions)
    }
    const mount = (): void => {
      if (closed || handle !== undefined) return
      const created = createWrapper()
      wrapper = created
      this.advancedOverlayWrappers.add(created)
      handle = this.showOverlayOnHost(created, mountOptions, { remountable: true, remount })
    }
    mount()
    const lease: import('./extension/advanced-types.ts').AdvancedOverlayLease & { _remount(): void; _recompile(): void } = {
      id,
      get active() {
        return !closed
      },
      get focused() {
        return handle?.isFocused() ?? false
      },
      focus: () => {
        if (closed) return
        handle?.focus()
      },
      blur: () => {
        if (closed) return
        handle?.unfocus()
      },
      invalidate: () => {
        if (closed) return
        wrapper?.invalidate()
        this.requestRender()
      },
      close: () => {
        if (closed) return
        closed = true
        this.advancedOverlayLeases.delete(lease)
        if (wrapper !== undefined) {
          this.advancedOverlayWrappers.delete(wrapper)
          // The wrapper's dispose() runs the plugin's dispose() (isolated
          // inside the wrapper) — the plugin component never outlives its
          // overlay.
          wrapper.dispose()
        }
        if (handle !== undefined) this.overlayRemounts.delete(handle)
        handle?.hide()
        handle = undefined
        wrapper = undefined
      },
      hide: () => {
        if (closed) return
        handle?.setHidden(true)
      },
      show: () => {
        if (closed) return
        handle?.setHidden(false)
      },
      // Host-internal: re-create the raw projection on the CURRENT active
      // screen after a fullscreen swap (the broker keeps the logical node).
      _remount: () => { if (handle !== undefined) remount(handle) },
      // Host-internal: recompile the plugin's render() output (terminal
      // resize — the plugin's render(ctx) must see the new geometry).
      _recompile: () => {
        if (closed) return
        wrapper?.invalidate()
      },
    }
    // The surface's dispose closes every still-owned lease: track it.
    this.advancedOverlayLeases.add(lease)
    return lease
  }

  /** Phase 2: recompile every live ADVANCED overlay wrapper (terminal
   * resize — the plugin's render(ctx) sees the new geometry). */
  private recompileAdvancedOverlays(): void {
    for (const wrapper of this.advancedOverlayWrappers) {
      wrapper.invalidate()
    }
    for (const shell of [...this.companionPanelOverlayShells]) {
      if (!this.companionPanelOverlayShells.has(shell)) continue
      shell.resetPointerGesture()
      shell.notifyViewportResize(this.terminal.columns, this.terminal.rows)
      if (this.companionPanelOverlayShells.has(shell)) shell.invalidate()
    }
  }

  /**
   * Mount a fullscreen companion panel overlay backed by the shared
   * ScrollableExtensionViewShell. The lease exposes the exact body viewport
   * geometry delivered to the plugin context and resize callback.
   */
  showCompanionPanelOverlay(spec: CompanionPanelFullscreenOverlaySpec): CompanionPanelFullscreenLease {
    if (this.disposed) {
      return { width: 0, height: 0, closed: true, update: () => {}, setTitle: () => {}, close: () => {} }
    }
    const overlayWidth = Math.max(1, this.terminal.columns)
    const overlayHeight = Math.max(1, this.terminal.rows)
    const bodyWidth = overlayWidth
    const bodyHeight = computeBodyHeight(overlayHeight).bodyHeight
    const mountOptions: OverlayOptions = {
      width: '100%',
      maxHeight: '100%',
      anchor: 'top-left',
      margin: 0,
      nonCapturing: false,
    }
    let handle: OverlayHandle | undefined
    let closed = false
    let leaseRef: CompanionPanelFullscreenLease | undefined
    const shell = new ScrollableExtensionViewShell({
      title: spec.title,
      slotClass: spec.slotClass,
      initialWidth: overlayWidth,
      initialHeight: overlayHeight,
      getViewportHeight: () => Math.max(1, this.terminal.rows),
      requestRender: () => this.requestRender(),
      onInput: spec.onInput,
      onViewportResize: spec.onViewportResize,
      onClose: () => leaseRef?.close(),
    })
    const remount = (logical: OverlayHandle): void => {
      if (closed) return
      this.rebindOverlayRaw(logical, shell, mountOptions)
    }
    handle = this.showOverlayOnHost(shell, mountOptions, { remountable: true, remount })
    const lease: CompanionPanelFullscreenLease = {
      width: bodyWidth,
      height: bodyHeight,
      get closed() {
        return closed
      },
      update: (view) => {
        if (closed) return
        shell.setView(view)
      },
      setTitle: (title) => {
        if (closed) return
        shell.setTitle(title)
      },
      close: () => {
        if (closed) return
        closed = true
        this.companionPanelOverlayLeases.delete(lease)
        this.companionPanelOverlayShells.delete(shell)
        if (handle !== undefined) this.overlayRemounts.delete(handle)
        handle?.hide()
        handle = undefined
        try {
          spec.onDismissed?.()
        } catch {
          // Dismissed cleanup is isolated so keyboard/dispose paths never throw.
        }
      },
    }
    leaseRef = lease
    this.companionPanelOverlayLeases.add(lease)
    this.companionPanelOverlayShells.add(shell)
    return lease
  }

  /** Phase 2 test hook: the number of still-owned ADVANCED overlay leases. */
  ownedAdvancedOverlayLeasesForTest(): number {
    return this.advancedOverlayLeases.size
  }

  /** Phase 2 test hook: the number of live ADVANCED overlay wrappers
   * (asserts a fullscreen remount drops the old wrapper — the set must
   * not grow across screen migrations). */
  advancedOverlayWrappersForTest(): number {
    return this.advancedOverlayWrappers.size
  }

  /** Phase 2: the live render context for ADVANCED interactive overlays
   * (surfaceId/generation/geometry; `focused` is added by the wrapper). */
  private advancedRenderContext(): Omit<import('./extension/advanced-types.ts').AdvancedRenderContext, 'focused'> {
    return {
      surfaceId: this.extensionHost?.surfaceId ?? 'tui',
      generation: this.generation,
      width: this.terminal.columns,
      height: this.terminal.rows,
    }
  }

  // ── Phase 3: UNSTABLE raw input + low-level surface seam (plan §4–§10) ──

  /** The emergency fail-safe window (ms): three Esc presses within this
   * window trigger the release. */
  private static readonly UNSTABLE_FAILSAFE_WINDOW_MS = 1500

  /**
   * The Host emergency fail-safe detector (plan §7): triple-Esc within
   * {@link UNSTABLE_FAILSAFE_WINDOW_MS} at the SAME capture-session
   * revision. Runs BEFORE the raw captures are consulted, so it cannot be
   * rewritten or consumed by a capture. The first two Esc presses pass
   * through (a plugin surface may use Esc normally); the third is
   * consumed and triggers the release.
   *
   * Stale-press invalidation (round-1 finding): each press is stamped
   * with the raw capture registry revision, which bumps on EVERY
   * register/dispose. A release (fail-safe, owner unload) followed by a
   * re-register therefore invalidates every earlier press — a stale pair
   * from a previous capture session can never make the first Esc of a
   * new session count as the third press.
   * @param data - the normalized input sequence.
   * @returns true when the fail-safe fired (the caller must consume the
   *   sequence and run the release).
   */
  private unstableFailSafe(data: string): boolean {
    // Only a PRESS counts: Kitty CSI-u release/repeat events
    // (`\x1b[27;1:3u` / `\x1b[27;1:2u`) match matchesKey('escape') but
    // must never increment the fail-safe tracker (round-2 finding — a
    // release/repeat would otherwise make the third press fire early).
    if (isKeyRelease(data) || isKeyRepeat(data) || !matchesKey(data, 'escape')) return false
    const revision = this.unstableInputsRevision?.() ?? 0
    const now = Date.now()
    this.unstableEscPresses = this.unstableEscPresses.filter(press =>
      now - press.at < TuiApp.UNSTABLE_FAILSAFE_WINDOW_MS && press.revision === revision)
    this.unstableEscPresses.push({ at: now, revision })
    if (this.unstableEscPresses.length >= 3) {
      this.unstableEscPresses = []
      return true
    }
    return false
  }

  /**
   * Phase 3: the UNSTABLE low-level surface handle (plan §10) — a
   * SELECTED set of host surface capabilities for low-level plugins. It
   * NEVER exposes `TuiApp`, `TuiMainScreen`, `TuiAltScreen` or the
   * terminal object. A finally-disposed surface is inert.
   */
  unstableSurfaceHandle(): import('./extension/unstable-types.ts').UnstableSurfaceHandle {
    const app = this
    return {
      surfaceId: this.extensionHost?.surfaceId ?? 'tui',
      generation: this.generation,
      get width() {
        return app.terminal.columns
      },
      get height() {
        return app.terminal.rows
      },
      requestRender: () => {
        if (app.disposed) return
        app.requestRender()
      },
      mountComponent: (component, options) => app.showUnstableMount(component, options),
    }
  }

  /**
   * Phase 3: mount a low-level component (plan §9 option A) as a capturing
   * overlay. The plugin renders RAW lines and receives the normalized
   * input sequence (the preHostInput contract — no sanitization); the
   * host owns the physical mount, focus, stacking, fullscreen migration
   * and teardown. The surface's final dispose closes every still-owned
   * lease.
   */
  showUnstableMount(
    component: import('./extension/unstable-types.ts').UnstableMountedComponent,
    options: import('./extension/public-types.ts').TuiOverlayOptions = {},
  ): import('./extension/unstable-types.ts').UnstableMountLease {
    if (this.disposed) {
      return {
        id: 'inert',
        active: false,
        focused: false,
        focus: () => {},
        blur: () => {},
        invalidate: () => {},
        close: () => {},
        hide: () => {},
        show: () => {},
      }
    }
    // A low-level Pi component is a surface, not a fixed-size dialog. Keep
    // the default width responsive so a consumer such as pi2dsh receives a
    // fresh render(width) after a terminal resize; explicit plugin sizing
    // remains authoritative.
    const mountOptions = overlayOptionsOf(
      options.width === undefined ? { ...options, width: '100%' } : options,
    )
    const id = `unstable-mount-${++this.unstableMountCounter}`
    let adapter: import('./extension/internal/unstable-mount.ts').UnstableMountedComponentAdapter | undefined
    let handle: OverlayHandle | undefined
    let closed = false
    const createAdapter = (): import('./extension/internal/unstable-mount.ts').UnstableMountedComponentAdapter =>
      new UnstableMountedComponentAdapter(
        component,
        (message: string) => this.notify(`unstable mount: ${message}`, 'error'),
      )
    const remount = (logical: OverlayHandle): void => {
      if (closed) return
      const created = createAdapter()
      adapter = created
      this.rebindOverlayRaw(logical, created, mountOptions)
    }
    const mount = (): void => {
      if (closed || handle !== undefined) return
      const created = createAdapter()
      adapter = created
      handle = this.showOverlayOnHost(created, mountOptions, { remountable: true, remount })
    }
    mount()
    const lease: import('./extension/unstable-types.ts').UnstableMountLease = {
      id,
      get active() {
        return !closed
      },
      get focused() {
        return handle?.isFocused() ?? false
      },
      focus: () => {
        if (closed) return
        handle?.focus()
      },
      blur: () => {
        if (closed) return
        handle?.unfocus()
      },
      invalidate: () => {
        if (closed) return
        this.requestRender()
      },
      close: () => {
        if (closed) return
        closed = true
        this.unstableMountLeases.delete(lease)
        if (adapter !== undefined) {
          adapter.dispose()
        }
        if (handle !== undefined) this.overlayRemounts.delete(handle)
        handle?.hide()
        handle = undefined
        adapter = undefined
      },
      hide: () => {
        if (closed) return
        handle?.setHidden(true)
      },
      show: () => {
        if (closed) return
        handle?.setHidden(false)
      },
    }
    this.unstableMountLeases.add(lease)
    return lease
  }

  /** Phase 2: the ADVANCED editor controls (plan §9) — direct semantic
   * editor actions through the host's editor seat. The host owns
   * submission/session safety; these controls only carry text/cursor/
   * focus. A disposed surface is inert. */
  advancedEditorControls(): import('./extension/advanced-types.ts').AdvancedEditorControls {
    const app = this
    return {
      getEditorState: () => app.editorSeatHolder.snapshot(),
      setEditorText: (text) => {
        // PR2/F4: an extension write obeys the ONE composer admission — a
        // held attempt owns the document (the accepted settlement clears it).
        if (!app.draftWriteAdmitted()) return
        // The shell-editor-mode boundary: the host editor decodes a
        // SERIALIZED draft (`!pwd` → shell mode + body) — a raw write
        // would leave the previous shell mode active and submit the
        // replacement as a shell command. A plugin editor (no mode)
        // receives the raw text.
        app.setSeatSerializedInput(text)
        app.editorSeatHolder.notifyChanged()
      },
      setEditorCursor: (offset) => {
        if (app.disposed) return
        app.seatEditor().setCursor(offset)
        app.editorSeatHolder.notifyChanged()
      },
      insertEditorText: (text, at) => {
        if (!app.draftWriteAdmitted()) return
        const current = app.seatEditor()
        const offset = at ?? current.getCursor()
        const draft = current.getText()
        const next = draft.slice(0, offset) + text + draft.slice(offset)
        current.setText(next)
        current.setCursor(offset + text.length)
        app.editorSeatHolder.notifyChanged()
      },
      pasteToEditor: (text) => {
        if (!app.draftWriteAdmitted()) return
        const current = app.seatEditor()
        const offset = current.getCursor()
        const draft = current.getText()
        const next = draft.slice(0, offset) + text + draft.slice(offset)
        current.setText(next)
        current.setCursor(offset + text.length)
        app.editorSeatHolder.notifyChanged()
      },
      requestEditorFocus: () => {
        if (app.disposed) return
        // Best-effort: focus the seat component only when no capturing flow
        // (question/approval, or a capturing overlay that HOLDS focus) owns
        // the seat — those flows restore their own focus and must never be
        // stolen. A nonCapturing or blurred overlay owns no keyboard.
        if (app.activeQuestions !== undefined || app.approvals.isActive()
          || app.overlayBroker.hasFocusedOverlay()) return
        app.activeScreen.setFocus(app.seatEditor().component)
      },
    }
  }

  /** Phase 2 test hook: the current ADVANCED editor controls (probes the
   * seam without going through the service). */
  advancedEditorControlsForTest(): import('./extension/advanced-types.ts').AdvancedEditorControls {
    return this.advancedEditorControls()
  }

  // ── Phase 4: the imperative UI broker + host-state facade (plan §4A/§4D) ─

  /**
   * Phase 4: the ADVANCED imperative UI broker (plan §4A) — select/
   * confirm/input/notify/custom built on the Host's OWN picker, question
   * flow and notify infrastructure (never a second modal manager). A
   * disposed surface settles every prompt immediately.
   */
  advancedUiBroker(): {
    select(options: import('./extension/advanced-types.ts').AdvancedSelectOptions): Promise<string | undefined>
    confirm(options: import('./extension/advanced-types.ts').AdvancedConfirmOptions): Promise<boolean>
    input(options: import('./extension/advanced-types.ts').AdvancedInputOptions): Promise<string | undefined>
    notify(message: string, options?: import('./extension/advanced-types.ts').AdvancedNotifyOptions): void
    custom(factory: (host: import('./extension/advanced-types.ts').AdvancedCustomHost) => import('./extension/advanced-types.ts').AdvancedInteractiveComponent, options?: import('./extension/public-types.ts').TuiOverlayOptions, signal?: AbortSignal): Promise<unknown>
  } {
    const app = this
    return {
      select: (options) => app.advancedSelect(options),
      confirm: (options) => app.advancedConfirm(options),
      input: (options) => app.advancedInput(options),
      notify: (message, options) => {
        if (app.disposed) return
        app.notify(message, options?.type ?? 'info')
      },
      custom: (factory, options, signal) => app.advancedCustom(factory, options, signal),
    }
  }

  /** Phase 4: imperative selection — a picker overlay resolving with the
   * selected value, or undefined on cancel/abort/dispose. */
  private advancedSelect(options: import('./extension/advanced-types.ts').AdvancedSelectOptions): Promise<string | undefined> {
    if (this.disposed) return Promise.resolve(undefined)
    return new Promise<string | undefined>((resolve) => {
      let settled = false
      // Declared BEFORE settle: an already-aborted signal fires onCancel
      // SYNCHRONOUSLY inside openPicker, so settle must not hit a TDZ
      // reference to handle (round-6 finding — the promise would reject
      // with a ReferenceError instead of resolving undefined).
      let handle: PickerHandle | undefined
      // The zero-arg settle registered in pendingBrokerSettles (the
      // surface-dispose path) — removed on a normal select/cancel/abort
      // (round-2 finding: an anonymous entry would retain the closed
      // picker until surface dispose). Routes through settle() so the
      // dispose path shares the same single-settle semantics (round-3
      // follow-up).
      const brokerSettle = (): void => settle(undefined)
      const settle = (value: string | undefined): void => {
        if (settled) return
        settled = true
        this.pendingBrokerSettles.delete(brokerSettle)
        // Round-5 asymmetry: a settled promise must not retain the
        // picker's abort listener on the caller's signal (the dispose
        // path routes through settle too). Optional-chained: the
        // already-aborted path never registered a listener.
        handle?._removeAbortListener?.()
        resolve(value)
      }
      handle = this.openPicker(
        options.items.map(item => ({ ...item })),
        (value) => settle(value),
        () => settle(undefined),
        {
          header: options.header,
          enableSearch: options.enableSearch,
          width: options.width,
          maxHeight: options.maxHeight,
          signal: options.signal,
        },
      )
      // The surface's dispose settles the prompt (the picker overlay dies
      // with the surface; the promise must not hang). Guarded: an
      // already-aborted signal settles synchronously inside openPicker —
      // the entry must not be added afterwards. If the MOUNT itself settled
      // (e.g. a component that settles from its focus callback), close the
      // just-mounted picker instead of leaking it alongside a stale settle.
      if (settled) {
        handle.close?.()
        handle = undefined
      } else {
        this.pendingBrokerSettles.add(brokerSettle)
      }
    })
  }

  /** Phase 4: imperative confirmation — a yes/no question resolving with
   * the choice; cancel/abort/dispose resolves false. */
  private advancedConfirm(options: import('./extension/advanced-types.ts').AdvancedConfirmOptions): Promise<boolean> {
    const approve = options.approveLabel ?? 'Yes'
    const reject = options.rejectLabel ?? 'No'
    return this.askQuestions([{
      id: 'advanced-confirm',
      question: options.question,
      ...(options.detail === undefined ? {} : { detail: options.detail }),
      options: [{ label: approve }, { label: reject }],
    }], options.signal)
      .then(answers => answers[0]?.selected[0] === approve)
      .catch(() => false)
  }

  /** Phase 4: imperative free-text input — a question with a free-text
   * row resolving with the text; cancel/abort/dispose resolves
   * undefined. */
  private advancedInput(options: import('./extension/advanced-types.ts').AdvancedInputOptions): Promise<string | undefined> {
    return this.askQuestions([{
      id: 'advanced-input',
      question: options.question,
      ...(options.detail === undefined ? {} : { detail: options.detail }),
    }], options.signal)
      .then(answers => answers[0]?.custom)
      .catch(() => undefined)
  }

  /**
   * Phase 4: custom interactive UI (plan §4B) — mount a factory-built
   * interactive component and resolve with the result reported through
   * the public host facade's done(), or undefined on close/cancel/
   * dispose. The factory receives ONLY the public facade — never a
   * private TUI object. A throwing factory is isolated (resolves
   * undefined).
   */
  private advancedCustom(
    factory: (host: import('./extension/advanced-types.ts').AdvancedCustomHost) => import('./extension/advanced-types.ts').AdvancedInteractiveComponent,
    options: import('./extension/public-types.ts').TuiOverlayOptions = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.disposed) return Promise.resolve(undefined)
    const app = this
    return new Promise<unknown>((resolve) => {
      let settled = false
      // Declared BEFORE the factory call: a factory that synchronously
      // calls host.done()/close() must not hit a TDZ reference.
      let lease: import('./extension/advanced-types.ts').AdvancedOverlayLease | undefined
      // The zero-arg settle registered in pendingBrokerSettles (the
      // surface-dispose path) — the set holds `() => void` entries.
      const brokerSettle = (): void => settle(undefined)
      const settle = (result: unknown): void => {
        if (settled) return
        settled = true
        this.pendingBrokerSettles.delete(brokerSettle)
        if (signal !== undefined) signal.removeEventListener('abort', onAbort)
        lease?.close()
        resolve(result)
      }
      // The fiber-cancellation path (round-1 finding): owner unload aborts
      // the signal — the promise settles undefined and the surface closes.
      const onAbort = (): void => settle(undefined)
      if (signal !== undefined) {
        if (signal.aborted) {
          resolve(undefined)
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      const host: import('./extension/advanced-types.ts').AdvancedCustomHost = {
        surfaceId: this.extensionHost?.surfaceId ?? 'tui',
        generation: this.generation,
        get width() { return app.terminal.columns },
        get height() { return app.terminal.rows },
        done: (result) => settle(result),
        close: () => settle(undefined),
      }
      let component: import('./extension/advanced-types.ts').AdvancedInteractiveComponent
      try {
        component = factory(host)
      } catch (error) {
        // Round-4 follow-up: drop the abort listener before returning —
        // a throwing factory never mounts, so the listener must not stay
        // registered on the caller's signal.
        if (signal !== undefined) signal.removeEventListener('abort', onAbort)
        this.notify(`custom UI failed: ${safeErrorMessage(error)}`, 'error')
        resolve(undefined)
        return
      }
      // Round-2 finding: a factory that settles SYNCHRONOUSLY (calls
      // host.done()/close() during the factory call) must not mount the
      // overlay afterwards — the settle already resolved the promise and
      // the lease was still undefined, so the mount would leak forever
      // (the surface-dispose path cannot clean it up either: settle
      // returns early on `settled`).
      if (!settled) {
        lease = this.showAdvancedInteractiveOverlay(component, options)
        if (settled) {
          // The MOUNT itself settled synchronously: the atomic commit focuses
          // the new overlay only after registering its node, so a component
          // onFocus can call host.done() before this call returns. Close the
          // just-mounted overlay and do NOT register the stale settle.
          lease.close()
          lease = undefined
        } else {
          // The surface's dispose settles the promise (the overlay dies with
          // the surface).
          this.pendingBrokerSettles.add(brokerSettle)
        }
      }
    })
  }

  /** Phase 4: the pending broker settles (run on the surface's final
   * dispose — every still-open select/custom promise settles instead of
   * hanging). */
  private readonly pendingBrokerSettles = new Set<() => void>()

  /** Phase 4 test hook: the number of still-pending broker settles
   * (asserts a normal select/custom completion leaves none behind). */
  pendingBrokerSettlesForTest(): number {
    return this.pendingBrokerSettles.size
  }

  /**
   * Phase 4: the ADVANCED host-state facade (plan §4D) — theme query/
   * select, title override, working-indicator override and
   * transcript-detail expansion. A disposed surface is inert.
   */
  advancedHostState(): import('./extension/advanced-types.ts').AdvancedHostState {
    const app = this
    return {
      getTheme: () => app.currentTheme(),
      setTheme: (name) => {
        if (app.disposed) return
        if (name === 'dark' || name === 'light') {
          // A live deliberate override: the palette install commits the intent,
          // Auto invalidation, tracking and the plugin record BEFORE the theme
          // observers can run, and no Host setting is written.
          app.applyTheme(name, { value: name })
          return
        }
        // A registered plugin theme name: the runner resolves the palette
        // through the theme registry (wired below); unknown names are a
        // no-op.
        app.events.onAdvancedSetTheme?.(name)
      },
      setTitle: (title) => {
        if (app.disposed) return
        app.setSessionTitle(title)
      },
      setWorkingMessage: (message) => {
        if (app.disposed) return
        // The override feeds the working row's effective label: a running
        // compaction keeps its own label, the override applies otherwise.
        // The public Advanced-host working message is an external string: it is
        // projected once here, at the display boundary that owns it.
        app.workingMessageOverride = message === undefined ? undefined : sanitizedPhysicalLine(message)
        app.reconcileWorkingRow()
        app.requestRender()
      },
      // Both names drive the SAME runtime state — one field, two spellings
      // (post-F6 plan §5.6: `setToolsExpanded` is the deprecated alias).
      setTranscriptDetailExpanded: (expanded) => {
        if (app.disposed) return
        app.setTranscriptDetailExpanded(expanded)
      },
      setToolsExpanded: (expanded) => {
        if (app.disposed) return
        app.setTranscriptDetailExpanded(expanded)
      },
    }
  }

  /** Phase 4 test hook: the current ADVANCED host-state facade. */
  advancedHostStateForTest(): import('./extension/advanced-types.ts').AdvancedHostState {
    return this.advancedHostState()
  }

  /** Phase 4 test hook: the working indicator's current label (probes the
   * working-message override). */
  workingTextForTest(): string {
    return this.working.messageText()
  }

  /** Phase 2: the ADVANCED overlay lease id counter. */
  private advancedOverlayCounter = 0
  /** Phase 2: the last geometry the ADVANCED overlays were recompiled at
   * (the resize latch — recompile only on an actual geometry change). */
  private lastAdvancedGeometry: { width: number; height: number } = { width: -1, height: -1 }
  /** PR #57 review: the last terminal geometry + surface the footer
   * composed at. The footer's physical-line budget derives from the
   * terminal geometry AND the active surface (the fullscreen root does
   * not mount the widget zones), so a resize OR a fullscreen toggle must
   * recompose the footer before the frame paints — the latch keeps the
   * recompose change-only (the MEASURED effective total is part of the
   * key, so a widget-zone bake re-composes too). */
  private lastFooterGeometry: { surface: 'main' | 'alt'; width: number; height: number; total: number } = {
    surface: 'main', width: -1, height: -1, total: -1,
  }
  /** Latest raw visual-line fact observed or composed for the ↓ hint.
   *  Navigation notifications compare against this baseline; each committed
   *  Footer compose refreshes it, including onChange-only text rewraps. */
  private taskQuickPaintedBoundary: boolean | undefined
  /** The last terminal width the transcript components were built at (the
   * right-gutter resize latch): a width change rebuilds the width-baked
   * folds, so a stale truncation never wraps at the new paint width. */
  private lastTranscriptWidth = -1

  /** M9: the host default editor adapted to the seat surface. The fork's
   * cursor is `{line, col}`; the seat uses a flat OFFSET (line lengths
   * summed + col), so plugin editors and the host agree on one shape. */
  private hostEditorAdapter(): import('./tui/interaction/editor-seat-holder.ts').HostEditorAdapter {
    // Capture the editor so object-literal getters keep the right `this`.
    const editor = this.editor
    // Editor.setTextAndCursor/replaceTextUndoable normalize CRLF/CR and expand
    // tabs before clamping the cursor. Convert the flat replacement offset
    // against that same stored representation, otherwise a tab/newline before
    // the cursor would shift the host position by a different amount.
    const mapFlatTextAndCursor = (text: string, offset: number): {
      text: string
      cursor: { line: number; col: number }
    } => {
      const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\t/g, '    ')
      const lines = normalized.split('\n')
      let remaining = Math.max(0, Math.min(offset, text.length))
      const rawPrefix = text.slice(0, remaining)
      remaining = rawPrefix.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\t/g, '    ').length
      let line = 0
      for (; line < lines.length; line++) {
        const length = lines[line]?.length ?? 0
        if (remaining <= length) break
        remaining -= length + 1
      }
      const targetLine = Math.min(line, Math.max(0, lines.length - 1))
      return { text: normalized, cursor: { line: targetLine, col: remaining } }
    }
    return {
      getText: () => editor.getText(),
      // P1 (large-paste external-editor loss): the draft that LEAVES the
      // editor context must carry the REAL paste content — getText()
      // returns `[paste #N +123 lines]` markers whose registry is cleared
      // by the later restore, so $EDITOR and draft snapshots would keep
      // only the marker text. The fork Editor expands via its registry.
      getExpandedText: () => editor.getExpandedText(),
      getExpandedCursor: () => editor.getExpandedCursor(),
      setText: (text) => editor.setText(text),
      clearDraftAfterSubmit: () => editor.clearDraftAfterSubmit(),
      retireDraftImageFromUndo: (placeholder) => editor.retireDraftImageFromUndo(placeholder),
      isShowingAutocomplete: () => editor.isShowingAutocomplete(),
      getInputMode: () => editor.getInputMode(),
      setInputMode: (mode) => editor.setInputMode(mode),
      setSerializedInput: (text) => editor.setSerializedInput(text),
      getCursor: () => {
        const cursor = editor.getCursor()
        const lines = editor.getText().split('\n')
        let offset = 0
        for (let line = 0; line < cursor.line && line < lines.length; line++) {
          offset += lines[line]!.length + 1
        }
        return offset + cursor.col
      },
      setCursor: (offset) => {
        const text = editor.getText()
        const lines = text.split('\n')
        let remaining = Math.max(0, Math.min(offset, text.length))
        for (let line = 0; line < lines.length; line++) {
          const length = lines[line]?.length ?? 0
          if (remaining <= length) {
            editor.setCursor?.({ line, col: remaining })
            return
          }
          remaining -= length + 1
        }
        const line = Math.max(0, lines.length - 1)
        editor.setCursor?.({ line, col: lines[line]?.length ?? 0 })
      },
      setTextAndCursor: (text, offset) => {
        const mapped = mapFlatTextAndCursor(text, offset)
        editor.setTextAndCursor(mapped.text, mapped.cursor)
      },
      replaceTextUndoable: (text, offset) => {
        const mapped = mapFlatTextAndCursor(text, offset)
        editor.replaceTextUndoable(mapped.text, mapped.cursor)
      },
      cancelAutocomplete: () => editor.cancelHostAutocomplete(),
      insertTextAtCursor: (text) => editor.insertTextAtCursor(text),
      handleInput: (data) => editor.handleInput(data),
      runWithoutChange: <T>(task: () => T): T => {
        const onChange = editor.onChange
        editor.onChange = undefined
        try {
          return task()
        } finally {
          editor.onChange = onChange
        }
      },
      get focused() { return editor.focused },
      borderColor: (text) => editor.borderColor(text),
      invalidate: () => editor.invalidate(),
      addToHistory: (text) => editor.addToHistory(text),
      clearHistory: () => editor.clearHistory(),
      component: editor,
    }
  }

  /**
   * M9: reconcile the seat with the editor registry's current winner —
   * perform the atomic handoff when the winner changed. Called after the
   * registry revision changes (the runner wires it) and at construction.
   */
  reconcileEditorWinner(): void {
    const registry = this.editorRegistry
    if (registry === undefined) return
    const winner = registry.winner()
    const current = this.editorSeatHolder.currentEditor()
    const targetId = winner?.id
    if (current.id === (targetId ?? 'host')) return
    // A replacement Editor seat is a new keyboard owner. Retire Quick before
    // the atomic handoff so focus restoration never targets the old seat.
    this.leaveTaskQuick()
    // The outgoing seat's paste ranges are dead: the incoming editor holds a
    // different document/Undo authority and must never inherit a span.
    this.pasteRanges.retireAll()
    this.pasteEditAnchor = undefined
    // Perform the atomic handoff (create → transfer → mount → dispose).
    // The registry revision rides along so a failed target's guard clears
    // on a same-id re-registration (round-1 finding 4).
    this.editorSeatHolder.handoff(winner === undefined ? undefined : {
      id: winner.id,
      create: (host) => winner.create(host),
    }, registry.snapshot().revision)
    // Re-mount the seat child: the editor seat now holds the new
    // occupant's component (the host default editor or the plugin's).
    this.mountSeatChild()
    // A replacement editor is a new draft-text/mode authority (a host editor
    // may also have a different paste registry): re-project the preview.
    this.invalidateDraftPreviewCaches()
    // The handoff rewrote the host editor's draft (and pushed its own undo
    // state) while `current` was still the outgoing occupant: reconcile the
    // host undo leases against the NOW-visible draft and the host snapshots.
    this.reconcileDraftImageUndo()
  }

  /**
   * M9: mount the CURRENT seat occupant's component into the editor seat
   * (the host default editor or the plugin winner's compiled view). The
   * question flow's seat restore uses the same path, so a plugin editor
   * survives a question round-trip.
   *
   * P1-06/P1-10: the mount ALSO transfers focus to the new occupant when
   * the editor seat currently owns input — after a handoff the plugin
   * editor's component must actually receive keys (typing, arrows), not
   * leave the old host Editor focused. Focus transfer is skipped while a
   * capturing owner (question/approval/save-location or a capturing overlay
   * that HOLDS keyboard focus) holds the seat — those owners restore their
   * own focus. A nonCapturing or blurred overlay has released the keyboard
   * and therefore never fences the handoff.
   */
  private mountSeatChild(): void {
    // Re-vendor lifecycle follow-up P1 + Phase 3A / PR-B: the CAPTURE FENCE —
    // the physical seat shows ONE occupant derived from the LIVE owner (a
    // Question frame, a Save Location frame, an ACTIVE optional tenant, else
    // the latest seat editor). While a blocking owner holds the seat, only the
    // holder state may update (new winner / recompiled view); its frame is
    // simply re-projected, never evicted. `undefined` means a blocking owner
    // is live but its frame is not ready yet: a synchronous callback's late
    // tail must not project the editor (or another tenant) over it.
    //
    // Phase 3A / PR-B: this is one of the active RE-PROJECTION entries, so the
    // optional tenant's caller subject is re-validated first: a stale ACTIVE
    // record is retired here (exactly once, before the projection) instead of
    // being left painted with the fork still dispatching keys to it.
    this.revalidateOptionalSeat()
    const occupant = this.seatFallbackComponent()
    if (occupant === undefined) return
    this.editorSeat.replace(occupant)
    // Focus follows the occupant: if the seat owns input right now (no
    // question/approval/save-location and no capturing overlay that HOLDS
    // keyboard focus), the occupant must be the focused component — otherwise
    // every key after a handoff still targets the old host Editor (P1-06 probe
    // would see the WRONG focused component and plugin bindings would steal
    // editor keys). A nonCapturing or blurred capturing overlay has released
    // the keyboard, so it must NOT fence the handoff.
    if (this.activeQuestions === undefined && !this.approvals.hasPending()
      && this.activeSaveLocation === undefined
      && !this.overlayBroker.hasFocusedOverlay()) {
      this.activeScreen.setFocus(occupant)
    }
  }

  /**
   * Project the LIVE seat owner into the SHARED seat mount without touching
   * physical focus — both screens project the SAME editor-seat object, so a
   * screen swap only has to re-sync the projection before the caller focuses
   * the screen it switches to (Phase 3A / PR-B: a stale tenant must never stay
   * painted across a swap).
   */
  private projectSeatOccupant(): void {
    const occupant = this.seatFallbackComponent()
    if (occupant === undefined) return
    this.editorSeat.replace(occupant)
  }

  /**
   * Project one approval action sheet as the blocking editor-seat occupant:
   * suspend the visible managed roots, install the frame, hand it the keyboard
   * and repaint. A Question/Save owner outranks the approval; its own settle
   * projects this frame through the live seat derivation instead (the approval
   * frame is already built and stays answerable).
   */
  private mountApprovalSeat(pending: PendingApproval): void {
    const frame = pending.frame
    if (frame === undefined || this.disposed) return
    // A live Question/Save owner outranks the approval's seat projection. The
    // frame stays built; that owner's settle projects it through the live seat
    // derivation and transfers the suspension graph.
    const blockerLive = (): boolean =>
      this.activeQuestions !== undefined || this.activeSaveLocation !== undefined
    if (blockerLive()) return
    this.clearModalPeekState()
    this.syncQueueLayout(this.terminal.columns, this.terminal.rows)
    const focusRevision = this.overlayBroker.focusTransitionRevision()
    this.overlayBroker.suspendVisibleRoots(pending)
    // A synchronous focus/blur callback inside the suspension may settle/replace
    // THIS prompt or present a higher-priority Question/Save. Only a still-live
    // approval that is STILL the derived seat occupant may be projected/focused;
    // otherwise the callback's newer owner keeps the physical seat and focus.
    if (this.disposed || this.approvals.activeFrame() !== frame || blockerLive()) return
    this.mountSeatChild()
    if (this.disposed || this.approvals.activeFrame() !== frame || blockerLive()
      || this.seatFallbackComponent() !== frame) return
    // A callback inside the suspension may have handed the keyboard to a NEWER
    // managed overlay (an explicit focus or a newer capturing mount). That newer
    // intent wins over this mount's late focus; the approval stays projected and
    // takes the keyboard back through the broker's live seat derivation once the
    // newer owner leaves.
    if (this.overlayBroker.focusTransitionRevision() !== focusRevision
      && this.overlayBroker.hasFocusedOverlay()) {
      this.publishFocusSeat()
      this.requestRender()
      return
    }
    this.activeScreen.setFocus(frame)
    this.publishFocusSeat()
    this.requestRender()
  }

  /**
   * Unproject an approval seat frame and re-project the LIVE occupant. This
   * deliberately does NOT reveal the roots the prompt suspended: a queued
   * successor must mount first (`showNext`), so the successor's own suspension
   * can inherit the hidden roots without a transient reveal/focus between
   * prompts. `resumeApprovalSuspension` runs after that handover decision.
   */
  private releaseApprovalSeat(pending: PendingApproval): void {
    if (this.modalPeek?.kind === 'approval' && this.modalPeek.owner === pending.frame) {
      this.clearModalPeekState()
    }
    this.unprojectApprovalSeat(pending, 'approval seat release')
  }

  /** Abandon a FAILED approval presentation with the same identity-fenced
   * seat obligation (the runtime has cleared the active slot). */
  private rollbackApprovalSeat(pending: PendingApproval): void {
    if (this.modalPeek?.kind === 'approval' && this.modalPeek.owner === pending.frame) {
      this.clearModalPeekState()
    }
    this.unprojectApprovalSeat(pending, 'approval seat rollback')
  }

  /**
   * Resume/transfer the roots the released approval suspended. Runs AFTER the
   * runtime's successor decision: a mounted successor is the live suspension
   * owner, so the broker transfers the handles without revealing/focusing them;
   * only a truly drained queue reveals once and restores the live seat owner.
   */
  private resumeApprovalSuspension(pending: PendingApproval): void {
    runSyncDisposalSteps('approval suspension resume', [
      () => this.overlayBroker.resumeSuspendedRoots(pending),
      // Never steal the keyboard from a root/overlay the resume or a callback
      // just focused; with no focused overlay this restores the live seat owner
      // (editor / optional tenant / newer blocker).
      () => this.focusSeatFallback(),
      () => this.publishFocusSeat(),
      () => this.requestRender(),
    ])
  }

  private unprojectApprovalSeat(_pending: PendingApproval, label: string): void {
    runSyncDisposalSteps(label, [
      () => this.mountSeatChild(),
      () => this.syncQueueLayout(this.terminal.columns, this.terminal.rows),
      () => this.publishFocusSeat(),
      () => this.requestRender(),
    ])
  }

  /**
   * The frame-row grant for the approval action sheet: the C1-A reading target
   * (~60%, expanded ~80%) capped by the REAL pinned chrome so the header,
   * footer and pinned bands keep their rows. On a fullscreen surface the last
   * painted chrome boxes are authoritative; a regular document can scroll and
   * only needs the percentage.
   */
  private approvalSeatRows(expanded: boolean): number {
    const rows = Math.max(1, this.terminal.rows)
    const width = Math.max(1, this.terminal.columns)
    const target = Math.floor(rows * (expanded ? 0.8 : 0.6))
    const painted = (component: Component): number =>
      this.fullscreen?.getPaintedBox(component)?.height ?? 0
    // The bottom pinned chrome always belongs to its owner (footer, widget
    // zone, Task Quick). One transcript row is reserved on a surface tall
    // enough to have a real transcript region.
    const bottomChrome = this.widgetsBelow.render(width).length
      + this.footer.render(width).length
      + (this.fullscreen === undefined ? 0 : painted(this.taskQuick))
    // The header is pinned on BOTH roots; the regular document must not clip
    // it just because the seat frame grew.
    let chrome = this.header.render(width).length + bottomChrome
    if (this.fullscreen !== undefined) {
      chrome += painted(this.viewerSubjectBar)
        + painted(this.widgetsAbove) + painted(this.draftImagePreview)
        + painted(this.working)
        + this.queuePane.render(width).length + painted(this.goalLine)
        + painted(this.worktreeDock)
        + painted(this.todoPanel) + painted(this.dock)
    }
    const ceiling = rows - chrome - (rows >= 12 ? 1 : 0)
    // A small terminal still gets enough rows for the title/danger facts, one
    // reading row and the pinned actions; the sheet's own degradation decides
    // what to drop when even that floor cannot fit, and a grant below its
    // minimum paints one truthful resize row instead of a clipped box.
    const floor = Math.min(ceiling, 8)
    return Math.max(1, Math.min(ceiling, Math.max(floor, target)))
  }

  /**
   * Focus the LIVE seat owner as the fallback TAIL of a settle. It never
   * overwrites a keyboard owner that a synchronous callback established inside
   * the SAME batch: a capturing overlay that took focus is the NEWER fact, and
   * the broker restores its own owner right after. This is what keeps a
   * pre-settle snapshot from stealing the keyboard back (Phase 3A / PR-B §B3).
   * A blocking owner whose frame is not built yet yields `undefined` from the
   * seat derivation, so this never focuses a not-yet-painted frame.
   */
  private focusSeatFallback(): void {
    if (this.disposed || this.overlayBroker.hasFocusedOverlay()) return
    const owner = this.seatFallbackComponent()
    if (owner === undefined) return
    this.activeScreen.setFocus(owner)
  }

  /**
   * Phase 3A / PR-B: re-validate the optional tenant's caller subject at every
   * ACTIVE input / re-projection / focus entry. A record whose `isCurrent()`
   * went false is RETIRED here (its caller cleanup runs once, exactly like the
   * explicit close) and the seat re-projects + focuses the live owner, so the
   * shared physical mount and the live derivation can never drift apart and
   * the fork's fall-through can never reach a stale component.
   * @returns whether the record still stands after the re-validation.
   */
  private revalidateOptionalSeat(): boolean {
    const record = this.optionalSeat
    if (record === undefined || record.finalized) return false
    if (record.isCurrent()) return true
    this.retireOptionalSeat(record.token)
    return false
  }

  /**
   * Phase 3A / PR-B: whether the optional seat tenant is the LIVE physical
   * keyboard owner — ACTIVE, not finalized, still current and the RESOLVED
   * input owner of the active screen (a seat-mount focus resolves to its live
   * occupant). This is the ONLY state in which the tenant takes ordinary keys
   * and the only state the protocol sink fence guards.
   */
  private optionalSeatOwnsKeyboard(): boolean {
    const record = this.optionalSeat
    return record !== undefined && record.phase === 'active' && !record.finalized
      && record.isCurrent()
      && this.ownsPhysicalKeyboard(record.component)
  }

  /**
   * Phase 3A / PR-B: the LAST input listener on a screen — a raw terminal
   * protocol chunk must never be DELIVERED to the optional seat tenant. Every
   * earlier owner has already run: the host router (which keeps its own
   * Esc/exit/raw/protocol policy) and, in fullscreen, the alt screen's viewport
   * listener (which must still observe FOCUS_OUT for its selection cleanup and
   * keeps every mouse event it recognizes). This fence therefore only decides
   * what the FOCUSED COMPONENT would receive: it consumes a host-classified
   * protocol chunk while an optional record physically holds the keyboard
   * (current OR stale — a stale one is retired first), and is completely inert
   * otherwise, so the pre-existing editor / overlay / viewport routing is
   * unchanged.
   */
  private protocolSinkFence(data: string): TuiInputListenerResult {
    if (!isProtocolInputChunk(data)) return undefined
    // Re-validate FIRST: a stale record is retired here even when the chunk
    // never reaches the key ladder (the mouse / focus-report branches return
    // before it), so the live winner is re-projected and focused and the stale
    // component can neither stay painted nor keep the keyboard.
    this.revalidateOptionalSeat()
    if (!this.optionalTenantHoldsFocus()) return undefined
    return { consume: true }
  }

  /**
   * Phase 3A / PR-B: whether an optional record — whatever its caller subject —
   * is the RESOLVED input owner of the active screen (the physical focus,
   * unwrapped through the seat mount). This is exactly the state in which the
   * fork's fall-through would deliver a raw protocol chunk to it, so the
   * protocol sink fence uses that fact (the key ladder keeps using the stricter
   * ACTIVE + current predicate).
   */
  private optionalTenantHoldsFocus(): boolean {
    const record = this.optionalSeat
    return record !== undefined && !record.finalized
      && this.ownsPhysicalKeyboard(record.component)
  }

  /**
   * Phase 3A / PR-B: park the optional tenant for a blocking owner whose intent
   * is ALREADY committed, rolling that intent back when the park's stale-tenant
   * retirement runs a throwing caller cleanup. The seat is re-projected to the
   * live owner first, so the retired component stops being painted and focused;
   * the original failure then propagates.
   */
  private parkOptionalSeatOrRollback(
    abandon: () => void,
    steps: readonly (() => void)[],
  ): void {
    try {
      this.parkOptionalSeat()
    } catch (error) {
      // The rollback COMPLETES the independent obligations the park would have
      // finished. Each `steps` entry (state latch, abort binding, identity fenced
      // slot clear, prompt release) is attempted on its own, the presentation's
      // OWN abandonment obligation runs (the exception leaves this presentation,
      // so its `abandonIfDead` fence never does): a Question advances its FIFO
      // successor, and any suspension root a callback acquired while the state
      // still owned the seat is handed back,
      // the seat projects the live owner again (the retired tenant stops being
      // painted/focused), the derived seat is re-published (a hostless TuiApp
      // only mirrors it through the render funnel's host branch) and the frame
      // repaints — all before the original failure propagates.
      rollbackBlockingPresentation(error, [
        ...steps,
        abandon,
        () => this.mountSeatChild(),
        () => this.publishFocusSeat(),
        () => this.requestRender(),
      ])
    }
  }

  /**
   * Phase 3A / PR-B: hand back the suspension roots an ABANDONED presentation
   * acquired. A callback inside its presentation window can open a NEWER
   * overlay, which the broker appends to THIS state's suspension set (the modal
   * already owns the seat) — dropping the state without resuming them would
   * strand live roots hidden with nobody left to restore them. An EMPTY set is
   * deliberately left alone: resuming it would re-focus an unrelated root.
   */
  private releaseAbandonedSuspension(state: { suspendedOverlays: Set<OverlayHandle> }): void {
    if (state.suspendedOverlays.size === 0) return
    this.overlayBroker.resumeSuspendedRoots(state)
  }

  /**
   * Phase 3A / PR-B: stop a presentation a synchronous callback killed. Returns
   * whether the caller must return — after handing any suspension roots the
   * dead state acquired back to the broker (see
   * {@link releaseAbandonedSuspension}).
   */
  private abandonIfDead(live: boolean, state: { suspendedOverlays: Set<OverlayHandle> }): boolean {
    if (live) return false
    this.releaseAbandonedSuspension(state)
    return true
  }

  /**
   * Phase 3A / PR-B: whether a presentation of one flow is still allowed to
   * continue — the flow is the live active question, not settled, and the
   * surface is alive. Re-read after EVERY step of `presentQuestion` that can
   * run a synchronous callback (the Save Location handoff, the broker
   * suspension, a focus transition): a flow a callback preempted or cancelled
   * must never mount, focus or publish its frame.
   */
  private questionFlowIsLive(state: QuestionState): boolean {
    return !this.disposed && this.activeQuestions === state && state.settled !== true
  }

  /**
   * Phase 3A / PR-B: whether a Save Location presentation may still continue —
   * the prompt is the live active one, not settled, and the surface is alive.
   * The mirror of `questionFlowIsLive`, re-read after every step of
   * `presentSaveLocation` that can run a synchronous callback (the park, the
   * activity projection, the broker suspension, a focus transition): a prompt a
   * cleanup callback cancelled or replaced must never mount, focus or publish a
   * frame — nor hide a live overlay root into its own dead suspension set.
   */
  private saveLocationFlowIsLive(state: SaveLocationState): boolean {
    return !this.disposed && this.activeSaveLocation === state && state.settled !== true
  }

  /**
   * The ONE component the physical editor seat should currently project,
   * derived from the LIVE owner (Phase 3A / PR-B): a Question frame outranks a
   * Save Location frame, a live Approval action sheet (the blocking seat owner)
   * outranks an ACTIVE optional tenant, and the latest host/plugin editor is the
   * final fallback. An approval whose frame is not built yet returns
   * `undefined` (a callback's late tail must not project the editor over it).
   * A PARKED, finalized or stale tenant is never returned — the seat is not a
   * place where a parked panel waits for its next key.
   */
  private seatFallbackComponent(): Component | undefined {
    const question = this.activeQuestions
    if (question !== undefined) return question.frame
    const saveLocation = this.activeSaveLocation
    if (saveLocation !== undefined) return saveLocation.frame
    if (this.approvals.isActive()) return this.approvals.activeFrame()
    const optional = this.optionalSeat
    if (optional !== undefined && optional.phase === 'active'
      && !optional.finalized && optional.isCurrent()) {
      return optional.component
    }
    return this.seatEditor().component
  }

  /**
   * Whether the seat editor (host default or plugin winner) currently owns the
   * PHYSICAL seat projection. A live Question/Save/Approval frame or an ACTIVE
   * optional tenant owns it instead.
   */
  private seatEditorOwnsProjection(): boolean {
    return this.seatFallbackComponent() === this.seatEditor().component
  }

  /**
   * Whether a BLOCKING owner (or the final disposal of the surface) currently
   * outranks the optional seat tenant. Every entry is read from its own live
   * authority — never inferred from focus, overlay existence or a cached flag.
   */
  private optionalSeatBlocking(): boolean {
    return this.disposed
      || this.activeQuestions !== undefined
      || this.approvals.hasPending()
      || this.activeSaveLocation !== undefined
  }

  /**
   * Phase 3A / PR-B: open the ONE optional editor-seat tenant. The REFUSE gate
   * is evaluated BEFORE the factory, so a blocked request is a normal capacity
   * result: no factory call, no `close`, no notification, and no change to the
   * blocking owner.
   *
   * Reentrancy: the request revision is committed FIRST, then the previous
   * tenant is retired (its `close` may synchronously open a newer one), then
   * the candidate is built (the factory may also re-enter). A candidate whose
   * revision / blocking state / caller currentness went stale during either
   * window releases ITSELF exactly once and is never installed.
   * @param create - the caller's factory for the tenant spec.
   * @returns the caller's lease, or `undefined` when refused.
   */
  private tryOpenOptionalSeatTenant(create: () => OptionalSeatSpec): { close(): void } | undefined {
    if (this.optionalSeatBlocking()) return undefined
    const revision = (this.optionalSeatRevision += 1)
    const previous = this.optionalSeat
    // Commit the newer intent BEFORE the old owner's callback can run, so a
    // synchronous open from inside that callback is the newer fact.
    if (previous !== undefined) this.retireOptionalSeat(previous.token)
    const spec = create()
    if (this.optionalSeatRevision !== revision || this.optionalSeatBlocking() || !spec.isCurrent()) {
      // The candidate lost the race: release exactly what THIS request
      // created, without touching whichever tenant won meanwhile.
      runSyncDisposalSteps('optional seat candidate release', [() => spec.close()])
      return undefined
    }
    const record: OptionalSeatRecord = {
      component: spec.component,
      isCurrent: spec.isCurrent,
      close: spec.close,
      token: {},
      phase: 'active',
      finalized: false,
    }
    // History is an editor-seat tenant, not a Task Quick child. Retire Quick
    // only after the candidate has passed its currentness gate, and before the
    // tenant becomes the live seat occupant.
    this.leaveTaskQuick()
    this.optionalSeat = record
    this.mountSeatChild()
    this.publishFocusSeat()
    this.requestRender()
    return { close: () => this.retireOptionalSeat(record.token) }
  }

  /**
   * Retire one optional tenant (caller close, stale subject, replacement):
   * drop the identity FIRST so no later settle/restore can resurrect it, latch
   * `finalized` BEFORE the caller's cleanup, then attempt the cleanup and the
   * fallback projection as INDEPENDENT steps. The projection only runs while
   * this record was the ACTIVE seat owner AND no newer tenant / blocking owner
   * took the seat during the cleanup; a stale lease is a strict no-op.
   */
  private retireOptionalSeat(token: object): void {
    const record = this.optionalSeat
    if (record === undefined || record.token !== token || record.finalized) return
    this.optionalSeat = undefined
    record.finalized = true
    const wasProjected = record.phase === 'active'
    runSyncDisposalSteps('optional seat retire', [
      // The caller's ONE real cleanup path (never `component.dispose()`: the
      // optional component is caller-owned).
      () => record.close(),
      () => {
        if (!wasProjected || this.optionalSeat !== undefined || this.optionalSeatBlocking()) return
        this.mountSeatChild()
        this.publishFocusSeat()
        this.requestRender()
      },
    ])
  }

  /**
   * Park the optional tenant: a BLOCKING owner is taking the seat. This only
   * commits the phase — the tenant keeps its own component/state and is never
   * disposed — and re-projects the seat to the live owner. The caller must
   * have committed the blocking intent first, so a `focusSeatOwner()` fired by
   * the blocker's own suspension never points at the parked component.
   */
  private parkOptionalSeat(): void {
    const record = this.optionalSeat
    if (record === undefined || record.finalized || record.phase === 'parked') return
    record.phase = 'parked'
    this.mountSeatChild()
  }

  /**
   * Restore the optional tenant after the LAST blocking owner left. The
   * subject predicate and the live blocker set are re-read here (never from a
   * pre-settle snapshot); a stale subject is retired and the latest seat
   * editor is projected instead.
   */
  private maybeRestoreOptionalSeat(): void {
    const record = this.optionalSeat
    if (record === undefined || record.finalized || record.phase === 'active') return
    if (this.optionalSeatBlocking()) return
    if (!record.isCurrent()) {
      this.retireOptionalSeat(record.token)
      return
    }
    record.phase = 'active'
    this.mountSeatChild()
    this.publishFocusSeat()
    this.requestRender()
  }

  /**
   * M9: the CURRENT seat editor (all host editor access routes through
   * this — plan §14: business code stops scattering this.editor.*).
   */
  private seatEditor(): import('./tui/interaction/editor-seat-holder.ts').SeatEditor {
    return this.editorSeatHolder.currentEditor()
  }

  /**
   * The component that REALLY receives the keyboard right now — the physical
   * focus resolved through the editor-seat mount.
   *
   * Two evidenced cases: the active screen's physical focus IS the input owner,
   * or the fork installed the editor-seat MOUNT as the focus owner because a
   * fullscreen mouse press inside the seat requested focus at the container
   * root (the vendored Container's X051 focus ownership: `dispatchMouseEvent`
   * re-targets the delegating container, and `Container.focused`/`handleInput`
   * forward to the pressed child). The mount is a layout slot, never the input
   * owner, so its single live occupant is the answer.
   *
   * Consumers keep their own business admission ON TOP of this predicate; it
   * answers the focus question only and never substitutes for `seatEditor()`
   * identity, ACTIVE/current tenant checks or the modal-owner gates.
   */
  private physicalInputOwner(): Component | null {
    const focused = this.activeScreen.getFocusedComponent()
    if (focused === null) return null
    if (focused !== this.editorSeat) return focused
    return this.editorSeat.occupant ?? focused
  }

  /** Whether `target` is the component that really receives the keyboard. */
  private ownsPhysicalKeyboard(target: Component): boolean {
    return this.physicalInputOwner() === target
  }

  /**
   * The shell-editor-mode boundary: serialize a VISIBLE SEAT draft into
   * the wire form the shell dispatch understands. The HOST editor's mode
   * prefixes the draft (`!` / `!!`); a plugin editor has no mode — its
   * text IS the wire form (a stale hidden-host mode must never leak into
   * a plugin editor's submission). Every caller passes text read from the
   * VISIBLE seat. The HOST editor's own onSubmit does NOT use this: its
   * text is the host editor's body and serializes from the host editor's
   * mode (host execution mode — see the onSubmit wiring).
   */
  private serializeSeatDraft(text: string): string {
    const seat = this.seatEditor()
    const mode = seat.id === 'host' ? this.editor.getInputMode() : 'prompt'
    return serializeEditorInput(mode, text)
  }

  /**
   * The visible seat draft in WIRE form with fork paste markers EXPANDED
   * (round-2 review P1): every path where draft text LEAVES the editor's
   * own context — the wire (submit/steer/queue), draft parking slots, the
   * viewer submission — must carry the REAL paste content; getText()'s
   * `[paste #N …]` markers orphan as soon as any later restore clears the
   * registry, silently replacing the pasted content with the marker text.
   * Plugin editors without a registry fall back to getText().
   */
  private expandedSeatWireDraft(): string {
    const seat = this.seatEditor()
    return this.serializeSeatDraft(seat.getExpandedText?.() ?? seat.getText())
  }

  /**
   * The effective input mode of the VISIBLE seat editor: the host
   * editor's mode, or prompt semantics for a plugin editor (which has no
   * mode). Routing and chrome (the ↓ task-browser gate, the footer hint)
   * must read THIS — never the hidden host editor's mode, which can be
   * stale while a plugin occupies the seat after a shell-mode handoff.
   */
  private seatInputMode(): EditorInputMode {
    return this.seatEditor().getInputMode?.() ?? 'prompt'
  }

  /**
   * Phase 3A / PR-B: whether an optional tenant currently OWNS the editor seat
   * as its input-capturing owner (ACTIVE, not finalized, still current) — the
   * same capture fact class as the Question / Save / Approval owners, so the
   * `↓ view` affordance and the seat-arbitration gates read it.
   */
  private optionalTenantOwnsSeat(): boolean {
    const record = this.optionalSeat
    return record !== undefined && !record.finalized && record.phase === 'active' && record.isCurrent()
  }

  /**
   * The task-browser affordance as the FOOTER sees it: the UI projection of
   * the question the ↓ route already answers through the input ladder (the
   * `TASKS_OPEN_AFFORDANCE` composition rule, plus the modal owners that
   * consume keys BEFORE keybinding resolution): active jobs/subagents or
   * failure attention, NO input-capturing owner, and the on-demand Task
   * Quick admission (`quickDownEligible()` — hidden-to-active entry uses
   * the visual-line classifier plus a Footer candidate rendered with `↓ view`
   * enabled, before measuring Quick space; the committed Footer height is
   * never an input to that admission). The visible seat decides (a
   * shell-mode body is composing a command; a plugin replacement editor
   * contributes its own text/mode and takes no boundary claim) — the hidden
   * host editor's draft is never the gate (a P2 regression once used it and
   * advertised a ↓ the gate refused).
   *
   * The capture facts are the ACTIVE OWNERS, not the physical focus: a
   * Question / Save Location frame owns the editor SEAT (it is not a
   * managed broker overlay, so `hasFocusedOverlay()` stays false while
   * `handleInputCore` still consumes every key), and an Approval owns a
   * managed overlay. Advertising `↓ view` in those states promised a
   * trigger the input ladder refuses; the counts/attention projections
   * (`tasksActive`, `?N`, `!N`) are never touched by this gate. This
   * predicate is a PRESENTATION fact only — routing keeps its single owner
   * in `handleInputCore`, and the hint may never authorize a route.
   *
   * The hint advertises a TRIGGER — literally the `↓` one — so it also tracks
   * the effective keymap instead of only the seat/modal state:
   *
   * - an explicit `app.tasks.open: false` removes every rule of the action,
   *   including this host's synthesized conditional `↓` composition rule
   *   (effective-keymap rebuild step 3), and a conflict-deactivated or
   *   shadowed composition rule leaves the same gap;
   * - a DIFFERENT action bound to `↓` takes that key away from this one (the
   *   read model shadows the conditional rule), so the action keeping some
   *   other remapped trigger must not keep promising `↓`.
   *
   * `keysFor` is the effective read model (deactivated and shadowed rules
   * excluded) and the single source for the action's LIVE keys; `↓` is the
   * canonical KeyId the composition rule declares. A keymap rebuild
   * recomposes the footer (`onInvalidate`), so this fact is never stale.
   */
  private taskBrowserAvailable(knownOnLastVisualLine?: boolean): boolean {
    return this.keybindings.keysFor('app.tasks.open').includes('down')
      && this.tasksActive
      && this.quickDownEligible(knownOnLastVisualLine)
  }

  /**
   * B4-B: enter the on-demand Task Quick (the ONLY caller is the keymap's
   * `app.tasks.open` action). Re-verifies the admission facts at dispatch
   * time (the context predicate already gated the RESOLUTION, but the
   * hint-enabled candidate geometry is checked here too), selects the
   * global first row, moves the physical focus to the accessory, and asks
   * for one render. Any failure is a DECLINE: the editor keeps the key and
   * the raw Down is NOT replayed (no double processing).
   */
  /** The on-demand Quick's focus probe (the interaction suites read the
   *  focus authority, never a private field). Test-only. */
  taskQuickFocusedForTest(): boolean {
    return this.taskQuick.focused
  }

  /** The on-demand Quick's projected row count (the admission's projection
   *  fact, for the 0-grant negative witnesses). Test-only. */
  taskQuickItemCountForTest(): number {
    return this.taskQuick.getItems().length
  }

  /** Whether the HOST editor currently shows the autocomplete dropdown (the
   *  Down-admission's mode gate, for the same-bool flip witnesses). Test-only. */
  isShowingAutocompleteForTest(): boolean {
    return this.editor.isShowingAutocomplete()
  }

  /**
   * The on-demand Task Quick's production entry (B4-B): the ONLY caller in
   * production is the keymap's `app.tasks.open` action; the L6 suites drive
   * THIS method (never component internals) so the painted frame is always
   * the production composition's. Public on the first-party TuiApp — not a
   * Stable Extension API member.
   */
  enterTaskQuick(): boolean {
    if (this.taskQuick.getItems().length >= 1 && this.quickEntryProjectionAvailable()) {
      if (!this.quickDownEligible()) return false
      // The predicate already admitted the hint-enabled Footer candidate's
      // geometry, frame-cached across keymap resolution and dispatch.
      if (!this.taskQuick.activate()) return false
      this.activeScreen.setFocus(this.taskQuick)
      // B4-B (review R3-F2): while the accessory is ACTIVE the ↓ hint must
      // not advertise the entry, and the editor's own Down no longer reaches
      // the keymap — recompose the footer so the painted hint matches the
      // action. The boundary baseline is taken at the DARK composition, so
      // the leave recompose compares against fresh fact, not a stale one.
      this.renderFooter()
      this.requestRender()
      this.quickProbeEpoch += 1
      this.quickProbePending = false
      if (this.canProbeQuickTerminals?.() === true) this.quickTaskProbe?.('active')
      return true
    }
    if (this.canProbeQuickTerminals?.() !== true) return false
    if (!this.quickDownEligible()) return false
    const epoch = ++this.quickProbeEpoch
    this.quickProbePending = true
    this.quickTaskProbe?.('probe', (found) => this.handleQuickProbeSettled(epoch, found))
    return true
  }

  /** PR6: settle an empty-Quick on-demand terminal probe against the live epoch. */
  private handleQuickProbeSettled(epoch: number, found: boolean): void {
    if (this.quickProbeEpoch === epoch) this.quickProbePending = false
    if (!found || this.disposed) return
    if (this.taskQuick.focused) return
    if (this.quickProbeEpoch !== epoch || this.taskQuick.getItems().length < 1 || !this.quickDownEligible()) {
      this.quickTaskLeave?.()
      return
    }
    if (!this.taskQuick.activate()) {
      this.quickTaskLeave?.()
      return
    }
    this.activeScreen.setFocus(this.taskQuick)
    this.renderFooter()
    this.requestRender()
  }

  /**
   * B4-B: leave the on-demand Task Quick — the ONLY exit path (Esc, Up at
   * the global first row, commit, owner displacement, empty projection).
   * Order matters (plan §5): the accessory's transient intent is committed
   * HIDDEN first (blur → render cut), then the CURRENT seat owner's focus
   * is restored — never a hard-coded editor, so a blocking owner that
   * displaced the seat regains its own focus. Every synchronous callback
   * (`deactivate` → focus restore) completes before any reentrant owner
   * code runs, so a newer owner always wins.
   */
  private leaveTaskQuick(reason: 'exit' | 'select' = 'exit'): void {
    if (!this.taskQuick.focused) {
      if (reason === 'exit') {
        this.quickProbeEpoch += 1
        this.quickProbePending = false
        this.quickTaskLeave?.()
      }
      return
    }
    // Transient intent goes first: after the blur below the accessory must
    // hold no selection and no pressed gesture (the render cut is driven by
    // the focus flag itself).
    this.taskQuick.deactivate()
    // The focus transition blurs the accessory (TUI writes focused=false)
    // and focuses the CURRENT seat owner — never a hard-coded editor, so a
    // blocking owner that displaced the seat regains its own focus. The
    // order is the plan's commit discipline: identity/focus committed
    // before any callback returns.
    this.restoreSeatFocusAfterQuick()
    // B4-B (review R3-F2): leaving restores the editor seat, so the ↓ hint
    // becomes live again (the D8-settled classifier paints it on the next
    // compose) — recompose NOW, not on some later footer churn. The
    // boundary baseline is re-read so the next navigation hook compares
    // against the state the freshly painted hint was composed from.
    this.renderFooter()
    this.requestRender()
    this.quickProbeEpoch += 1
    this.quickProbePending = false
    if (reason === 'exit') this.quickTaskLeave?.()
  }

  /**
   * Restore the focus owner after Quick leaves: the live editor seat
   * holder's CURRENT occupant (host editor or plugin winner), or the seat
   * fallback component when the seat itself cannot take focus. Never the
   * retired modal Quick.
   */
  private restoreSeatFocusAfterQuick(): void {
    const seat = this.seatEditor()
    this.activeScreen.setFocus(seat.component !== undefined ? seat.component : (this.seatFallbackComponent() ?? this.editor))
  }

  /** The hidden-to-active entry grant. Preflight the complete Footer candidate
   *  with `↓ view` enabled, measure its physical rows without mutating the
   *  painted Footer, then apply the real Quick row planner. This deliberately
   *  rejects an entry when only the hint-free Footer would leave room. ACTIVE
   *  visibility is separate: TaskQuickAccessory.render uses actual chrome. */
  private taskQuickGrantAvailable(minItems?: number): boolean {
    const itemCount = minItems ?? this.taskQuick.getItems().length
    if (itemCount < 1) return false
    const width = Math.max(1, this.terminal.columns)
    const candidateFooter = this.composeFooterText(width, true)
    const footerRows = new Text(candidateFooter, 0, 0).render(width).length
    const layout = planTaskQuickLayout(
      width,
      this.terminal.rows,
      this.taskQuickChromeRows(width, footerRows),
      itemCount,
      0,
      this.quickTaskOpenFull !== undefined,
    )
    return layout.itemRows >= 1
  }

  /**
   * Frame-scoped cache for the hidden-entry grant. Each uncached probe
   * composes a read-only Footer candidate with `↓ view` enabled, counts its
   * physical rows, then measures the remaining pinned chrome. The committed
   * Footer's current height is never an input. Footer recomposition explicitly
   * invalidates this cache; request/geometry changes advance `renderTick` so
   * repeated keymap resolution in one stable frame shares the same result.
   */
  private renderTick = 0
  private taskQuickGrantCacheTick = -1
  private taskQuickGrantCacheMinItems: number | undefined
  private taskQuickGrantCacheValue = false
  /** PR6: epoch/flag for one in-flight empty-Quick terminal probe. */
  private quickProbeEpoch = 0
  private quickProbePending = false

  private taskQuickGrantCached(minItems?: number): boolean {
    if (this.renderTick !== this.taskQuickGrantCacheTick || this.taskQuickGrantCacheMinItems !== minItems) {
      this.taskQuickGrantCacheTick = this.renderTick
      this.taskQuickGrantCacheMinItems = minItems
      this.taskQuickGrantCacheValue = this.taskQuickGrantAvailable(minItems)
    }
    return this.taskQuickGrantCacheValue
  }

  /** Coalesce X063 and render-layout changes into one hint refresh per host
   *  turn. Ordinary onChange only invalidates the rendered-layout snapshot;
   *  it does not compose Footer or rebuild a visual map per key. Direct
   *  renderFooter() callers (Quick enter/leave) stay synchronous. */
  private quickHintComposeScheduled = false
  private quickHintComposeBoundary: { physicalWidth: number; onLastVisualLine: boolean } | undefined
  private quickHintCurrentEditorLayout: TuiEditorRenderLayout | undefined
  private quickHintLastEditorLayout: (TuiEditorRenderLayout & { downHintOwnerEligible: boolean }) | undefined
  private footerCompositionInProgress = false

  private scheduleQuickHintCompose(boundary?: { physicalWidth: number; onLastVisualLine: boolean }): void {
    if (this.disposed) return
    // Keep the latest event facts only while the task surface is active;
    // onChange or an editor event while inactive still invalidates an older
    // pending boundary if one was queued earlier in this host turn.
    this.quickHintComposeBoundary = this.tasksActive ? boundary : undefined
    if (!this.tasksActive || this.quickHintComposeScheduled) return
    this.quickHintComposeScheduled = true
    queueMicrotask(() => {
      this.quickHintComposeScheduled = false
      const latestBoundary = this.quickHintComposeBoundary
      this.quickHintComposeBoundary = undefined
      if (this.disposed || !this.tasksActive || latestBoundary === undefined) return
      this.renderFooter(latestBoundary)
    })
  }

  /**
   * The ONE admission predicate for the on-demand Task Quick (Phase 3B/B4-B):
   * may the effective `app.tasks.open` Down composition take this key from
   * the editor? Every fact is read-only; the predicate sets no focus and
   * touches no Host/TaskRegistry source. Its one MEASURED fact — the frame
   * grant — renders the pinned chrome set ONCE per physical frame
   * (`taskQuickGrantCached`); all other facts are O(1) field/gate reads.
   * The list:
   *
   * - live surface (`!disposed`) with Task Center support (`tasksActive` —
   *   the footer badge's own authority) and a real Quick projection
   *   (>=1 item); the composition additionally requires the ACTIVE root to
   *   grant >=1 task row at frame time — the LAST fact here, paid only
   *   after every O(1) rejection has fired.
   * - the REAL focused component is the seat editor's component AND the seat
   *   is the host editor (`seatEditor().id === 'host'`) — a plugin editor
   *   gets no visual-boundary claim (X063 is the host fork's capability);
   * - prompt input mode, autocomplete closed, and the fork's own
   *   visual-line classifier admitting the Down boundary
   *   (`canEnterTaskQuickFromDown`) — the ONLY visual-line authority;
   * - no higher-priority input owner: Question/Approval/Save flows, an
   *   ACTIVE optional History tenant, a focused managed overlay, the Job
   *   Workspace, the Settings Workspace, a plugin editor seat winner, or a
   *   pending leader sequence.
   *
   * The keymap resolution itself stays the single router: this predicate
   * only feeds `keybindingContext()` and the footer hint.
   */
  /** Live non-geometric owners and Task Quick state shared by footer hint
   *  preflight and the visual-boundary admission. */
  private quickDownHostEligible(): boolean {
    if (this.disposed) return false
    if (this.viewerMode !== undefined || this.sideMode !== undefined) return false
    // A plugin seat loser is rejected before the visual-map or geometry probe.
    const seat = this.seatEditor()
    if (seat.id !== 'host') return false
    if (!this.ownsPhysicalKeyboard(this.editor)) return false
    if (this.seatInputMode() !== 'prompt') return false
    if (this.editor.isShowingAutocomplete()) return false
    if (this.activeQuestions !== undefined) return false
    if (this.approvals.hasPending()) return false
    if (this.activeSaveLocation !== undefined) return false
    if (this.optionalTenantOwnsSeat()) return false
    if (this.overlayBroker.hasFocusedOverlay()) return false
    if (this.workspaceLeaseHost.hasActiveWorkspace()) return false
    if (this.keybindings.leaderMachine()?.pending === true) return false
    return true
  }

  /** Work-only Footer hint gate (D7): Footer `tasks` and `↓ view` stay Work-only. */
  private quickDownOwnerEligible(): boolean {
    return this.tasksActive && this.taskQuick.getItems().length >= 1 && this.quickDownHostEligible()
  }

  /** Whether Quick may present or probe on this surface (the keymap's tasks gate). */
  private quickSurfaceReachable(): boolean {
    if (this.viewerMode !== undefined || this.sideMode !== undefined) return false
    return this.quickEntryProjectionAvailable()
      || this.canProbeQuickTerminals?.() === true
  }

  /** Work rows stay gated by `tasksActive` (acknowledged failures never reopen
   *  Quick); active Side / running Terminal rows carry their own admission. */
  private quickEntryProjectionAvailable(): boolean {
    return this.tasksActive
      || this.taskQuick.getItems().some(item => item.source === 'side' || item.source === 'terminal')
  }

  /**
   * M5-U-E: whether this raw input is ONE unmodified Left PRESS — the only
   * input the Host Editor `←←` gesture ever counts. The fork's own key
   * identity decides (legacy `\x1b[D`, Kitty left with no modifiers,
   * modifyOtherKeys alike); a compound/multi-key chunk, a modified arrow or a
   * non-key sequence is never a press for this feature. Kitty repeat/release
   * artifacts are filtered by the caller before this point; the strict
   * `parseKey` equality additionally refuses them here.
   */
  private isPlainLeftPress(data: string): boolean {
    // A Kitty repeat/release parses to the SAME key identity as its press, so
    // the protocol artifact filter is part of the PRESS question itself.
    if (isKeyRelease(data) || isKeyRepeat(data)) return false
    return matchesKey(data, 'left') && parseKey(data) === 'left'
  }

  /** Drop the Host Editor `←←` first-Press latch (idempotent, allocation-free). */
  private clearLeftWorkspaceArm(): void {
    this.leftWorkspaceArm = undefined
  }

  /**
   * Invalidate the Host Editor `←←` latch on every REAL input event that is
   * not the gesture's own plain Left press. Called on EVERY
   * `handleInputCore` entry, BEFORE any higher-priority owner can consume the
   * key — a Question/Approval/History/overlay consumed key still means the
   * user did something else between the two presses. Kitty repeat/release are
   * protocol artifacts of the SAME physical press: they neither count as the
   * second press nor clear the latch (the host protocol sink consumes them).
   */
  private observeWorkspaceGestureInterveningInput(data: string): void {
    if (isKeyRelease(data) || isKeyRepeat(data)) return
    if (!this.isPlainLeftPress(data)) this.clearLeftWorkspaceArm()
  }

  /** PR6: real user input during an empty-Quick terminal probe cancels it. */
  private observeQuickProbeInterveningInput(data: string): void {
    if (!this.quickProbePending || this.taskQuick.focused) return
    if (data === '\x1b[I' || data === '\x1b[O') return
    if (isKeyRelease(data) || isKeyRepeat(data)) return
    const cancel = (): void => {
      this.quickProbeEpoch += 1
      this.quickProbePending = false
      this.quickTaskLeave?.()
    }
    if (MOUSE_SEQUENCE.test(data) || (data.length === 6 && data.startsWith('\x1b[M'))) {
      if (data.length === 6 && data.startsWith('\x1b[M')) {
        const code = data.charCodeAt(3) - 32
        if ((code & 32) === 0 && ((code & 3) !== 3 || (code & 64) !== 0)) cancel()
      } else {
        const mouse = mouseChunkKind(data)
        if (mouse !== undefined && !mouse.release
          && (mouse.button & 32) === 0
          && ((mouse.button & 3) !== 3 || (mouse.button & 64) !== 0)) cancel()
      }
      return
    }
    if (!this.keybindings.matches(data, 'app.tasks.open')) cancel()
  }

  /**
   * The non-geometric live-owner facts the Host Editor `←←` gesture requires
   * (M5-U-E). Every check is O(1) field state re-read on EVERY press; the
   * caller's ladder position already guarantees `InputRouter.route` returned
   * the unclaimed `editor` route, so no higher-priority owner is displaced.
   *
   * - the composition control is installed AND the registered `/sessions`
   *   entry is really usable right now;
   * - the HOST editor is the seat editor AND the real physical keyboard owner
   *   on the main surface (never a leased/paused workspace screen);
   * - strict prompt mode with a strictly-empty draft (whitespace is text), no
   *   staged image, no in-flight paste, no autocomplete;
   * - no blocking/optional/modal/workspace/leader owner above the editor.
   */
  private editorWorkspaceShortcutEligible(): boolean {
    if (this.disposed) return false
    const control = this.editorWorkspaceEntry
    if (control === undefined || !control.available()) return false
    if (this.seatEditor().id !== 'host') return false
    if (!this.ownsPhysicalKeyboard(this.editor)) return false
    if (this.activeScreen !== (this.fullscreen ?? this.tui)) return false
    if (this.seatInputMode() !== 'prompt') return false
    if (this.editor.getText() !== '') return false
    if (this.events.isImageDraft?.() === true) return false
    if (this.editor.isPasteCapturePending()) return false
    if (this.editor.isShowingAutocomplete()) return false
    if (this.activeQuestions !== undefined) return false
    if (this.approvals.hasPending()) return false
    if (this.activeSaveLocation !== undefined) return false
    if (this.optionalTenantOwnsSeat()) return false
    if (this.overlayBroker.hasFocusedOverlay()) return false
    if (this.workspaceLeaseHost.hasActiveWorkspace()) return false
    if (this.taskQuick.focused) return false
    if (this.viewerMode !== undefined || this.sideMode !== undefined) return false
    if (this.transcriptSearch.isSearching()) return false
    if (this.keybindings.leaderMachine()?.pending === true) return false
    return true
  }

  /**
   * M5-U-E: the ONE Host Editor `←←` admission and transient first-Press
   * latch. Called ONLY after the whole existing owner/keymap/Advanced/
   * InputRouter ladder returned the unclaimed Host Editor route.
   *
   * The FIRST eligible press arms the latch and returns false — the Left goes
   * to the fork Editor exactly as before (an empty draft's cursor move). The
   * SECOND eligible press within {@link LEFT_WORKSPACE_WINDOW_MS} of the
   * monotonic first-press clock, with the same editor edit epoch, the same
   * installed control and the captured Session scope still current, clears the
   * latch FIRST, invokes the registered `/sessions` body with the All initial
   * scope and consumes the key. Any other combination is a fresh first press
   * (an expired latch is simply overwritten).
   */
  private maybeOpenWorkspaceFromLeft(
    data: string,
    allowed: boolean,
    gestureExamined: { examined: boolean },
  ): boolean {
    // Reaching this stage means the plain Left WAS the unclaimed Host Editor
    // route — whether it arms, opens, or declines for a live-owner reason.
    gestureExamined.examined = true
    const control = this.editorWorkspaceEntry
    if (!allowed || control === undefined || !control.available()
      || !this.editorWorkspaceShortcutEligible() || !this.isPlainLeftPress(data)) {
      this.clearLeftWorkspaceArm()
      return false
    }
    const now = performance.now()
    const armed = this.leftWorkspaceArm
    if (armed !== undefined
      && armed.control === control
      && now - armed.at <= TuiApp.LEFT_WORKSPACE_WINDOW_MS
      && this.editorEditEpoch === armed.editEpoch
      && armed.current()) {
      // Commit the cleared latch BEFORE the open callback: the command leases
      // the fullscreen screen synchronously, and any re-entrant input must
      // never read this same arm as a third press.
      this.leftWorkspaceArm = undefined
      try {
        control.openAll()
      } catch (error) {
        // The command's own sink owns its async outcomes; a SYNCHRONOUS
        // refusal (lease, moment-in-time registration) is reported once and
        // never retried into an implicit second Browser.
        this.notify(`Could not open sessions: ${safeErrorMessage(error)}`, 'error')
      }
      return true
    }
    this.leftWorkspaceArm = {
      at: now,
      editEpoch: this.editorEditEpoch,
      control,
      current: control.captureIsCurrent(),
    }
    return false
  }

  /** Admission facts that do not depend on Footer/Quick geometry. Kept
   *  separate so the geometry probe can render the Footer candidate with its
   *  hint enabled without calling back into this predicate. */
  private quickDownBaseEligible(knownOnLastVisualLine?: boolean): boolean {
    return this.quickDownHostEligible()
      && this.editor.canEnterTaskQuickFromDown(this.terminal.columns, knownOnLastVisualLine)
  }

  /** Hidden-to-active admission: first check all live non-geometric facts,
   *  then the cached grant measured against the Footer-with-hint candidate.
   *  A current X063 payload can supply the boundary without rebuilding its
   *  map; all other callers let the editor classify the live state. */
  private quickDownEligible(knownOnLastVisualLine?: boolean): boolean {
    if (this.taskQuick.getItems().length >= 1 && this.quickEntryProjectionAvailable()) {
      return this.quickDownBaseEligible(knownOnLastVisualLine) && this.taskQuickGrantCached()
    }
    if (this.canProbeQuickTerminals?.() === true) {
      const minItems = Math.max(1, this.taskQuick.getItems().length + 1)
      return this.quickDownBaseEligible(knownOnLastVisualLine) && this.taskQuickGrantCached(minItems)
    }
    return false
  }

  /**
   * Decode a SERIALIZED user input (`!x` / `!!x`) into the seat editor:
   * the host editor restores mode + body; a plugin editor (no mode) gets
   * the raw text. The single decode point for every host restore path.
   */
  private setSeatSerializedInput(text: string): void {
    // A programmatic whole-document replacement (session restore, viewer
    // transfer, forced clear) is NOT the original paste: retire every lease
    // before the text changes, even when the same path bytes reappear.
    this.pasteRanges.retireAll()
    this.pasteEditAnchor = undefined
    this.invalidateDraftPreviewCaches()
    const seat = this.seatEditor()
    if (seat.id === 'host') {
      this.editor.setSerializedInput(text)
    } else {
      seat.setText(text)
    }
    this.pasteRanges.reset(this.seatEditor().getText())
  }

  /** After an accepted submission the editor returns to the prompt mode
   * (a rejected submission restores the serialized text — and with it
   * the mode — through setEditorText). */
  private resetEditorMode(): void {
    this.editor.setInputMode('prompt')
  }

  /** M9 public hook: reconcile the seat with the registry's winner NOW
   * (tests + the runner call it after a winner change; the render-path
   * reconcile is the live fallback). */
  reconcileEditorNow(): void {
    this.reconcileEditorWinner()
  }

  /** M9 test hook: the CURRENT seat occupant's text (probes what the
   * seat actually renders — getDraft preserves the viewer draft). */
  seatTextForTest(): string {
    return this.seatEditor().getText()
  }

  /** Shell-editor-mode test hook: the host editor's current input mode. */
  inputModeForTest(): EditorInputMode {
    return this.editor.getInputMode()
  }

  /** M9 test hook: the CURRENT seat occupant (component rendering probe). */
  seatEditorForTest(): import('./tui/interaction/editor-seat-holder.ts').SeatEditor {
    return this.seatEditor()
  }

  /** Focus test hook: the ACTUAL component holding physical keyboard focus
   * (the component the next key dispatches to), independent of the derived
   * seat. Probes the "overlay visible but editor focused" invariant. */
  focusedComponentForTest(): Component | null {
    return this.activeScreen.getFocusedComponent()
  }

  /** Input test hook: the component that REALLY receives the keyboard — the
   * physical focus resolved through the editor-seat mount (see
   * {@link TuiApp.ownsPhysicalKeyboard}). */
  inputOwnerForTest(): Component | null {
    return this.physicalInputOwner()
  }

  /** Focus test hook: the DERIVED focused seat (the surface projection's
   * truth). Probes the shared overlay-close reconciliation without needing
   * an attached extension host (whose render mirror would mask a stale
   * seat). */
  focusSeatForTest(): 'editor' | 'overlay' | 'editor-panel' | 'none' {
    return this.focusSeat
  }

  /** P2-R5 test hook: the HIDDEN host editor's live text (probes that a
   * display-only replacement editor never silently routes typing into the
   * hidden host editor while the plugin seat is visible). */
  hostEditorTextForTest(): string {
    return this.editor.getText()
  }

  /** M7 test hook: build (or fetch) the cached component entry for one
   * message at a fold boundary, exposing the renderer identity. */
  messageCacheEntryForTest(message: TranscriptMessage, boundary = 0): MessageComponentEntry | undefined {
    this.componentForMessage(message, boundary)
    return this.messageComponents.get(message)
  }

  /** Whether a message currently sits inside an EXPANDED Focus Thought
   * (its turn's root disclosure is open — plan §33): a MANUAL disclosure
   * (focusExpandedTurns) or the regular Ctrl+O keyboard master's DERIVED
   * reveal (never written into focusExpandedTurns — the two surfaces do
   * not pollute each other). Both count: regular mode full-reveals ANY
   * expanded root. */
  private isInsideExpandedFocus(message: TranscriptMessage, boundary: number): boolean {
    if (!isFocusDisplayPreset(this.displayState.preset)) return false
    const turn = transcriptTurnOf(message)
    if (turn === undefined) return false
    return this.transcriptDisclosure.focusExpandedTurns().has(turn) || this.isRegularCtrlOExpandedTurn(turn, boundary)
  }

  /** Regular + Focus + Ctrl+O: whether `turn` is a DERIVED recent Focus
   * turn — the keyboard master's root-expansion scope (it feeds the
   * projection and isInsideExpandedFocus; never written into
   * focusExpandedTurns). Fullscreen never derives. */
  private isRegularCtrlOExpandedTurn(turn: number, boundary: number): boolean {
    if (!isFocusDisplayPreset(this.displayState.preset) || this.fullscreen !== undefined || !this.transcriptDisclosure.isTranscriptDetailExpanded()) return false
    return Number.isFinite(boundary) && turn >= boundary
  }

  /** Whether Thinking has an OPERABLE disclosure owner on THIS surface. Alt+T
   * owns Thinking on the regular surface; fullscreen also has the mouse
   * per-card click. Without an owner the block FAILS OPEN (full body) instead of
   * rendering a compact representation nobody can expand. */
  private thinkingDisclosureAvailable(): boolean {
    if (this.fullscreen !== undefined) return true
    return this.keybindings.keyHint('app.transcript.toggleThinking') !== ''
  }

  /** Thin delegate to the migrated message renderer (Phase 2A). */
  private componentForMessage(
    message: TranscriptMessage,
    boundary: number,
    width?: number,
    userBoundary?: number,
  ): Component {
    return this.transcriptMessageRenderer.componentForMessage(message, boundary, width, userBoundary)
  }

  /** Thin delegate to the migrated message renderer (Phase 2A). */
  private visualHitsOf(message: TranscriptMessage, width: number): ReadonlyArray<TranscriptVisualHit> {
    return this.transcriptMessageRenderer.visualHitsOf(message, width)
  }

  // ── Action Cards (official Session projection + local presentation) ──────

  /** Set the official Action Card projection for the current root Session. */
  setActionCardView(view: ActionCardView | undefined, sessionId: string | undefined = this.mainSessionIdText): void {
    this.actionCardsHost.setActionCardView(view, sessionId)
  }

  /** Disconnect / Host generation boundary: drop the projection, all local
   * lookups and pending UI state, and bump the epoch so in-flight callbacks
   * cannot land on a newer Host. */
  resetActionCards(): void {
    this.actionCardsHost.resetActionCards()
  }

  setActionCardPluginOpener(opener: () => { readonly kind: string; readonly text?: string } | void): void {
    this.actionCardsHost.setActionCardPluginOpener(opener)
  }

  openActionCardOverlay(initial: ActionCardOverlayInitial = { view: 'cards' }): { readonly kind: 'success' } | { readonly kind: 'error'; readonly text: string } {
    return this.actionCardsHost.openActionCardOverlay(initial)
  }

  async runActionCardCommand(command: {
    readonly kind: 'details' | 'enable' | 'approve' | 'dismiss'
    readonly cardId?: string
  }): Promise<{ readonly kind: 'success'; readonly text?: string } | { readonly kind: 'error'; readonly text: string }> {
    return this.actionCardsHost.runActionCardCommand(command)
  }

  isAutoResumeOverlayOpen(): boolean {
    return this.actionCardsHost.isAutoResumeOverlayOpen()
  }

  openAutoResumeOverlay(options: {
    readonly port: SessionAutoResumePort
    readonly openSession: (sessionId: string) => void
  }): { readonly kind: 'success' } | { readonly kind: 'error'; readonly text: string } {
    return this.actionCardsHost.openAutoResumeOverlay(options)
  }

  closeAutoResumeOverlay(): void {
    this.actionCardsHost.closeAutoResumeOverlay()
  }

  /** The exact Agent Context display name for one row — undefined for every
   * other row — resolved from the current subject's proven sender labels (the
   * pure `agentContext-title` policy owns qualification and the safe short-id
   * fallback). */
  private contextSenderDisplayNameOf(message: TranscriptMessage): string | undefined {
    return agentContextSenderName(message, this.contextSenderLabels)
  }

  private toggleSubCallExpanded(subCallId: string): void {
    this.transcriptDisclosure.toggleSubCallExpanded(subCallId)
  }



  /** Request a render on the active screen. Public so in-place submenu
   * components (async content swaps) can trigger the next frame. `force`
   * bypasses the render throttle (used to repaint the autocomplete list on
   * the keystroke's own frame). After a final dispose the request is a
   * benign no-op (M0 stale-generation contract). */
  /**
   * Push the LIVE runtime facts of an open Settings workspace through its pull
   * projection without waiting for a commit settlement. The owners that do not
   * live on this class (the shared prompt-policy objects) call this right after
   * they mutate, so a pending row's `Runtime` fact follows the change that has
   * really happened while `Persisted` still reports the stored value.
   *
   * It never becomes a second state: the projection re-reads the same
   * authorities the snapshot builder reads on every frame.
   */
  refreshSettingsWorkspaceRuntimeFacts(): void {
    if (this.disposed) return
    this.refreshSettingsWorkspaceFacts()
    this.requestRender()
  }

  requestRender(force = false): void {
    if (this.disposed) return
    // One monotonic tick for the frame-scoped caches (the Task Quick
    // admission geometry): the tick means "a compose happened", so a
    // compose that only READS the cached grant does not invalidate it for
    // the next compose within the same window. Real chrome re-bakes land
    // here through requestRender and bump it; the frame-paint boundary
    // (onFramePainted) bumps it too, so a painted frame always starts a
    // fresh measurement window (review R8-F2: a request-only bump made
    // every compose pay a fresh chrome measurement).
    // M9: a cheap editor-winner reconciliation on every render request —
    // the registry's invalidation (register/unload) funnels here through
    // the service batcher → SurfaceHost sink. The compare is O(1) when
    // unchanged (id comparison), so the frame loop cost is negligible
    // (plan §23).
    this.reconcileEditorWinner()
    // P1-1: a renderer register/unload bumps the registry revision — the
    // message cache embeds it, so the affected transcript components must
    // be REBUILT on this render (never waiting for a key, resize, session
    // event or setStatus). O(1) gate; the rebuild itself only re-runs
    // renderers for entries whose identity changed (plan §23).
    //
    // Re-entrancy safety: a renderer may bump the revision AGAIN inside
    // render(), and rebuildMessages() ends with requestRender(). Without the
    // guard the two would recurse synchronously until the stack overflowed, so
    // the reconcile runs as a bounded iterative loop and a nested request only
    // schedules the physical frame. A permanent churn exits after the bound
    // (the production batcher retries on the next microtask).
    if (this.renderers !== undefined && !this.reconcilingRendererRevision) {
      this.reconcilingRendererRevision = true
      try {
        for (let attempt = 0; attempt < RENDERER_RECONCILE_ATTEMPTS; attempt += 1) {
          const revision = this.renderers.revisionOf()
          if (revision === this.lastRendererRevision) break
          this.lastRendererRevision = revision
          this.transcriptViewport.clearFocusLiveHeightState()
          this.transcriptProjection.rebuildMessages()
        }
      } finally {
        this.reconcilingRendererRevision = false
      }
    }
    // Live surface geometry (P1-1): the fork consumes the terminal resize
    // callback internally, so the extension surface slice is refreshed
    // from the CURRENT terminal geometry on every render — a resize lands
    // here on the first repaint after the event.
    this.syncSurfaceGeometry()
    ;this.activeScreen.requestRender(force)
  }

  /** Mirror the live terminal geometry into the extension surface slice
   * (width/height) when it changed; also refreshes focusedSeat from the
   * current mode. Cheap: no-op unless a value differs. A WIDTH change
   * re-bakes the width-budgeted outlets (dock/footer) and re-merges the
   * chrome on the spot, so a resize lands on the first repaint after the
   * event (follow-up P1: the footer must not keep the old segment set at
   * the new width). */
  private syncSurfaceGeometry(): void {
    // Re-entrancy guard (review finding 4): the resize callback can fire
    // while a width change is already being applied (a terminal that
    // re-reports size during start/restart, or refreshChrome's own render
    // request). A nested call would re-bake the outlets and re-merge the
    // chrome mid-pass; the outer pass already reads the CURRENT geometry,
    // so the nested call has nothing new to add — drop it.
    if (this.syncingSurfaceGeometry) return
    this.syncingSurfaceGeometry = true
    try {
      const width = this.terminal.columns
      const height = this.terminal.rows
      const widthChanged = width !== this.lastTranscriptWidth
      const heightChanged = height !== this.lastAdvancedGeometry.height
      // The transcript folds bake width-dependent truncations at build
      // time (folded tool/system/compaction/local-shell rows): a WIDTH
      // change must rebuild them at the new content width — a stale bake
      // would wrap at the new paint width and break the one-line fold
      // contract (the right-gutter resize matrix). The latch skips the
      // first geometry pass (nothing built yet); the rebuild re-enters
      // requestRender, where the latch is already updated, so no loop.
      if (widthChanged || heightChanged) {
        // A device-pixel cell size can change with the font/zoom, so the SIXEL
        // readiness projection re-asks the active screen at the new geometry.
        this.syncSixelObservation()
      }
      if (widthChanged || heightChanged) {
        this.worktreePointerGeometryRevision += 1
        this.clearPointerGestureIf('worktree-dock', 'modal-peek')
        this.worktreeDock.clearPointerGesture()
      }
      if (widthChanged) {
        this.lastTranscriptWidth = width
        if (this.messageRows.length > 0) this.transcriptProjection.rebuildMessages()
        // Both the header and the subject bar bake their width-aware
        // truncation at setText time: a width change must re-project them at
        // the new width on this same geometry pass, independent of whether an
        // extension host exists (viewer UX plan §4.2; the host-less TuiApp
        // never reaches refreshChrome's conditional rebake).
        this.renderHeader()
        this.renderViewerSubjectBar()
      }
      if (widthChanged) {
        // Queue/todo rows are width-baked strings, not merely live-wrapped
        // components. Rebuild from their raw state before chrome measurement
        // so fullscreen hit-testing and footer budgets see the new geometry.
        // The goal line and the host-less dock fallback bake their width-aware
        // truncation at setText time too (each is one physical row);
        // re-project them at the new width on the same geometry pass.
        this.renderDock()
        this.renderGoalLine()
      }
      if (widthChanged || heightChanged) {
        // The Worktree Dock's optional waiting subtitle is height-sensitive:
        // rebuild its model on either axis so a height-only resize drops or
        // restores row 2 before chrome measurement and hit commit.
        this.renderWorktreePane()
      }
      if (widthChanged || heightChanged) {
        // The todo panel is width-baked AND height-sensitive: its compact cap
        // is a function of terminal ROWS (a short fullscreen shows 3). A
        // height change re-derives the effective cap and must drop a now
        // redundant explicit full state (the plan's ghost-state rule).
        if (this.todoExpanded && !this.hasTodoOverflow()) this.todoExpanded = false
        this.rebuildTodoPanel(width)
      }
      // PR1 A1/A3: re-derive the bounded Queue model AFTER the fixed chrome
      // rebuilds and BEFORE the widget/footer budgets read queuePane. Runs on
      // every geometry pass (not only width changes) so height-only resizes,
      // modal transitions and live chrome changes share one grant with paint.
      this.syncQueueLayout(width, height)
      // M5: a material WIDTH change refreshes the command surface (the
      // runner coalesces to its interval).
      if (width !== this.lastCommandWidth) {
        this.lastCommandWidth = width
        this.onTerminalResize?.()
      }
      // Phase 2: a terminal resize recompiles every live ADVANCED overlay
      // wrapper — the plugin's render(ctx) must see the new geometry (the
      // compiled view itself re-wraps at the current width per frame, but
      // the plugin's render() output is only re-read on invalidate). Runs
      // even without an extension host (tests mount advanced overlays
      // directly on the app); the last-geometry latch keeps it resize-only.
      if (width !== this.lastAdvancedGeometry.width || height !== this.lastAdvancedGeometry.height) {
        this.lastAdvancedGeometry = { width, height }
        this.recompileAdvancedOverlays()
      }
      if (widthChanged || heightChanged) {
        // Phase 3B / B3-A: the History seat reads the LIVE terminal geometry and
        // chrome height on every render, so a resize only has to repaint it (the
        // ordinary render funnel below does that) and drop the pointer state
        // that described the old frame. The approval sheet derives its budget
        // from the same live geometry on every render and the frame's painted
        // terminal identity fences stale clicks; no overlay rebind is involved.
        this.historyPanel?.resetPointerGesture()
      }
      // PR #57 review (P1): the footer's physical-line budget derives from
      // the terminal GEOMETRY, the ACTIVE SURFACE and the MEASURED chrome
      // heights — a resize (height AND width), a fullscreen toggle or a
      // widget-zone change must recompose the footer at the fresh surface
      // budget before the frame paints. A freshly shrunk viewport would
      // otherwise keep the old (taller) footer text and clip its own
      // bottom rows (its last row included, where the Host instruction is
      // painted); a regular ->
      // fullscreen switch at unchanged geometry would keep a budget
      // measured against chrome the fullscreen root doesn't mount. The
      // recompose runs AFTER the extension-host refresh below (widget
      // rows bake there), keyed on the MEASURED effective total.
      const host = this.extensionHost
      if (host !== undefined) {
        const current = host.state().surface
        // focusedSeat derives from the actual focus state (follow-up P1): the
        // seat tracker is updated by showOverlayOnHost/the OverlayBroker close
        // reconciliation/question/approval/fullscreen entry; the requestRender
        // mirror only publishes it here (plus the stale-frame safety net below). The LIVE
        // focusSeat (not the microtask-published copy) is authoritative — a
        // publish that changed nothing must still mirror the real seat.
        this.publishFocusSeat()
        const focusedSeat = this.focusSeat
        if (current.width !== width || current.height !== height || current.focusedSeat !== focusedSeat) {
          host.updateSurface({ width, height, focusedSeat })
          if (current.width !== width) {
            // The outlet budgets are baked from the snapshot width: re-bake
            // the width-budgeted outlets (dock + footer) and re-merge the
            // chrome rows NOW, so the new width takes effect immediately —
            // waiting for the next extension invalidation would keep the old
            // low/high segment set baked at the stale width (follow-up P1).
            host.refreshOutlets()
            this.refreshChrome()
          }
        }
      }
      // Height-only resizes must re-bake the widget row budgets after the
      // surface snapshot adopted the new height. A width change already
      // reaches renderWidgets() through refreshChrome() below, so gate the
      // explicit call on `!widthChanged` to avoid a second identical bake.
      if (heightChanged && !widthChanged && host !== undefined && host.state().surface.width === width
        && host.state().surface.height === height) this.renderWidgets()
      // The extension host refresh above can re-bake fixed chrome (dock/header)
      // at the new width; re-check the Queue grant before the widget/footer
      // budgets that consume it (cached no-op when unchanged).
      this.syncQueueLayout(width, height)
      // PR-D: the fullscreen widget grant is derived from the LIVE protected
      // pinned chrome height, and that height changes WITHOUT a terminal
      // resize — a multi-line draft, an expanded Todo panel, a dock summary,
      // queue rows or the busy indicator. Every app-driven chrome render
      // ends in a render request, so the fresh height is visible here.
      this.syncLiveWidgetBudget()
      // The footer recompose runs LAST: the budget is keyed on the
      // MEASURED effective total (surface + geometry + actual chrome
      // heights), so a widget-zone bake, a resize or a mode switch all
      // land here before the frame paints. The Task Quick admission
      // cache is invalidated FIRST: this lane is the one resize path that
      // reaches renderFooter WITHOUT a renderTick bump, so the composed
      // hint must read the grant of the NEW geometry, never the cached
      // one (B4-B review R3-F2).
      this.renderTick += 1
      const surface: 'main' | 'alt' = this.fullscreen !== undefined ? 'alt' : 'main'
      const available = this.footerPhysicalLineBudget().total
      if (surface !== this.lastFooterGeometry.surface
        || width !== this.lastFooterGeometry.width
        || height !== this.lastFooterGeometry.height
        || available !== this.lastFooterGeometry.total) {
        this.lastFooterGeometry = { surface, width, height, total: available }
        this.renderFooter()
      }
      this.hostedOverlayRegistry.syncAllGeometries()
    } finally {
      this.syncingSurfaceGeometry = false
    }
  }

  /**
   * Recompute the focused seat from the live focus state and publish it
   * through one coalesced microtask. The seat is derived from the ACTUAL
   * focused capturing surface (follow-up P1): the search input, a picker,
   * settings, the task browser, an approval dialog or a question flow all
   * report 'overlay' while they own input — never a stale 'editor'.
   */
  private publishFocusSeat(): void {
    const question = this.activeQuestions
    if (question !== undefined) {
      this.setFocusSeat('overlay')
      return
    }
    if (this.approvals.isActive()) {
      this.setFocusSeat('overlay')
      return
    }
    // A Save Location prompt owns the seat and ALL input while active (the
    // same capturing-modal rule as questions/approvals): an async overlay
    // close or fullscreen remount must never publish 'editor' behind it.
    if (this.activeSaveLocation !== undefined) {
      this.setFocusSeat('overlay')
      return
    }
    // The seat reflects the ACTUAL keyboard owner: only a capturing overlay
    // that currently HOLDS focus reports 'overlay'. A nonCapturing notice
    // never takes focus, and a blurred/hidden entry has released it, so the
    // editor owns the seat then.
    if (this.overlayBroker.hasFocusedOverlay()) {
      this.setFocusSeat('overlay')
      return
    }
    // Phase 3A / PR-B: an ACTIVE optional tenant that REALLY holds the
    // keyboard is the seat panel. This is an OBSERVATION of the live physical
    // focus (never an owner input): a PARKED, finalized or stale tenant keeps
    // reporting `editor`, a shadow `focused` boolean is never consulted, and a
    // seat-mount focus resolves to the mount's live occupant.
    const optional = this.optionalSeat
    if (optional !== undefined && optional.phase === 'active' && !optional.finalized
      && optional.isCurrent() && this.ownsPhysicalKeyboard(optional.component)) {
      this.setFocusSeat('editor-panel')
      return
    }
    this.setFocusSeat('editor')
  }

  /**
   * Restore PHYSICAL keyboard focus to the CURRENT editor-seat occupant (the
   * overlay broker's dependent-restore seam). The fork's own fallback is the
   * per-overlay `preFocus` snapshot, which a mid-life editor-seat handoff
   * leaves pointing at the replaced editor component — so the live seat
   * owner, not that snapshot, must own the keyboard.
   */
  private focusSeatOwner(): void {
    if (this.disposed) return
    // Phase 3A / PR-B: the LIVE seat owner (a Question/Save frame, an ACTIVE
    // optional tenant, else the host/plugin editor) — never a PARKED tenant
    // and never a hardcoded host editor. This is an active FOCUS entry, so a
    // stale optional subject is retired here (and re-projected) first. A
    // blocker whose frame is not ready yet falls back to the seat editor,
    // exactly like the pre-tenant path (the blocker focuses its own frame
    // right after).
    const transitionsBefore = this.overlayBroker.focusTransitionRevision()
    this.revalidateOptionalSeat()
    // The retirement runs the caller's cleanup, which may synchronously hand the
    // keyboard to a NEWER owner — a capturing overlay that focused itself, or an
    // already focused one re-requesting focus. Comparing the broker's focus
    // INTENT revision (not the focus holder) is what distinguishes that from an
    // owner the broker is RELEASING right now: that transition already happened
    // before this call and must not veto the seat fallback (otherwise the fork's
    // own unfocus fallback restores the preFocus of the retired component).
    if (this.overlayBroker.focusTransitionRevision() !== transitionsBefore) return
    this.activeScreen.setFocus(this.seatFallbackComponent() ?? this.seatEditor().component)
  }

  /** Set the current focus seat and schedule one coalesced snapshot publish
   * when it changed (a burst of mount/close calls in one tick delivers ONE
   * update — same batching contract as the state store). */
  private setFocusSeat(seat: 'editor' | 'overlay' | 'editor-panel' | 'none'): void {
    if (this.focusSeat === seat) return
    this.focusSeat = seat
    // M5-U-E: a seat transition is a real owner change between the two Left
    // presses — the first-Press latch never survives it.
    this.clearLeftWorkspaceArm()
    this.projectSurface({ focusedSeat: seat })
    this.renderFooter()
    if (this.focusSeatPublishScheduled || this.disposed) return
    this.focusSeatPublishScheduled = true
    queueMicrotask(() => {
      this.focusSeatPublishScheduled = false
      if (this.disposed) return
      this.publishedFocusSeat = this.focusSeat
      this.extensionHost?.updateSurface({ focusedSeat: this.publishedFocusSeat })
    })
  }

  /**
   * Reflect the todo list in the dock summary line: active (non-completed)
   * count and, when the list is non-empty, the first active item's text.
   * A list that shrank to the compact cap (or below) has no distinct full
   * state: the ghost `todoExpanded` is cleared so the panel never shows a
   * visually identical "full" list (plan: >cap → ≤cap auto-normalizes).
   * @param todos - the latest todo/write snapshot.
   */
  setTodoSummary(todos: readonly TodoItem[]): void {
    this.todoItems = todos
    if (!this.hasTodoOverflow()) this.todoExpanded = false
    // The activity notify re-renders the footer.
    this.projectActivity()
    this.renderDock()
    if (this.todoPanelVisible) this.renderTodoPanel()
    this.syncExtensionState()
  }

  /** Toggle the todo panel between the transcript and the editor. */
  toggleTodoPanel(): boolean {
    if (this.dockOverlays.toggleTimelineFromDock()) return false
    this.todoPanelVisible = !this.todoPanelVisible
    // Hiding resets the expansion: the next todo-toggle shows the compact panel.
    if (!this.todoPanelVisible) this.todoExpanded = false
    this.renderTodoPanel()
    // Any state participating in todoSummaryText() must publish the extension
    // activity projection when it changes. Visibility hides the builtin-backed
    // dock summary while the panel is open and restores it when the panel closes.
    this.syncExtensionState()
    // The dock summary hides while the panel is expanded (it would sit on
    // top of the full list); restore it on collapse.
    this.renderDock()
    // The PINNED CHROME HEIGHT is an input of the Quick band's grant (the band
    // sits below the whole Footer and every pinned row above it). The dock,
    // queue, goal and busy owners publish a status snapshot and reach the
    // Footer through the store listener; a visibility toggle changes ONLY the
    // chrome height, and the surface's geometry lane deliberately does not
    // re-measure chrome on every frame. Recompose here or the painted `↓ view`
    // keeps the PRE-toggle grant in both directions.
    this.renderFooter()
    this.requestRender()
    return this.todoPanelVisible
  }

  /** Toggle the todo panel between the compact rows and the full list
   * (fullscreen click on the panel's area). Fail-closed: without overflow
   * the compact and full lists are visually identical, so the expansion
   * never enters a meaningless state (other callers cannot manufacture
   * one either). */
  toggleTodoExpanded(): boolean {
    if (!this.todoPanelVisible) return false
    if (!this.hasTodoOverflow()) {
      this.todoExpanded = false
      return false
    }
    this.todoExpanded = !this.todoExpanded
    this.renderTodoPanel()
    // Same chrome-height invalidation as the visibility toggle above: the
    // compact ↔ full list changes how many pinned rows the Quick grant must
    // reserve.
    this.renderFooter()
    this.requestRender()
    return this.todoExpanded
  }

  /** Whether the todo list exceeds the effective compact cap (the full
   * state would actually differ from the compact list). All todos enter the
   * ordered render list, so the raw length is the renderable count. */
  private hasTodoOverflow(): boolean {
    return this.displayTodos().length > this.effectiveTodoCompactLimit()
  }

  /** The compact cap for the CURRENT terminal height: 3 on a short
   * (≤ {@link TODO_SHORT_SCREEN_MAX_ROWS} rows) fullscreen, 5 otherwise. */
  private effectiveTodoCompactLimit(): number {
    return todoCompactLimit(this.terminal.rows)
  }

  /** The fullscreen click loop over the todo panel's own rows: with ≤ the
   * effective compact cap (5 normally, 3 on a short screen) items the panel
   * is a two-state summary ↔ list (a second click closes it — never a
   * visually identical intermediate full state); above the cap it keeps the
   * three-state summary → compact → full → summary. The mouse thus opens
   * AND closes the panel without Ctrl+T; the dock summary row itself opens
   * it (handleFullscreenClick's dock region). */
  private handleTodoPanelClick(): void {
    if (this.todoExpanded) {
      // full -> summary
      this.toggleTodoPanel()
    } else if (this.hasTodoOverflow()) {
      // compact -> full, only when full actually differs
      this.toggleTodoExpanded()
    } else {
      // <= the effective compact cap: list -> summary directly
      this.toggleTodoPanel()
    }
  }

  /** Whether the todo panel is currently shown. */
  isTodoPanelVisible(): boolean {
    return this.todoPanelVisible
  }

  /** Whether the todo panel is showing the full list (headless-test hook). */
  isTodoPanelExpanded(): boolean {
    return this.todoExpanded
  }

  /**
   * Rebuild the todo panel text: a border rule + `Todo` title (both indented
   * one cell) plus up to the current compact cap (5 normally, 3 on a short
   * screen) rows by default (in_progress first, then pending, then completed
   * (strikethrough)); the full list when expanded (fullscreen click on the
   * panel toggles).
   */
  private rebuildTodoPanel(width: number): void {
    if (!this.todoPanelVisible) {
      this.todoPanel.setText('')
      return
    }
    const mark = (todo: TodoItem): string => todo.status === 'in_progress'
      ? color.primary('●')
      : todo.status === 'completed' ? color.success('✓') : color.textDim('○')
    const todos = this.displayTodos()
    const ordered = [
      ...todos.filter(todo => todo.status === 'in_progress'),
      ...todos.filter(todo => todo.status === 'pending'),
      ...todos.filter(todo => todo.status === 'completed'),
    ]
    const shown = this.todoExpanded ? ordered : ordered.slice(0, this.effectiveTodoCompactLimit())
    const safeWidth = Math.max(1, Math.floor(width))
    const border = color.border(` ${'─'.repeat(Math.max(0, safeWidth - 2))} `)
    // Title: bold, two-cell indent.
    const title = color.textStrong('  Todo')
    if (shown.length === 0) {
      this.todoPanel.setText([border, title].join('\n'))
      return
    }
    const lines = shown.map(todo => {
      const content = sanitizedPhysicalLine(todo.content)
      const body = todo.status === 'completed' ? `\x1b[9m${content}\x1b[29m` : content
      return `${mark(todo)} ${body}`
    })
    this.todoPanel.setText([border, title, ...lines].join('\n'))
  }

  /** Rebuild the todo panel from the current terminal width. */
  private renderTodoPanel(): void {
    this.rebuildTodoPanel(this.terminal.columns)
  }

  isThinkingExpanded(): boolean {
    return this.transcriptDisclosure.isThinkingExpanded()
  }

  setThinkingExpanded(expanded: boolean): void {
    const hadOverrides = this.transcriptDisclosure.clearThinkingExpansionOverrides()
    if (this.transcriptDisclosure.isThinkingExpanded() === expanded && !hadOverrides) return
    this.transcriptViewport.clearFocusLiveHeightState()
    this.transcriptDisclosure.setThinkingExpandedValue(expanded)
    this.transcriptProjection.rebuildMessages()
    // A runtime-only Settings row reads this fact through the pull snapshot.
    this.refreshSettingsWorkspaceFacts()
    this.requestRender()
  }

  toggleThinkingExpanded(): boolean {
    this.transcriptDisclosure.clearThinkingExpansionOverrides()
    this.transcriptViewport.clearFocusLiveHeightState()
    const expanded = this.transcriptDisclosure.toggleThinkingExpandedValue()
    // An explicit collapse of the Thinking DETAIL revokes the temporary search
    // reveal of a Thinking target (an expand keeps it redundant).
    if (!expanded && this.transcriptSearch.currentSearchTarget()?.message.kind === 'thinking') {
      this.transcriptSearch.suppressSearchReveal()
    }
    this.transcriptProjection.rebuildMessages()
    return expanded
  }



  /** The todo summary line text (`☑ N active · first`), or '' when the
   * list is empty or the panel is expanded (the summary would sit on the
   * full list). Shared by renderDock and the extension state mirror
   * (P1-5). */
  private todoSummaryText(todos: readonly TodoItem[] = this.displayTodos()): string {
    if (this.dockOverlays.timelineOwnsDock()) return ''
    if (this.todoPanelVisible || todos.length === 0) return ''
    const active = todos.filter(todo => todo.status !== 'completed')
    const done = todos.length - active.length
    const first = active[0]
    // The active todo's content is model output: the dock summary and the
    // extension snapshot are display strings, so project it here (the same
    // display projection the todo panel rows use). The FULL safe text stays
    // in the source/snapshot; the actual painted width owner performs the
    // one visible truncation.
    const label = first === undefined ? '' : sanitizedPhysicalLine(first.content)
    return [
      done > 0 ? `${done} todo done` : '',
      active.length > 0 ? `${active.length} active` : '',
      label,
    ].filter(part => part !== '').join(' · ')
  }

  /**
   * M0: project one section patch into the unified status store. The
   * store's section-identity discipline keeps same-value projections from
   * notifying.
   */
  private projectStatus(patch: StatusPatch): void {
    this.statusStore.update(patch)
  }

  /** M0: the activity section from the CURRENT machine facts (phase
   * precedence lives in the pure derive — the app never re-derives it in the
   * footer). Its `todoCount` is the DISPLAY SUBJECT's list length, so the
   * display-subject commit carries it in the SAME store patch (M3-5 PR1). */
  private activityStatus(
    subject: StatusSnapshot['view']['subject'] = this.statusStore.snapshot().view.subject,
  ): ActivityStatus {
    if (subject.kind === 'side') {
      const compacting = subject.compacting === true
      const applyingCompaction = subject.applyingCompaction === true
      return deriveActivityStatus(
        {
          working: subject.activity === 'running',
          compacting,
          applyingCompaction,
          approvalOpen: this.approvals.isActive(),
          questionOpen: this.activeQuestions !== undefined,
        },
        subject.activity === 'running' || compacting || applyingCompaction,
        {
          queuedCount: this.queueItems.length,
          taskCount: 0,
          childAgentCount: 0,
          todoCount: this.displayTodos().length,
        },
      )
    }
    if (subject.kind === 'subagent') {
      const running = subject.activity === 'running'
      return deriveActivityStatus(
        {
          working: running,
          compacting: false,
          applyingCompaction: false,
          approvalOpen: this.approvals.isActive(),
          questionOpen: this.activeQuestions !== undefined,
        },
        running,
        {
          queuedCount: this.queueItems.length,
          taskCount: 0,
          childAgentCount: 0,
          todoCount: this.displayTodos().length,
        },
      )
    }
    return deriveActivityStatus(
      {
        working: this.workingActive,
        compacting: this.compactionPhase === 'summarizing',
        applyingCompaction: this.compactionPhase === 'applying',
        approvalOpen: this.approvals.isActive(),
        questionOpen: this.activeQuestions !== undefined,
      },
      this.busy,
      {
        queuedCount: this.queueItems.length,
        taskCount: this.taskSummaryRich ? this.taskSummary.runningJobs : this.dockTasks.length,
        childAgentCount: this.taskSummaryRich ? this.taskSummary.runningAgents : this.dockAgents.length,
        ...(this.taskSummaryRich ? {
          taskTotalCount: this.taskSummary.totalJobs,
          childAgentTotalCount: this.taskSummary.totalAgents,
          failedTaskCount: this.taskSummary.failedAttention,
        } : {}),
        // Human attention is NOT a runtime summary fact: it can be the only
        // thing on screen (a Questions-only session has no TaskBrowserRuntime
        // commit at all), so it is published unconditionally.
        questionAttentionCount: this.questionAttentionCount,
        ...(subject.kind === 'main' && this.scheduledTaskCount > 0
          ? { scheduledTaskCount: this.scheduledTaskCount }
          : {}),
        todoCount: this.displayTodos().length,
      },
    )
  }

  private projectActivity(): void {
    const activity = this.activityStatus()
    this.projectStatus({ activity })
    // Focus timer: observe the authoritative phase HERE, not only from the
    // renderer. A capturing approval/question modal owns the screen and may
    // paint the transcript rarely, so a render-driven freeze could miss the
    // whole wait and over-count it (plan §5.3).
    this.observeFocusTiming(activity.phase)
    // H1: the activity commit above is the authoritative fact the logical
    // status is derived from, so the read-only external observer runs after it
    // and before the terminal projection (which re-reads the newest inputs).
    this.terminalPresentation.projectActivityProjection()
  }

  /**
   * Seed/advance the live Focus timer for every WINDOWED activity under
   * `phase` (defaults to the current authoritative status phase). Called
   * from the phase projection AND from every activity-map publication:
   * `folder.apply` schedules a delayed repaint while an approval/question
   * can open synchronously first, so the map may be published only after
   * the phase is already user-blocked. Recording the phase boundary and
   * seeding here (at publication) keeps the pre-wait active span.
   *
   * Only the windowed turns can be on screen, and `turnActivities()` is
   * every known turn (O(total)): iterating it on every publication would
   * reintroduce an unbounded scan into the long-session repaint path. This
   * walks the bounded windowed message list instead. Returns whether a LIVE
   * (non-completed) activity was observed: the caller clears the pause
   * windows only after a pass that actually seeded live timing, never after
   * a history window full of completed turns.
   */
  private observeFocusTiming(phase: RunPhase = this.statusStore.snapshot().activity.phase): boolean {
    const now = Date.now()
    this.focusTiming.notePhase(phase, now)
    const seen = new Set<number>()
    let observedLive = false
    for (const message of this.messages) {
      const turn = 'turn' in message ? message.turn : undefined
      if (turn === undefined || seen.has(turn)) continue
      seen.add(turn)
      const turnActivity = this.transcriptProjection.turnActivities.get(turn)
      if (turnActivity === undefined) continue
      this.focusTiming.observe(turnActivity, phase, now)
      if (!turnActivity.completed) observedLive = true
    }
    return observedLive
  }

  /** M0: project the surface section (focusedSeat/fullscreen) from the
   * current values plus a patch. */
  private projectSurface(patch: { focusedSeat?: 'editor' | 'overlay' | 'editor-panel' | 'none'; fullscreen?: boolean }): void {
    const current = this.statusStore.snapshot().surface
    this.projectStatus({
      surface: {
        focusedSeat: current.focusedSeat,
        fullscreen: current.fullscreen,
        ...patch,
      },
    })
  }

  /**
   * Mirror the host's live state into the extension SurfaceStateStore (M2):
   * activity counts (working, queue, tasks, agents, todos) and session mode
   * (plan mode, viewer). Called from the setters so extension outlets and
   * subscribers see the same truth the host chrome renders. No-ops without
   * an attached extension host; batch delivery coalesces within a tick.
   */
  private syncExtensionState(): void {
    const host = this.extensionHost
    if (host === undefined) return
    host.updateActivity({
      // The extension `ActivitySnapshot.working` is the LIVE/MAIN session's
      // background activity (M3-5 PR1 contract decision), NOT the visible
      // working row: after the working row follows the committed display
      // subject, `working.isActive()` would report a CHILD's activity while a
      // child is viewed. Publish the Main-driven derivation instead — exactly
      // the rule the Main-visible working row uses (turn activity, compaction
      // phase, pending submit; the plugin override only relabels an already
      // live row and never drives visibility on its own).
      working: this.workingActive || this.compactionPhase !== 'idle' || this.submitPendingDetail !== undefined,
      queuedCount: this.queueItems.length,
      taskCount: this.taskSummaryRich ? this.taskSummary.runningJobs : this.dockTasks.length,
      childAgentCount: this.taskSummaryRich ? this.taskSummary.runningAgents : this.dockAgents.length,
      // The LIVE session's todo facts (v2 semantics, M3-5 PR1 contract
      // decision): the display subject's own list is published additively on
      // `session.displaySubject`, and the first-party dock item renders it.
      todoCount: this.todoItems.length,
      // The rendered todo summary (P1-5: the first-party builtin dock item
      // renders it through the public slot API; the host provides the
      // TEXT, the extension owns the presentation). Always written — an
      // empty string CLEARS a previous summary (the store merge is
      // per-field monotonic, so omitting it would leave the stale text).
      todoSummary: this.todoSummaryText(this.todoItems),
    })
    // The extension `SessionSnapshot` describes the LIVE session owner (its v2
    // semantics are unchanged, M3-5 PR1 contract decision): the identity fields
    // (sessionId/workspaceRoot/title) and the status fields come from the LIVE
    // session's own state — a viewer transition never re-points them. The
    // display subject is published ADDITIVELY beside it.
    host.updateSession({
      planMode: this.planMode,
      viewerMode: this.viewerMode !== undefined || this.sideMode !== undefined,
      // The BUSY flag is the machine fact the runner pushes (setBusy), NOT
      // the working-row indicator (which compaction also drives): the
      // extension snapshot must report the same busy truth the runner
      // sees. `working.isActive()` conflates compaction with busy, so the
      // dedicated field is used.
      busy: this.busy,
      sessionId: this.mainSessionIdText,
      workspaceRoot: this.mainWorkspaceRootText ?? '',
      title: this.sessionTitleText,
      displaySubject: this.displaySubjectSnapshot(),
      turns: this.status.turns,
      steps: this.status.steps,
      // ALWAYS written (the `permission` rule below): an omitted field keeps
      // the stale value across a known -> missing transition. `cwd` is a
      // required snapshot field, so its canonical "unknown" clear is the empty
      // string; `branch` is optional and clears with an explicit `undefined`.
      model: this.status.model === '' ? undefined : this.status.model,
      cwd: this.status.cwd,
      branch: this.status.branch === '' ? undefined : this.status.branch,
      // ALWAYS written (like todoSummary): the extension snapshot merge
      // is per-field monotonic, so an OMITTED permission would keep the
      // stale value — an explicit undefined clears it.
      permission: this.status.permission,
    })
  }

  /**
   * Rebuild the chrome rows from the CURRENT semantic state (M2). The
   * runner calls this after attaching an extension host, so extension
   * badges/dock/footer content renders immediately; also called after
   * extension invalidations that changed chrome content.
   */
  refreshChrome(): void {
    // Layout budgets are host-owned (plan §19, follow-up P1): renderHeader
    // derives the header badge budget from the CURRENT terminal width on
    // every render, renderDock owns the dock row budget, and the footer
    // outlet is bounded by the terminal width inside its own refresh.
    this.renderHeader()
    this.renderViewerSubjectBar()
    this.renderDock()
    this.renderGoalLine()
    // PR-D: the pinned chrome above the footer (header, subject bar, dock,
    // goal line) is rebuilt FIRST, then the widget zones are budgeted against
    // it, and only then is the footer composed — its fullscreen physical
    // budget measures the granted widget rows, so composing it before the
    // zones would keep a stale (taller) footer on the first paint.
    this.renderWidgets()
    this.renderFooter()
    this.requestRender()
  }

  /** Rebuild the child-viewer subject bar from the COMMITTED status
   * snapshot (viewer UX plan §4.2): the bar and the footer read the SAME
   * atomic snapshot, so neither can describe a different subject. The
   * optional child title is only taken from the committed display-subject
   * projection AND only when it names the SAME child (`sessionId ===
   * view.subject.id`) — an unknown or foreign title is never rendered. */
  private renderViewerSubjectBar(): void {
    const snapshot = this.statusStore.snapshot()
    const subject = snapshot.view.subject
    const presentation = this.displaySubjectPresentation
    const childTitle = (subject.kind === 'subagent' || subject.kind === 'side')
      && presentation !== undefined
      && presentation.sessionId === subject.id
      && presentation.title !== ''
      ? presentation.title
      : undefined
    const line = renderViewerSubjectBarLine({
      snapshot,
      ...childTitle === undefined ? {} : { childTitle },
      ...subject.kind === 'side' ? { toggleKeyHint: this.keybindings.keyHint('app.side.toggle') } : {},
      width: Math.max(1, this.terminal.columns),
    })
    // The navigation hit cells come from the SAME formatting pass as the text
    // (never a click-time re-guess of the width ladder). Updated even when the
    // text is unchanged: the metadata must describe the CURRENT bar.
    this.viewerSubjectBarNavigationCells = line.navigationCells
    // No-churn: an identical re-projection (the common case on every status
    // refresh) must not invalidate the component or request another frame.
    if (line.text === this.viewerSubjectBarText) return
    this.viewerSubjectBarText = line.text
    this.viewerSubjectBar.setText(line.text)
    this.requestRender()
  }

  /** Rebuild the header from base + session title + plan badge + extension
   * badges. Colours are applied AT RENDER TIME from the live palette — the
   * semantic state (plan mode, title) is stored separately, so a theme
   * switch only has to re-run this. The header ALWAYS shows the main
   * session title: the child viewer identity lives in the viewer subject
   * bar (DECISION B, viewer UX plan §1.2 — the old `[viewing subagent …]`
   * badge and the viewer-label override are retired). */
  private renderHeader(): void {
    // STRICT one-physical-line header. Deterministic priority (external review
    // round 2): the app mark and the complete plan badge come FIRST; the
    // SESSION TITLE keeps a minimum recognizable floor and up to 8 content
    // cells, while yieldable default/info extension badges yield atomically
    // tail-to-head to return room to the title (protected warning/error/
    // success badges never yield). The title is projected onto one physical
    // row at this display boundary (complete terminal sequences stripped, line
    // breaks/tabs normalized, remaining controls dropped) and cell-width
    // truncated. The semantic `sessionTitleText` stays RAW; only its rendered
    // form is bounded.
    const appMark = '🐋  dsh-pi-tui'
    const planText = '[plan]'
    // A STATE badge is shown whole or dropped — never half-cut (so narrow
    // terminals cannot render `[pla…`).
    const includePlan = this.planMode && visibleWidth(appMark) + planText.length + 1 <= this.terminal.columns
    const beforeTitle = `${appMark}${includePlan ? ` ${color.warning(planText)}` : ''}`
    // The extension badge run gets every cell the fixed chrome leaves; a
    // zero budget renders no badge run (never a stray `…` clipping a whole
    // badge), and default/info badges yield atomically for the title target.
    const titleText = sanitizedPhysicalLine(this.sessionTitleText)
    const titleFullWidth = titleText === '' ? 0 : 3 + visibleWidth(titleText)
    const titleFloor = titleText === '' ? 0 : minMeaningfulTitleWidth(titleText, titleFullWidth)
    const titleTarget = titleText === ''
      ? 0
      : Math.max(titleFloor, Math.min(titleFullWidth, 3 + MIN_RECOGNIZABLE_TITLE_CONTENT_CELLS))
    const extensionRoom = this.terminal.columns - visibleWidth(beforeTitle)
    this.extensionHost?.setHeaderBudget(Math.max(0, extensionRoom), titleTarget, titleFloor)
    const extensionBadges = extensionRoom >= 1 ? (this.extensionHost?.headerBadgeText() ?? '') : ''
    const titleBudget = this.terminal.columns - visibleWidth(beforeTitle) - visibleWidth(extensionBadges)
    const fittedTitle = titleText === '' || titleBudget < titleFloor
      ? ''
      : titleFullWidth <= titleBudget
        ? ` · ${color.textMuted(titleText)}`
        : ` · ${color.textMuted(truncateToWidth(titleText, titleBudget - 3, '…'))}`
    // Belt-and-braces: the composed row can never exceed the terminal width
    // (a degenerate terminal narrower than the app mark included).
    this.header.setText(truncateToWidth(
      `${beforeTitle}${fittedTitle}${extensionBadges}`,
      Math.max(1, this.terminal.columns),
      '…',
    ))
    this.requestRender()
  }

  /**
   * Update the footer: line 1 `[model] …/cwd branch [ctx bar] t/steps`,
   * line 2 the stats line (full preset) or nothing (compact). Partial
   * updates merge. M1: these legacy fields still feed the extension
   * live-session snapshot (turns/steps/model/cwd/branch/permission), while the
   * SAME facts project into the unified status store the footer composes from.
   * The About report reads the authority-grouped `SessionStatsFacts` directly — not
   * these legacy fields.
   * @param status - the new status values.
   */
  setStatus(status: Partial<StatusData>): void {
    this.status = { ...this.status, ...status }
    // The projection MERGES into the store's current sections: the legacy
    // fields only own model/permission/cwd/branch — the runner-derived
    // facts (agentPreset, sandbox/approval, usage tokens/performance)
    // must survive a legacy update (a replacing projection would erase
    // them). The owned fields are ALWAYS set — a disappearing model, an
    // empty cwd (which clears the derived project) or an emptied branch
    // must not leave a stale fact behind.
    // While the COMMITTED display subject is the viewed CHILD, the semantic
    // owner (StatusRuntime) has already projected the child's Session-owned
    // sections into the store; this legacy writer must not clobber them. The
    // gate rides the store's own `view` section — the ONE committed display
    // subject — so it can never disagree with the facts the same commit
    // published (the composer's data-source items follow the display subject;
    // the parent-only items gate on view.subject).
    if (this.statusStore.snapshot().view.subject.kind === 'main') {
      const current = this.statusStore.snapshot()
      const model = modelFromLabel(this.status.model)
      // The full cwd lands in the STRUCTURED workspace section (the
      // footer cwd item shortens for display); the project is the last
      // path segment of the FULL path.
      const cwd = this.status.cwd
      const project = cwd === '' ? undefined : cwd.split('/').filter(Boolean).at(-1)
      const branch = this.status.branch === undefined || this.status.branch === '' ? undefined : this.status.branch
      const composition: CompositionStatus = { ...current.composition, model }
      // M3-4 PR4 §6.4 — this legacy writer is a PARTIAL compatibility writer
      // for access: it owns `permissionPreset` ONLY while a legacy Direct
      // service value exists. An absent legacy value expresses NO opinion —
      // it never writes the key — so a projection-owned value survives an
      // unrelated legacy refresh (workspace/usage). Clearing a RETIRED
      // subject's sections is the session-lifecycle owner's explicit reset
      // (the surface's resetSubjectStatus), never this writer's.
      // (A local mutable shape: AccessStatus' fields are readonly, so
      // `Partial<AccessStatus>` could not be built incrementally.)
      const accessPatch: { permissionPreset?: AccessStatus['permissionPreset'] } = {}
      if (this.status.permission !== undefined) {
        accessPatch.permissionPreset = {
          id: this.status.permission,
          label: this.status.permission,
          matched: this.status.permission !== 'custom',
        }
        this.legacyPermissionValue = this.status.permission
      } else if (
        // OWNERSHIP rule (M3-4 PR4 §6.4): the legacy writer clears only the
        // value IT installed (the store still carries exactly that id). A
        // value the semantic owner (the permissions projection) installed is
        // left untouched — the Remote branch has no legacy permission source
        // and must never clear a projection-owned fact. Clearing a RETIRED
        // subject's sections stays the session-lifecycle owner's reset.
        this.legacyPermissionValue !== undefined
        && current.access.permissionPreset?.id === this.legacyPermissionValue
      ) {
        accessPatch.permissionPreset = undefined
        this.legacyPermissionValue = undefined
      }
      const access: AccessStatus = { ...current.access, ...accessPatch }
      const workspace: WorkspaceStatus = {
        ...current.workspace,
        cwd,
        project,
        branch,
      }
      const usage = this.usageFromStatus()
      // Only project the sections whose CONTENT changed — a same-value
      // setStatus must not churn the store's revision (its no-notify
      // contract) nor the command runner's refresh.
      const patch: { composition?: CompositionStatus; access?: AccessStatus; workspace?: WorkspaceStatus; usage?: UsageStatus } = {}
      if (!plainSectionEqual(current.composition, composition)) patch.composition = composition
      if (!plainSectionEqual(current.access, access)) patch.access = access
      if (!plainSectionEqual(current.workspace, workspace)) patch.workspace = workspace
      if (!plainSectionEqual(current.usage, usage)) patch.usage = usage
      this.projectStatus(patch)
    }
    // No explicit renderFooter here: the store notify IS the render path
    // (a changed patch re-renders; a content-equal patch could not change
    // the composer's output).
    this.renderDock()
    this.renderGoalLine()
    this.syncExtensionState()
  }

  /** M1: the usage projection from the legacy status fields. Structured
   * facts (tokens/performance) come from `status.usage` when provided,
   * else the CURRENT store values (the runner's derivation) — the legacy
   * fields only carry turns/steps/context. */
  private usageFromStatus(): UsageStatus {
    const current = this.statusStore.snapshot().usage
    const provided = this.status.usage
    const context = this.status.contextTokens !== undefined && this.status.contextWindow !== undefined
      && this.status.contextWindow > 0
      ? {
          usedTokens: this.status.contextTokens,
          windowTokens: this.status.contextWindow,
          percent: Math.min(100, Math.max(0, Math.ceil((this.status.contextTokens * 100) / this.status.contextWindow))),
        }
      : provided?.context ?? current.context
    return {
      ...context === undefined ? {} : { context },
      tokens: provided?.tokens ?? current.tokens,
      ...provided?.cacheHitPct !== undefined
        ? { cacheHitPct: provided.cacheHitPct }
        : current.cacheHitPct !== undefined ? { cacheHitPct: current.cacheHitPct } : {},
      performance: provided?.performance ?? current.performance,
      turns: this.status.turns,
      steps: this.status.steps,
    }
  }

  /**
   * Replace the JobRegistry snapshot used by the footer badge. The
   * runtime-backed caller supplies terminal records too; the rich summary
   * separates active and tracked counts (the tracked denominator is the
   * registry's CURRENT roster, never a session lifetime total).
   * Non-empty active/attention sets arm the footer ↓ Task Center trigger.
   * @param tasks - job records (id + label + lifecycle status), empty to hide.
   */
  setTasks(tasks: readonly { id: string; label: string; status: string; kind?: string }[]): void {
    this.dockTasks = tasks
    // In RICH mode the active/tracked counts come ONLY from the runtime's
    // commitSummary (setTaskSummary) — never derived from whatever list a
    // caller happens to pass here: the badge callback may legitimately
    // receive a subset (e.g. running-only) and length-based derivation
    // would corrupt the totals. setTasks/setAgents stay pure UI mirrors.
    this.tasksActive = this.questionAttentionCount > 0 || (this.taskSummaryRich
      ? this.taskSummary.runningJobs > 0 || this.taskSummary.runningAgents > 0 || this.taskSummary.failedAttention > 0
      : tasks.length > 0 || this.dockAgents.length > 0)
    // The activity notify re-renders the footer.
    this.projectActivity()
    this.syncExtensionState()
  }

  /**
   * Replace the live child-subagent list for the footer badge. Continuable
   * children and foreground one-shot children never register jobs records
   * (AGENTS.md), so they arm the footer ↓ trigger through this channel.
   * @param agents - live children (id + label + activity), empty to hide.
   */
  setAgents(agents: readonly { id: string; label: string; activity: string }[]): void {
    this.dockAgents = agents
    // RICH mode: see the setTasks note — counts are commitSummary-owned.
    this.tasksActive = this.questionAttentionCount > 0 || (this.taskSummaryRich
      ? this.taskSummary.runningJobs > 0 || this.taskSummary.runningAgents > 0 || this.taskSummary.failedAttention > 0
      : this.dockTasks.length > 0 || agents.length > 0)
    // The activity notify re-renders the footer.
    this.projectActivity()
    this.syncExtensionState()
  }

  /** Commit the runtime-owned Task Center totals and failure attention. */
  setTaskSummary(summary: TaskBrowserSummary): void {
    this.terminalPresentation.clearTaskSuspension()
    this.taskSummary = { ...summary }
    this.taskSummaryRich = true
    this.tasksActive = this.questionAttentionCount > 0
      || summary.runningJobs > 0 || summary.runningAgents > 0 || summary.failedAttention > 0
    this.projectActivity()
    this.syncExtensionState()
  }

  /**
   * Publish the number of PARKED actionable Questions (M3-3B addendum §11):
   * hidden human attention alone must arm the Task Center trigger, so a
   * Questions-only session can still reach its reopen path. A visible Question
   * is not counted (it already owns the seat), and the count never joins the
   * active-work totals.
   */
  setQuestionAttention(count: number): void {
    const next = Math.max(0, count)
    if (next === this.questionAttentionCount) return
    this.questionAttentionCount = next
    this.tasksActive = next > 0 || this.tasksActive
    if (next === 0) {
      // Dropping back to zero must not latch the trigger on: recompute from the
      // work facts instead of keeping the previous value.
      this.tasksActive = this.taskSummaryRich
        ? this.taskSummary.runningJobs > 0 || this.taskSummary.runningAgents > 0 || this.taskSummary.failedAttention > 0
        : this.dockTasks.length > 0 || this.dockAgents.length > 0
    }
    this.projectActivity()
    this.syncExtensionState()
    this.renderFooter()
  }

  /**
   * Publish the current Main Session's active scheduled-task count. This is
   * passive footer state and deliberately never sets `tasksActive` / `↓ view`.
   */
  setScheduledTaskCount(count: number): void {
    const next = Math.max(0, Math.floor(count))
    if (next === this.scheduledTaskCount) return
    this.scheduledTaskCount = next
    this.projectActivity()
    this.syncExtensionState()
    this.renderFooter()
  }

  /**
   * Phase 3B / B4-A: publish the passive Task Quick window. This is the
   * surface Task Runtime's PRIVATE first-party sink (never a public extension
   * API and never a focusable widget slot): the rows are the runtime's already
   * projected `TaskPanelItem`s, and this method only forwards them to the
   * accessory — it derives no task fact of its own and acknowledges nothing.
   */
  setQuickTaskItems(items: readonly TaskPanelItem[]): void {
    this.taskQuick.setItems(items)
    // B4-B: the projection count is half of the ↓ admission facts — the
    // footer composes its hint from `taskBrowserAvailable()` at compose time,
    // so ANY projection commit must recompose it (a badge-only commit never
    // sees the accessory's rows change; the composer's own no-churn
    // discipline keeps a same-value recompose free).
    this.renderFooter()
  }

  /**
   * Whether the Task Center has anything to show: active jobs/subagents,
   * unacknowledged failures, or parked human-required Question attention (a
   * Questions-only session must still reach its reopen path).
   */
  isTasksActive(): boolean {
    return this.tasksActive
  }

  /**
   * Replace the pending inbox rows for the queue pane: a border rule, one
   * `❯ text` row per message, and a dim hint. An empty queue renders
   * nothing at all.
   * @param items - semantic queued occurrences, in projection order.
   * @param running - activity of the same pending-input subject; omitted for
   * legacy callers and keeps the historical steer hint.
   */
  setQueueItems(items: readonly QueueItem[], running?: boolean): void {
    this.setPendingInputPresentation({
      queued: items,
      tail: this.transcriptProjection.pendingTailRows(),
      running: running ?? true,
    })
  }

  /**
   * Apply one coherent pending-input presentation: the authoritative queued
   * occurrences plus client-local queued echoes (queue pane), and the ONE
   * ordered ephemeral conversation-tail lane — authoritative `steering` rows,
   * local submission echoes and authoritative non-user `context` occurrences
   * in the join's projection order. A single call keeps the queue and the
   * lane in the same frame — a separate setter per surface would paint the
   * exact transient blank/duplicate frame this handoff exists to remove.
   */
  setPendingInputPresentation(presentation: PendingInputPresentation): void {
    const tailRowsChanged = this.transcriptProjection.setPendingTailRows(presentation.tail)
    const tailChanged = tailRowsChanged
      || (presentation.tail.length > 0 && this.queueRunning !== presentation.running)
    this.queueItems = presentation.queued
    this.queueRunning = presentation.running
    // Prune the presentation-only disclosure state to the LIVE pending keys
    // (plan §16): a steering row that left the lane (its durable message
    // materialized, or the occurrence settled) must not accumulate stale
    // rpc/id state for the life of the session.
    this.transcriptDisclosure.prunePendingUserExpanded(presentation.tail)
    // The activity notify re-renders the footer.
    this.projectActivity()
    this.renderQueuePane()
    if (this.dockOverlays.hasQueueInspector()) {
      if (!this.dockOverlays.viewerQueueInspectAllowed()) this.dockOverlays.closeQueueInspector()
      else this.requestRender()
    }
    // Commit a changed tail with the queue in the same frame. Unrelated
    // pending refreshes must not bypass the coalesced transcript publication.
    if (tailChanged) this.transcriptProjection.rebuildMessages()
    this.syncExtensionState()
  }

  /** The fixed pinned chrome rows ABOVE the queue that participate in the
   * fullscreen Queue grant (widgets, footer, Task Quick and the editor seat are
   * budgeted by their own owners). */
  private nonQueueChromeRows(width: number): number {
    const safeWidth = Math.max(1, Math.floor(width))
    let used = 0
    for (const chrome of [
      this.header, this.viewerSubjectBar, this.worktreeDock, this.dock,
      this.todoPanel, this.goalLine, this.working, this.draftImagePreview,
    ]) {
      used += chrome.render(safeWidth).length
    }
    return used
  }

  /** The bounded Queue row grant for the live geometry and foreground state. */
  private computeQueueLayout(width: number, height: number): { maxRows?: number; modalInert: boolean } {
    if (this.queueItems.length === 0) return { maxRows: undefined, modalInert: false }
    const safeWidth = Math.max(1, Math.floor(width))
    const safeHeight = Math.max(1, Math.floor(height))
    const modalActive = this.activeQuestions !== undefined || this.approvals.isActive()
    if (this.fullscreen === undefined) {
      return modalActive ? { maxRows: 1, modalInert: true } : { maxRows: undefined, modalInert: false }
    }
    const otherChrome = this.nonQueueChromeRows(safeWidth)
    if (modalActive) {
      if (this.activeQuestions !== undefined) {
        const questionRows = this.editorSeat.render(safeWidth).length
        return {
          maxRows: otherChrome + questionRows + 1 <= safeHeight ? 1 : 0,
          modalInert: true,
        }
      }
      const approvalFloor = 8
      const transcriptMin = safeHeight >= 12 ? 1 : 0
      return {
        maxRows: safeHeight - otherChrome - approvalFloor - transcriptMin >= 1 ? 1 : 0,
        modalInert: true,
      }
    }
    const editorRows = this.editorSeat.render(safeWidth).length
    const otherFixed = otherChrome + editorRows
    const minTranscript = safeHeight >= 20 ? 4 : 2
    const footerReserve = safeHeight >= 20
      ? (this.footerPreset === 'compact' ? 1 : 2)
      : (safeHeight >= 12 ? 1 : 0)
    const available = safeHeight - otherFixed - minTranscript - footerReserve
    if (available >= 1) return { maxRows: Math.min(5, available), modalInert: false }
    if (safeHeight - otherFixed >= 2) return { maxRows: 1, modalInert: false }
    return { maxRows: 0, modalInert: false }
  }

  /** Re-derive the bounded Dock Queue model from the live state. The cache key
   * covers every input `DockQueue.render` consumes, so an unchanged frame is a
   * strict no-op (a repaint does not retire an in-flight pointer press). */
  private syncQueueLayout(width: number, height: number): void {
    if (!this.queueLayoutReady) return
    const safeWidth = Math.max(1, Math.floor(width))
    const safeHeight = Math.max(1, Math.floor(height))
    const layout = this.computeQueueLayout(safeWidth, safeHeight)
    const items = this.queueItems
    const viewer = this.viewerMode !== undefined
    const viewerInspect = viewer && this.dockOverlays.viewerQueueInspectAllowed()
    const manageKey = this.keybindings.keyHint('app.queue.open')
    const steerKey = this.keybindings.keyHint('app.input.steer')
    const recallKey = this.keybindings.keyHint('app.input.dequeue')
    const itemsSignature = items
      .map(item => `${item.local === true ? '1' : '0'}\u0000${item.id}\u0000${item.text}`)
      .join('\u0001')
    const key = JSON.stringify([
      this.fullscreen !== undefined,
      safeWidth,
      safeHeight,
      layout.maxRows ?? null,
      layout.modalInert,
      viewer,
      viewerInspect,
      this.queueRunning,
      manageKey,
      steerKey,
      recallKey,
      itemsSignature,
    ])
    if (key === this.lastQueueLayoutKey) return
    this.lastQueueLayoutKey = key
    const model: DockQueueModel = {
      rows: items.length === 0
        ? []
        : items.map(item => ({
            ...(item.local === true ? {} : { id: item.id }),
            text: item.text,
            local: item.local === true,
          })),
      running: this.queueRunning,
      steerKey,
      recallKey,
      manageKey,
      viewer,
      viewerInspect,
      ...(layout.maxRows === undefined ? {} : { maxRows: layout.maxRows }),
      modalInert: layout.modalInert,
    }
    this.queuePane.setModel(model)
  }

  /** Rebuild the queue pane at the current terminal geometry and repaint. */
  private renderQueuePane(): void {
    this.syncQueueLayout(this.terminal.columns, this.terminal.rows)
    this.requestRender()
  }

  /**
   * Replace the editor draft wholesale (the TUI-only Alt+↑ recall-all path
   * pulls every queued message back into the editor for editing). The text is a
   * SERIALIZED user input (queued messages keep their `!` / `!!` wire
   * form), so the host editor decodes it into mode + body. While a
   * CONTINUABLE subagent viewer covers the editor, the write goes to the
   * CHILD's draft slot (serialized form) + the visible editor (decoded
   * body); a ONE-SHOT viewer keeps the main draft write (restored on
   * exit).
   */
  setDraft(text: string): void {
    this.clearExitConfirmation()
    // The ONE write admission (PR2/F1/F3): a held, disposed or stopped surface
    // never accepts a programmatic draft write. The accepted settlement clears
    // through its own private path.
    if (!this.draftWriteAdmitted()) return
    this.invalidateDraftPreviewCaches()
    if (this.sideMode !== undefined) {
      this.sideDrafts.set(this.sideMode.sideSessionId, text)
      this.setSeatSerializedInput(text)
      this.editorSeatHolder.notifyChanged()
      this.requestRender()
      return
    }
    const target = this.viewerMode
    if (target !== undefined && isViewerAccessInteractive(resolveViewerAccess(target.mode, target.access))) {
      this.subagentDrafts.set(target.childSessionId, text)
      this.setSeatSerializedInput(text)
      this.editorSeatHolder.notifyChanged()
      this.requestRender()
      return
    }
    if (target !== undefined) {
      this.mainDraftBeforeViewer = text
      return
    }
    // M9: write the CURRENT seat occupant (host default or plugin editor).
    this.setSeatSerializedInput(text)
    this.editorSeatHolder.notifyChanged()
    this.requestRender()
  }

  /**
   * PR2: the live submission attempt freezing this composer, or undefined.
   * Set by the application's `holdSubmission` and cleared by
   * `settleSubmission` — the renderer never invents one. While present the
   * editor document is read-only, a second submit is a no-op, and the ONLY
   * draft removal is the accepted settlement (the fork's undo-retiring
   * clear).
   */
  private submissionHold: { attemptId: string; text: string; remember: boolean } | undefined

  /**
   * PR2 — SubmissionComposerPort: freeze the composer for one attempt. The
   * document stays exactly as submitted; ordinary editing, paste/IME,
   * autocomplete and a repeated submit are consumed by the input ladder, and
   * the fork's submit gesture is disabled so no path (including a mouse
   * autocomplete submit) reaches `onMaySubmit`.
   */
  /** PR2/R5-1: the composer-port write probe — {@link draftWriteAdmitted}
   *  minus the hold (a settlement's own flush runs AFTER releasing it). */
  draftWriteAccepted(): boolean {
    return !this.disposed && !this.surfaceStopped
  }

  holdSubmission(attemptId: string): void {
    if (this.disposed || this.surfaceStopped || this.submissionHold !== undefined) return
    const text = this.getDraft()
    // The recall-eligibility fact belongs to the GESTURE time: at acceptance
    // the staged attachments are already consumed, so re-asking
    // `shouldRememberInput` then would wrongly accept a multimodal line.
    const remember = text.trim() !== '' && this.events.shouldRememberInput?.(text) !== false
    this.submissionHold = { attemptId, text, remember }
    this.editor.disableSubmit = true
    this.requestRender()
  }

  /**
   * PR2 — SubmissionComposerPort: end one attempt's hold. Only `'accepted'`
   * removes the committed draft (through the SAME undo-retiring clear a
   * normal submit uses) and lands its recall occurrence; the refusal and
   * unknown outcomes unlock the editor with the document intact.
   */
  settleSubmission(
    attemptId: string,
    result: 'accepted' | 'not-accepted' | 'unknown',
    officialRequestId?: string,
    hostAccepted = true,
  ): void {
    // A disposed surface never settles again. A STOPPED surface (a real
    // stop(), not the external editor's temporary suspension) still completes
    // the LOGICAL settlement — the hold is released and the submit input
    // re-enabled — because stop()/start() is a supported round trip on the
    // SAME instance and a stranded hold would keep the restarted editor
    // frozen forever. Only the PHYSICAL effects are withheld: a stopped
    // screen is never cleared or repainted, so the pre-acceptance document
    // stays as inert state exactly like the remote-teardown contract.
    if (this.disposed) return
    const hold = this.submissionHold
    if (hold === undefined || hold.attemptId !== attemptId) return
    this.submissionHold = undefined
    this.editor.disableSubmit = false
    // An external editor that is currently open belongs to a document whose
    // ownership just changed: its write-back must be discarded (F1).
    if (this.exclusiveTerminalInFlight) this.externalEditorStale = true
    if (this.surfaceStopped) {
      // RFL009: only the ACCEPTED commit is deferred to the restart (the
      // recall/history row AND the clear, applied exactly once at start());
      // a refusal keeps its retained draft as the live document across the
      // round trip.
      if (result === 'accepted') {
        if (hostAccepted) this.inputHistory.revokeMemoryRecallDirectory()
        // Feature History PR2-A: the process memory is a LOGICAL owner, not a
        // physical effect, so its row commits now, in the same accepted
        // stack as a live settlement. The deferred record then carries only
        // the CLEAR that must wait for the re-presented screen.
        if (hold.remember) this.inputHistory.rememberRootText(hold.text, officialRequestId)
        this.deferredAcceptedSettle = { text: hold.text, remember: hold.remember }
      }
      return
    }
    if (result === 'accepted') {
      if (hostAccepted) this.inputHistory.revokeMemoryRecallDirectory()
      // The accepted occurrence is what the editor's ↑ recall records. Order:
      // remember FIRST (the text is still available), then the clear.
      if (hold.remember) {
        if (this.inputHistory.hasMemoryRecall()) {
          // A root merge can REMOVE a previously projected Host row (the same
          // official rpcId). Rebuild the disposable editor mirror from the
          // authoritative root instead of independently unshifting the new
          // text, or ↑ would still consume the obsolete row.
          this.inputHistory.rememberRootText(hold.text, officialRequestId)
          this.inputHistory.restoreEditorRecall(false)
        }
      } else if (hostAccepted && this.inputHistory.hasMemoryRecall()) {
        this.inputHistory.restoreEditorRecall(true)
      }
      this.clearSubmittedDraft()
      this.resetEditorMode()
    }
    this.requestRender()
  }

  /** PR2: the composer document is frozen by a live submission attempt. */
  private composerHeld(): boolean {
    return this.submissionHold !== undefined
  }

  /**
   * PR2 (F1/F3): the ONE admission every production writer of the composer
   * document consults — the draft setters, the external editor's write-back,
   * the fullscreen preview-removal sink and the media intake. A live
   * submission attempt owns the document, and a disposed/stopped surface never
   * mutates it again. The external editor's TEMPORARY presentation suspension
   * is deliberately not part of this fence.
   */
  private draftWriteAdmitted(): boolean {
    return !this.disposed && !this.surfaceStopped && !this.composerHeld()
  }

  /**
   * PR2: the synchronous submit admission. Absent application wiring keeps
   * the pre-PR2 (renderer-clears-first) behavior.
   */
  private admitComposerGesture(text: string, request: ComposerSubmitRequest | 'steer'): 'held' | 'legacy' | 'refused' {
    const admit = this.events.beginComposerSubmission
    if (admit === undefined) return 'legacy'
    return admit(text, request)
  }

  /** The editor's current draft in its WIRE form (mode + body serialized
   * — the symmetric counterpart of {@link setDraft}, which decodes).
   * Callers that read, merge and restore drafts (the runner's restore
   * paths, the Alt+↑ recall-all action, the steer action) therefore never lose the
   * shell mode: a shell-mode draft reads back as `!pwd` and restores as
   * shell mode. In a continuable viewer the VISIBLE editor is the
   * authority — it is exactly what the user sees and submits: a
   * replacement editor's edits (through its own handleInput) never
   * mirror through the host's onChange, so the per-child slot may lag and
   * must never be submitted in the visible text's place. The slot
   * remains the CROSS-SESSION store (park on exit/switch, map-only stale
   * restores, re-entry seed); the visible text is the CURRENT-session
   * truth. A one-shot viewer returns the preserved main draft (already
   * the wire form). */
  mainDraft(): string {
    // The MAIN Session's draft. While an interactive viewer owns the visible
    // editor, `getDraft()` is the CHILD's draft and the main draft is the
    // parked slot this same owner keeps; the archive posture must not mistake
    // an empty child draft for an empty main A.
    return this.viewerMode === undefined && this.sideMode === undefined
      ? this.expandedSeatWireDraft()
      : (this.mainDraftBeforeViewer ?? '')
  }

  getDraft(): string {
    if (this.sideMode !== undefined) return this.expandedSeatWireDraft()
    const target = this.viewerMode
    if (target === undefined) return this.expandedSeatWireDraft()
    if (isViewerAccessInteractive(resolveViewerAccess(target.mode, target.access))) {
      return this.expandedSeatWireDraft()
    }
    return this.mainDraftBeforeViewer ?? ''
  }

  /** Every live draft this surface still owns (visible child/main editor, the
   *  preserved main draft while viewing, and every stashed child slot). The
   *  image store's live-draft classifier and attach-time pruning protect all
   *  of them equally. */
  getAllLiveDrafts(): readonly string[] {
    const visible = this.getDraft()
    const main = this.viewerMode !== undefined || this.sideMode !== undefined ? (this.mainDraftBeforeViewer ?? '') : ''
    const drafts = [visible, main, ...this.subagentDrafts.values(), ...this.sideDrafts.values()]
    return drafts.filter(draft => draft !== '')
  }

  /**
   * M6 host-owned draft submission (the semantic actions submit-draft /
   * queue-draft route through this, NOT a raw dispatch): mirrors the
   * editor's Enter-submit path exactly — history, notify clear and draft
   * clear — then fires the submit event with the request through the
   * runner. The plugin never touches the editor directly.
   * @param request - the request this submission was raised by (see
   *   {@link ComposerSubmitRequest}); the RUNNER resolves its delivery mode.
   */
  submitDraft(request: ComposerSubmitRequest = 'enter'): void {
    const gesture = request
    // Submission is an explicit intervening action even when the draft is
    // empty or a viewer guard rejects it.
    this.clearExitConfirmation()
    // PR2: the synchronous admission runs BEFORE any clear. `'held'` proves
    // the application already registered the attempt and started the
    // delivery — the composer keeps its document (the application settles it
    // on Host acceptance); `'refused'` consumes the gesture silently.
    const admission = this.admitComposerGesture(this.getDraft(), request)
    if (admission === 'held' || admission === 'refused') {
      // A fresh submission gesture supersedes any transient notice (the same
      // post-clear rule the legacy path applies a few lines below).
      this.clearNotify()
      this.requestRender()
      return
    }
    // P1-12: a finally-disposed surface never submits — a late plugin
    // callback (or a stale host dispatch) must not produce a real
    // session-side effect after teardown.
    if (this.disposed) return
    const target = this.viewerMode
    // getDraft returns the WIRE form (the symmetric counterpart of
    // setDraft), so no re-serialization happens here — the text is
    // already the `!` / `!!` prefixed form the protocol expects.
    const serialized = this.getDraft()
    // Emptiness is judged on the SERIALIZED wire form: a bare `!` / `!!`
    // shell mode has an empty BODY but a non-empty wire form, and must
    // reach the existing protocol like the literal prefix did before the
    // mode feature. An image-only draft is NOT empty either: the
    // placeholder expansion resolves it to real content blocks at
    // submission (plan §11.1).
    if (serialized.trim() === '' && this.events.isImageDraft?.() !== true) return
    // A pasted image path still being attached must not be delivered as text:
    // refuse BEFORE any clear/history/ack/writer and keep the live draft.
    if (this.blocksPastedPathDelivery(serialized)) return
    this.clearNotify()
    if (target !== undefined && isViewerAccessInteractive(resolveViewerAccess(target.mode, target.access))) {
      // A plugin action inside an interactive viewer submits to the SUBAGENT
      // through the ONE shared viewer submit path (never the parent).
      this.submitInteractiveViewerDraft(target, serialized, gesture)
      return
    }
    if (target !== undefined) {
      // One-shot viewer: submission is impossible (the input guard + the
      // placeholder keep it read-only); a defensive call keeps the main
      // draft intact and does NOT fire a parent submit.
      return
    }
    if (this.sideMode === undefined) this.rememberInput(serialized)
    // The SCOPED bridge: reserve the submitted images BEFORE the clear (which
    // retires the seat's undo history) and release after the synchronous
    // submit dispatch. The business owner takes its own submission pin inside
    // that dispatch; nothing here survives the call stack.
    const bridgeRelease = this.draftImagePreviewReserve?.(serialized)
    try {
      // Clear the draft through the SAME seam as the host Enter submit. A
      // Replacement Editor without it falls back to setText('') (which PUSHES
      // an undo snapshot); its seat exposes no preview `x`, so no image can
      // depend on a retired history there.
      this.clearSubmittedDraft()
      // Reset BEFORE the dispatch: a synchronous rejection restores the
      // serialized text (and with it the mode) through setEditorText.
      this.resetEditorMode()
      this.events.onSubmit(serialized, request)
      this.requestRender()
    } finally {
      bridgeRelease?.()
    }
  }

  /** Clear the current Composer draft through the host Editor's undo-retiring
   *  seam when present; a Replacement Editor without it falls back to setText
   *  (which PUSHES undo). */
  private clearSubmittedDraft(): void {
    this.pasteRanges.retireAll()
    this.pasteEditAnchor = undefined
    const editor = this.seatEditor()
    if (editor.clearDraftAfterSubmit !== undefined) editor.clearDraftAfterSubmit()
    else editor.setText('')
    this.pasteRanges.reset(this.seatEditor().getText())
    this.editorSeatHolder.notifyChanged()
  }

  /**
   * Headless-test hook: current managed-overlay graph sizes. `handles` is the
   * live logical node count, `dependents` the number of suppression edges and
   * `suspended` the directly suspended roots under the active blocking seat
   * owner. The LOGICAL graph survives a fullscreen swap (only the physical
   * projections are rebound), so it is not cleared by the screen teardown.
   */
  overlayGraphState(): { handles: number; dependents: number; suspended: number } {
    return {
      handles: this.overlayBroker.graphState().handles,
      dependents: this.overlayBroker.graphState().dependents,
      suspended: this.overlayBroker.graphState().suspended,
    }
  }

  /** Headless-test hook: assert the managed-overlay forest invariants (one
   * suppressor per node, no cycles, no closed node retained). Throws on a
   * violation. */
  assertOverlayForestForTest(): void {
    this.overlayBroker.assertForest()
  }

  /**
   * Rebuild the persistent dock strip above the todo panel: the todo summary
   * as a single dim info line, only while non-empty. No border rule — a full
   * ─ line here visually collides with the editor's own full-width border
   * (user feedback); the summary reads as an info line, and only the
   * EXPANDED todo panel (Ctrl+T) carries a panel border. Background-task and
   * subagent details live in the footer badge and the footer ↓ browser ONLY
   * — every fact has exactly one home.
   */
  private renderDock(): void {
    const timelineLine = this.dockOverlays.timelineDockLine(this.terminal.columns)
    if (timelineLine !== '') {
      this.extensionHost?.setDockMaxRows(1)
      const extensionDock = this.extensionHost?.dockText() ?? ''
      this.dock.setText(extensionDock === '' ? timelineLine : `${timelineLine}\n${extensionDock}`)
      this.requestRender()
      return
    }
    // While the todo panel is expanded the summary would sit directly on
    // top of the full list it summarizes — drop it so the panel's own
    // border rule is the single boundary.
    const extensionDock = this.extensionHost?.dockText() ?? ''
    const summary = this.todoSummaryText()
    // The fallback paints the summary directly at the terminal sink, so THIS
    // row is its width owner; the extension path is already budgeted by
    // DockItemOutlet at the current surface width.
    const hostLine = summary === ''
      ? ''
      : color.textDim(truncateToWidth(`☑  ${summary}`, this.terminal.columns, '…'))
    // The dock strip is ONE summary row zone (label + at most one detail
    // line): host-owned row budget (plan §19).
    this.extensionHost?.setDockMaxRows(2)
    // With an extension host the FIRST-PARTY builtin dock item renders the
    // todo summary through the public slot API (P1-5); the host renders it
    // directly only when no host is attached (fallback, not a competing
    // registration).
    if (this.extensionHost !== undefined) {
      this.dock.setText(extensionDock)
      this.requestRender()
      return
    }
    this.dock.setText(hostLine)
    this.requestRender()
  }

  /** Rebuild the goal line: `goal ● <objective>` while a goal is set, hidden
   * otherwise (display-only — no verbs yet). The domain keeps the objective
   * whole; the ONE width-aware truncation happens here at the terminal sink,
   * against the goal row's real cell budget (the full terminal width — the
   * goal line is dock chrome, not transcript content, so no transcript
   * gutter applies). */
  private renderGoalLine(): void {
    const goal = this.displayGoal()
    if (goal === undefined || goal === '') {
      this.goalLine.setText('')
      this.requestRender()
      return
    }
    const single = sanitizedPhysicalLine(goal)
    const line = truncateToWidth(single, this.terminal.columns, '…')
    this.goalLine.setText(color.primary(line))
    this.requestRender()
  }

  /**
   * Rebuild the M4 widget zones around the editor seat on the ACTIVE
   * physical root. The host owns the row budget (plan §19 — minimum editor
   * usability always wins): the above zone gets a fixed budget, the below
   * zone the rows between the seat and the footer. An empty zone renders
   * NOTHING (the fork's emptied-pane quirk means an empty Text would keep
   * its old rows — the outlet text is rewrittten wholesale on every refresh,
   * and an empty text hides the zone).
   *
   * PR-D: the zones are mounted on BOTH roots. The REGULAR document is a
   * flowing surface, so its grants stay the historical ones. The FULLSCREEN
   * root is a fixed-height pinned stack whose chrome can clip the editor or
   * the footer, so there the zones are the LOWEST-priority pinned
   * decoration: their grant is bounded by the space left after the
   * protected pinned chrome, the full supported footer capacity and one
   * transcript row, and it may fall to ZERO. The physical grant is derived
   * here and nowhere else — the footer keeps its own composer budget
   * function.
   */
  private renderWidgets(): void {
    const host = this.extensionHost
    if (host === undefined) {
      this.lastWidgetBudgetChromeRows = undefined
      this.widgetsAbove.setText('')
      this.widgetsBelow.setText('')
      this.requestRender()
      return
    }
    const rows = Math.max(1, this.terminal.rows)
    const belowMax = Math.max(1, Math.min(3, Math.max(1, Math.floor(rows / 4))))
    let aboveGrant = 3
    let belowGrant = belowMax
    if (this.fullscreen !== undefined) {
      const width = Math.max(1, this.terminal.columns)
      // The protected pinned chrome is EXACTLY the set
      // footerPhysicalLineBudget() measures for the same root, minus the
      // widget zones themselves (they are what this budget decides). The
      // composer preview is higher-priority pinned chrome, so its painted
      // height is reserved before a widget row is admitted.
      const fixed = this.protectedChromeRows(width) + this.draftImagePreview.render(width).length
      // Reserve the FULL supported footer capacity plus the one-row
      // transcript minimum before admitting a widget row (plan §3.1). The
      // reservation is deliberately conservative: the composer still renders
      // only its actual demand, so an unused reservation simply stays with
      // the transcript.
      const widgetRoom = Math.max(0, rows - fixed - FOOTER_MAX_PHYSICAL_LINES - 1)
      if (widgetRoom === 0) {
        aboveGrant = 0
        belowGrant = 0
      } else {
        // Two-pass projection (plan §3.2): ask the REAL outlet for its
        // bounded maximum, measure the PHYSICAL rows it would paint, then
        // grant only that demand — above first, so a below-only widget still
        // uses scarce room. `hasWidgets*()` is a visible-text predicate and
        // is false at a previous ZERO grant: it must never be used to
        // discover prospective demand (that would strand a hidden widget
        // after a resize).
        const widgetRows = (text: string): number => (text === '' ? 0 : text.split('\n').length)
        host.setWidgetRowsAbove(3)
        host.setWidgetRowsBelow(belowMax)
        const aboveDemand = widgetRows(host.widgetsAboveText())
        const belowDemand = widgetRows(host.widgetsBelowText())
        aboveGrant = Math.min(3, aboveDemand, widgetRoom)
        belowGrant = Math.min(belowMax, belowDemand, Math.max(0, widgetRoom - aboveGrant))
      }
      // Latch the chrome height this grant was derived from: the geometry
      // sync re-derives the zones when the LIVE measured height differs.
      this.lastWidgetBudgetChromeRows = fixed
    } else {
      this.lastWidgetBudgetChromeRows = undefined
    }
    // Issue the FINAL grants through the same setters and project the FINAL
    // outlet text (a no-op refresh when the preview grant already matched).
    host.setWidgetRowsAbove(aboveGrant)
    host.setWidgetRowsBelow(belowGrant)
    this.widgetsAbove.setText(host.widgetsAboveText())
    this.widgetsBelow.setText(host.widgetsBelowText())
    this.requestRender()
  }

  /** The measured pinned chrome rows the FULLSCREEN widget grant is derived
   * from: the header, viewer subject bar, dock, todo panel, goal line, queue
   * pane, busy indicator and the editor seat — EXACTLY the protected set the
   * fullscreen footer budget measures, minus the widget zones themselves
   * (they are what this budget decides). One source of truth shared by
   * `renderWidgets()` and the live geometry sync, so the two can never
   * drift. Cheap: every component renders from its own per-width cache. */
  private protectedChromeRows(width: number): number {
    let used = 0
    for (const chrome of [this.header, this.viewerSubjectBar, this.worktreeDock, this.dock, this.todoPanel, this.goalLine, this.queuePane, this.working, this.editorSeat]) {
      used += chrome.render(width).length
    }
    return used
  }

  /**
   * The EXPANDED composer draft the preview projects (image UX PR1). This is
   * the same text submission expands (`getDraft()`), so occurrence count and
   * identity can never disagree with what would be sent. Large-paste markers
   * are expanded here; the raw body is kept separately for safe occurrence
   * removal. A read-only subagent viewer hides the preview; an interactive
   * viewer previews its child draft. The cache is keyed by raw body + visible
   * mode.
   */
  private draftPreviewText(): string {
    if (this.viewerMode !== undefined
      && !isViewerAccessInteractive(resolveViewerAccess(this.viewerMode.mode, this.viewerMode.access))) return ''
    const editor = this.seatEditor()
    const raw = editor.getText()
    const mode = this.seatInputMode()
    const cached = this.draftPreviewTextCache
    if (cached !== undefined && cached.raw === raw && cached.mode === mode) return cached.text
    const hasPasteMarker = raw.includes('[paste #')
    const text = hasPasteMarker ? this.getDraft() : this.serializeSeatDraft(raw)
    this.draftPreviewTextCache = { raw, mode, text, hasPasteMarker }
    return text
  }

  /** The REAL expanded draft the store classifies ACTIVE vs retention-only
   *  against. Unlike the preview projection it stays defined while a viewer
   *  covers the composer: both the child draft and the preserved main draft
   *  can return to the composer, so either one's images are live. */
  private draftImageLiveText(): string {
    return this.getAllLiveDrafts().join('\n')
  }

  /** Occurrences of the exact expanded preview text (cached per text). */
  private draftPreviewOccurrencesFor(text: string): readonly DraftImageOccurrence[] {
    const source = this.draftImagePreviewSource
    if (source === undefined) return []
    const cached = this.draftPreviewOccurrenceCache
    if (cached !== undefined && cached.text === text) return cached.occurrences
    const occurrences = selectDraftImageOccurrences(text, source)
    this.draftPreviewOccurrenceCache = { text, occurrences }
    return occurrences
  }

  /**
   * Whether the previewed (LAST) occurrence can be removed from the raw
   * editor text. With no paste marker every occurrence is visible. With a
   * paste marker:
   * - raw/expanded counts per image id being equal proves no hidden
   *   occurrence of that id (all visible);
   * - when the counts differ, ONLY the previewed last occurrence can still be
   *   proven visible by the suffix test below. The previewed last is the last
   *   occurrence of its id; if the raw text after the raw LAST occurrence of
   *   that id is a marker-free literal identical to the expanded suffix after
   *   the previewed occurrence, no hidden content can follow it, so it maps
   *   safely to the raw last occurrence. This is the same-id hidden-before-
   *   visible-last case. A hidden LAST occurrence has the paste marker after
   *   the raw last, so the suffix contains `[paste #` and the control is
   *   suppressed.
   */
  private draftPreviewRemovalDecision(): {
    imageId: number
    startOffset: number
    endOffset: number
    canRemove: boolean
    lastVisible: boolean
  } | undefined {
    const cache = this.draftPreviewTextCache
    if (cache === undefined) return undefined
    if (!cache.hasPasteMarker) {
      return { imageId: -1, startOffset: -1, endOffset: -1, canRemove: true, lastVisible: false }
    }
    const cached = this.draftPreviewRemovalCache
    if (cached !== undefined && cached.raw === cache.raw && cached.expanded === cache.text) {
      return {
        imageId: cached.imageId,
        startOffset: cached.startOffset,
        endOffset: cached.endOffset,
        canRemove: cached.canRemove,
        lastVisible: cached.lastVisible,
      }
    }
    const source = this.draftImagePreviewSource
    if (source === undefined) return undefined
    const expandedOccurrences = this.draftPreviewOccurrencesFor(cache.text)
    const last = expandedOccurrences[expandedOccurrences.length - 1]
    if (last === undefined) return undefined
    const rawOccurrences = selectDraftImageOccurrences(cache.raw, source)
    const rawOfImage = rawOccurrences.filter(candidate => candidate.image.id === last.image.id)
    const expandedOfImage = expandedOccurrences.filter(candidate => candidate.image.id === last.image.id)
    const decision = {
      imageId: last.image.id,
      startOffset: last.startOffset,
      endOffset: last.endOffset,
      canRemove: false,
      lastVisible: false,
    }
    if (rawOfImage.length === expandedOfImage.length) {
      decision.canRemove = true
    } else if (rawOfImage.length > 0) {
      const rawLast = rawOfImage[rawOfImage.length - 1]!
      const rawSuffix = cache.raw.slice(rawLast.endOffset)
      const expandedSuffix = cache.text.slice(last.endOffset)
      if (!rawSuffix.includes('[paste #') && rawSuffix === expandedSuffix) {
        decision.canRemove = true
        decision.lastVisible = true
      }
    }
    this.draftPreviewRemovalCache = { raw: cache.raw, expanded: cache.text, ...decision }
    return decision
  }

  /** Whether the component's previewed occurrence has a removal control. */
  private draftPreviewCanRemove(occurrence: DraftImageOccurrence): boolean {
    // A removal is only safe when the current seat can (a) record it as a real
    // undoable edit — the following Undo must restore exactly this occurrence —
    // and (b) retire the Editor's undo snapshots when the bounded retention
    // budget evicts the image. The host Editor exposes both seams; a plugin
    // Replacement Editor exposes neither (preview stays display-only).
    // PR2/F3: a held Composer never offers a draft mutation control.
    if (!this.draftWriteAdmitted()) return false
    const seat = this.seatEditor()
    if (seat.retireDraftImageFromUndo === undefined || seat.replaceTextUndoable === undefined) return false
    const decision = this.draftPreviewRemovalDecision()
    if (decision === undefined) return false
    if (decision.imageId === -1) return true
    return decision.canRemove
      && decision.imageId === occurrence.image.id
      && decision.startOffset === occurrence.startOffset
      && decision.endOffset === occurrence.endOffset
  }

  /**
   * The composer preview band's row grant for one frame (image UX PR1).
   *
   * One card needs four rows (identity + up to three image rows); a one-to-
   * three-row grant degrades to the one-line summary. The grant is derived
   * from the SAME unified layout budget as the pinned chrome: terminal rows
   * minus the current protected chrome/editor plus a bounded reservation for
   * the widget zones and the full footer capacity, minus one transcript row.
   * The bounded reservation avoids a preview↔widget/footer feedback cycle; it
   * may under-grant, never overflow. No stale cached height is read.
   */
  private draftImagePreviewMaxRows(width: number): number {
    const source = this.draftImagePreviewSource
    if (source === undefined || this.disposed) return 0
    if (this.viewerMode !== undefined
      && !isViewerAccessInteractive(resolveViewerAccess(this.viewerMode.mode, this.viewerMode.access))) return 0
    // No staged image can be referenced: never expand a large paste on the
    // typing/render hot path just to discover an empty band.
    if (source.values().length === 0) return 0
    const text = this.draftPreviewText()
    if (this.draftPreviewOccurrencesFor(text).length === 0) return 0
    const safeWidth = Math.max(1, Math.floor(width))
    const rows = Math.max(1, Math.floor(this.terminal.rows))
    const widgetAboveMax = 3
    const widgetBelowMax = Math.max(1, Math.min(3, Math.max(1, Math.floor(rows / 4))))
    const used = this.protectedChromeRows(safeWidth) + widgetAboveMax + widgetBelowMax + FOOTER_MAX_PHYSICAL_LINES
    const room = rows - used - 1
    if (room <= 0) return 0
    if (safeWidth < DRAFT_PREVIEW_COMPACT_WIDTH) return 1
    return room >= DRAFT_PREVIEW_MAX_ROWS ? DRAFT_PREVIEW_MAX_ROWS : 1
  }

  /**
   * Remove the previewed occurrence from the RAW editor text (the fullscreen
   * composer preview `x`). The previewed expanded occurrence is mapped back
   * to its raw occurrence by the SAME image id's occurrence rank; when the
   * previewed last occurrence is proven visible after a hidden same-id
   * occurrence, it maps to the raw LAST occurrence instead. Only occurrences
   * approved by {@link draftPreviewRemovalDecision} have a control. One
   * adjacent separator space is removed, the cursor is shifted, paste
   * markers/mode are preserved via `setTextAndCursor`. The removed draft is
   * NOT pruned here: the store keeps it exactly while the host editor's real
   * undo snapshots can still restore the canonical placeholder, and the
   * ordinary attach/submit cleanup honors that leased draft.
   */
  private removeDraftPreviewOccurrence(hit: DraftPreviewRemoveHit): void {
    // PR2/F3: the LAST authority of the preview `×` — a press armed BEFORE the
    // hold must not delete from the document after it. The paint-side and
    // press-side gates make the control non-operable; this check closes the
    // stale-gesture window (press → hold → release).
    if (!this.draftWriteAdmitted()) return
    if (this.viewerMode !== undefined
      && !isViewerAccessInteractive(resolveViewerAccess(this.viewerMode.mode, this.viewerMode.access))) return
    if (this.activeQuestions !== undefined || this.approvals.isActive()) return
    const source = this.draftImagePreviewSource
    if (source === undefined) return
    this.clearExitConfirmation()
    const editor = this.seatEditor()
    const raw = editor.getText()
    const expanded = this.draftPreviewText()
    if (expanded !== hit.draftText) return
    const decision = this.draftPreviewRemovalDecision()
    if (decision === undefined) return
    if (decision.imageId !== -1) {
      if (!decision.canRemove
        || decision.imageId !== hit.imageId
        || decision.startOffset !== hit.startOffset
        || decision.endOffset !== hit.endOffset) return
    }
    const expandedOccurrences = this.draftPreviewOccurrencesFor(expanded)
    const hitIndex = expandedOccurrences.findIndex(candidate =>
      candidate.image.id === hit.imageId
      && candidate.startOffset === hit.startOffset
      && candidate.endOffset === hit.endOffset)
    if (hitIndex === -1) return
    let imageOrdinal = 0
    for (let index = 0; index < hitIndex; index += 1) {
      if (expandedOccurrences[index]!.image.id === hit.imageId) imageOrdinal += 1
    }
    const rawOfImage = selectDraftImageOccurrences(raw, source)
      .filter(candidate => candidate.image.id === hit.imageId)
    const occurrence = decision.lastVisible
      ? rawOfImage[rawOfImage.length - 1]
      : rawOfImage[imageOrdinal]
    if (occurrence === undefined) return
    let start = occurrence.startOffset
    let end = occurrence.endOffset
    if (raw[end] === ' ') end += 1
    else if (start > 0 && raw[start - 1] === ' ') start -= 1
    const cursor = editor.getCursor?.() ?? raw.length
    const next = raw.slice(0, start) + raw.slice(end)
    const removed = end - start
    const nextCursor = cursor <= start ? cursor : cursor >= end ? cursor - removed : start
    // A REAL undoable edit: push the pre-removal snapshot (so the following
    // Undo restores exactly this one occurrence), install the text/cursor
    // while preserving surviving paste entries, and fire onChange. The host
    // onChange converges the Store's undo leases for the removed image.
    if (editor.replaceTextUndoable === undefined) return
    editor.replaceTextUndoable(next, nextCursor)
    if (this.sideMode !== undefined) {
      this.sideDrafts.set(this.sideMode.sideSessionId, this.expandedSeatWireDraft())
    } else if (this.viewerMode !== undefined
      && isViewerAccessInteractive(resolveViewerAccess(this.viewerMode.mode, this.viewerMode.access))) {
      this.subagentDrafts.set(this.viewerMode.childSessionId, this.expandedSeatWireDraft())
    }
    this.invalidateDraftPreviewCaches()
    // The fork withholds onCellClick when a second press at the same cell
    // falls inside its 500 ms multi-click window (a double-click/word-select
    // gesture). A successful removal must leave the next x as a fresh click.
    this.fullscreen?.resetTextSelection()
    this.requestRender()
  }

  /** Dispose backstop: the surface releases the host Editor's undo leases so
   *  a re-created surface can never act on a retired editor's history. The
   *  Store owns every lease record and its own teardown. */
  private releaseDraftPreviewUndoLeases(): void {
    this.draftImagePreviewUndo?.releaseUndoForOwner(this.editor)
  }

  /** Invalidate the expanded-text/occurrence/removal caches at every
   * editor-ownership or explicit draft-restore boundary. */
  private invalidateDraftPreviewCaches(): void {
    this.draftPreviewTextCache = undefined
    this.draftPreviewOccurrenceCache = undefined
    this.draftPreviewRemovalCache = undefined
  }

  /** PR-D (review F1): re-derive the fullscreen widget zones when the LIVE
   * protected pinned chrome height differs from the one the current grant
   * was derived from. The chrome height changes WITHOUT a terminal resize —
   * a multi-line draft, an expanded Todo panel, a dock summary, queue rows
   * or the busy indicator — and the widget rows are the lowest-priority
   * pinned decoration: a grant derived from a shorter chrome would push the
   * footer (and the transcript) out of the viewport.
   *
   * Narrow by construction: one integer compare on the steady state, and a
   * scroll frame cannot change any chrome row, so this never re-budgets on
   * scroll. It is driven by the two places that own the live chrome: the
   * editor's own onChange (the live draft height, which never reaches
   * TuiApp.requestRender) and the geometry sync (every app-driven chrome
   * render ends in a render request). */
  private syncLiveWidgetBudget(): void {
    if (this.fullscreen === undefined || this.extensionHost === undefined) return
    const width = Math.max(1, this.terminal.columns)
    const chromeRows = this.protectedChromeRows(width) + this.draftImagePreview.render(width).length
    if (chromeRows === this.lastWidgetBudgetChromeRows) return
    this.renderWidgets()
  }

  /** Footer density presets: full keeps the stats line, compact drops it. */
  private footerPreset: 'full' | 'compact' = 'full'
  /** M2: the active custom layout (undefined = the builtin preset
   * layouts). */
  private customFooterLayout: FooterLayoutV1 | undefined
  /** M5: the command surface's sanitized rows (undefined = the native
   * composer surface). The command owns the Status Surface; a transient
   * Host instruction replaces its last visible row. */
  private commandRows: string[] | undefined

  /** Set the footer density preset and repaint. Switching the preset
   * means the user selected a BUILTIN layout: any active custom layout
   * is cleared (the composer renders the preset layout). */
  setFooterPreset(preset: 'full' | 'compact'): void {
    this.footerPreset = preset
    this.customFooterLayout = undefined
    // Extension footer segments honor the density preset (F-18): low-
    // importance segments drop in compact mode.
    this.extensionHost?.setFooterCompact(preset === 'compact')
    this.renderFooter()
  }

  /** Whether the footer currently uses the compact preset. */
  getFooterPreset(): 'full' | 'compact' {
    return this.footerPreset
  }

  /** M2: set the active custom layout (undefined restores the builtin
   * preset layouts). The layout is used as-is — the runner validates
   * persisted configs before calling. */
  setFooterLayout(layout: FooterLayoutV1 | undefined): void {
    this.customFooterLayout = layout
    this.renderFooter()
  }

  /** M2: the effective footer mode ('default'/'compact'/'custom'). */
  getFooterMode(): 'default' | 'compact' | 'custom' {
    return this.customFooterLayout !== undefined ? 'custom' : this.footerPreset === 'compact' ? 'compact' : 'default'
  }

  /** M2: the active custom layout, when one is set. */
  getFooterLayout(): FooterLayoutV1 | undefined {
    return this.customFooterLayout
  }

  /** M3: the layout the CONFIGURATOR edits: the custom layout when set,
   * else the builtin preset for the active mode. Deliberately NOT the
   * viewer counterpart the composer renders while a child is displayed
   * (viewer UX plan §4.4): the builtin viewer layout is presentation-only
   * and must never become the baseline a user saves, nor retarget the
   * per-item command runners across a viewer transition. */
  getEffectiveFooterLayout(): FooterLayoutV1 {
    return this.customFooterLayout ?? layoutForPreset(this.footerPreset)
  }

  /** M3: the composer's item registry (the configurator lists the same
   * catalog the preview composes). */
  getFooterItemRegistry(): FooterItemRegistry {
    return this.footerItemRegistry
  }

  /** PR C: replace the user-owned custom definition catalog. Invalid or
   * duplicate entries are skipped and the returned count lets the runner
   * issue one fail-soft diagnostic without blocking startup. */
  setFooterCustomItems(input: unknown): number {
    const invalidCount = this.footerCustomItems.replace(input)
    this.renderFooter()
    return invalidCount
  }

  /** PR D: commit one command item's cached value (undefined clears it) and
   * repaint the footer. The runtime's ONLY repaint trigger is this cache
   * change — no snapshot rebuild, no layout rewrite, no settings write. */
  setFooterCommandItemValue(id: string, value: string | undefined): void {
    if (value === undefined) this.footerCommandItemValues.delete(id)
    else this.footerCommandItemValues.set(id, value)
    this.renderFooter()
  }

  /** PR D: the synchronous cache read (the catalog's value source). */
  getFooterCommandItemValue(id: string): string | undefined {
    return this.footerCommandItemValues.get(id)
  }

  /** PR C: detached custom definitions for an unsaved configurator draft or
   * a settings write. */
  getFooterCustomItems(): import('./domain/footer/custom-items.ts').FooterCustomItemSettings[] {
    return this.footerCustomItems.snapshot()
  }

  /** M5: set the command surface's sanitized rows (undefined restores the
   * native composer surface). The rows are already sanitized + capped by
   * the runner; a transient Host instruction replaces the last visible
   * row. */
  setFooterCommandRows(rows: string[] | undefined): void {
    this.commandRows = rows
    this.renderFooter()
  }

  /**
   * TS5 §13.4: the narrow footer-command capabilities the application settings
   * owner drives. Each maps 1:1 onto the existing footer-command operation, so
   * the TUI keeps the sole ownership of the runner resources while the
   * application keeps the trust decision and the apply ordering.
   */
  applyFooterCommandConfig(config: FooterCommandConfig, signal: AbortSignal): void {
    this.footerRuntime.armCommand(config, signal)
  }

  /** Disable the whole-footer command surface (the native layout applies). */
  disableFooterCommand(): void {
    this.footerRuntime.disableCommand()
  }

  /** Reconcile the per-item command runners with the USER-layer trusted
   *  definitions and the authorized activation ids. */
  syncFooterCommandItems(
    trustedCommands: readonly FooterCustomCommandItemSettings[],
    authorizedIds: ReadonlySet<string>,
    signal: AbortSignal,
  ): void {
    this.footerRuntime.syncCommandItems(trustedCommands, authorizedIds, signal)
  }

  /** Suspend every per-item command runner (the whole-footer surface covers
   *  the native items). */
  suspendFooterCommandItems(): void {
    this.footerRuntime.suspendCommandItems()
  }

  /** Refresh the armed whole-footer command runner (terminal resize). */
  requestFooterCommandRefresh(): void {
    this.footerRuntime.requestRefresh()
  }

  /** Release every footer-command resource (idempotent). */
  disposeFooterCommand(): void {
    this.footerRuntime.dispose()
  }

  /** M5: the live terminal width (the command runner's geometry input). */
  getTerminalWidth(): number {
    return Math.max(1, this.terminal.columns)
  }

  /** M5: the live terminal height (the command runner's geometry input). */
  getTerminalHeight(): number {
    return Math.max(1, this.terminal.rows)
  }

  /** The layout the composer renders: the custom layout when set, else
   * the builtin preset layout — selecting the builtin VIEWER counterpart
   * while the COMMITTED display subject is a viewed child (viewer UX plan
   * §4.4). This is a presentation-layout choice over the same snapshot, not
   * a second status owner; a custom layout and the command surface keep
   * their existing semantics. */
  private currentFooterLayout(): FooterLayoutV1 {
    if (this.customFooterLayout !== undefined) return this.customFooterLayout
    const subject = this.statusStore.snapshot().view.subject
    const viewing = subject.kind === 'subagent' || subject.kind === 'side'
    return layoutForPreset(this.footerPreset, viewing)
  }

  /** Render the complete Footer surface for one task-browser context. Used
   *  both for the committed paint and the read-only `↓ view` candidate-height
   *  preflight; the latter never mutates `this.footer`. The returned hits
   *  are read-only presentation geometry — business availability is checked
   *  again on release, never inferred from a painted badge. */
  private composeFooterProjection(width: number, taskBrowserAvailable: boolean): FooterPaintProjection {
    // A pending leader sequence is a transient Host instruction: it
    // replaces the last existing layout row for its lifetime, so the
    // Footer height never changes.
    const leader = this.keybindings.leaderMachine()
    const instruction = resolveFooterInstruction({
      exitConfirmKeyLabel: this.exitConfirmTrigger?.label,
      suppressExitConfirm: this.viewerMode !== undefined,
      leaderHint: leader !== undefined && leader.pending ? leaderHint(leader) : undefined,
      suppressLeaderHint: this.viewerMode !== undefined
        && !isViewerAccessInteractive(resolveViewerAccess(this.viewerMode.mode, this.viewerMode.access)),
    })
    if (this.commandRows !== undefined) {
      // M5: the command surface owns the Status Surface; the Host
      // instruction replaces its last visible command row for the
      // instruction's lifetime. Command rows never publish a first-party
      // footer hit (even when their text mimics a badge).
      return {
        text: mergeCommandSurface(this.commandRows, instruction, width, this.footerPhysicalLineBudget()),
        hits: [],
      }
    }
    return this.footerComposer.compose({
      snapshot: this.statusStore.snapshot(),
      layout: this.currentFooterLayout(),
      width,
      context: {
        taskBrowserAvailable,
        extensionFooterText: this.extensionHost?.footerText() ?? '',
      },
      instruction,
      physicalLineBudget: this.footerPhysicalLineBudget(),
    })
  }

  /** The Task Quick candidate-height preflight reads the TEXT only: it must
   *  never install a projection or disturb the painted frame's hit map. */
  private composeFooterText(width: number, taskBrowserAvailable: boolean): string {
    return this.composeFooterProjection(width, taskBrowserAvailable).text
  }

  /** Commit the newly composed footer for the NEXT frame commit. The
   *  revision advances only when the text, a hit, or the subject kind
   *  actually changes, so an unrelated repaint does not invalidate a click
   *  that began on the same painted footer. */
  private commitFooterPendingProjection(projection: FooterPaintProjection): void {
    const subjectKind = this.statusStore.snapshot().view.subject.kind
    const key = `${subjectKind}\u0000${projection.text}\u0000${
      projection.hits.map(hit => `${hit.id}:${hit.placement}:${hit.row}:${hit.startCol}:${hit.endCol}`).join('|')}`
    if (key !== this.footerProjectionKey) {
      this.footerProjectionKey = key
      this.footerProjectionRevision += 1
    }
    this.footerPendingProjection = {
      revision: this.footerProjectionRevision,
      subjectKind,
      projection,
    }
  }

  /** Commit the current Footer composition and refresh the painted editor
   *  boundary baseline used to avoid unrelated navigation recomposes. */
  private renderFooter(boundary?: { physicalWidth: number; onLastVisualLine: boolean }): void {
    // A synchronous geometry recompose can beat the queued X063/layout turn.
    // Consume its latest fact here so that compose also satisfies that refresh
    // instead of immediately paying a second Footer composition.
    if (this.quickHintComposeScheduled) {
      boundary = this.quickHintComposeBoundary ?? boundary
      this.quickHintComposeBoundary = undefined
    }
    const width = Math.max(1, this.terminal.columns)
    // Any Footer recompose may reflect a new layout, snapshot or extension
    // segment; the candidate grant must be measured from these live inputs.
    this.taskQuickGrantCacheTick = -1
    const canAdmitDownHint = this.keybindings.keysFor('app.tasks.open').includes('down')
      && this.quickDownOwnerEligible()
    const renderedLayout = this.quickHintCurrentEditorLayout
    // X063 event facts and the Editor's last rendered layout are both O(1).
    // A width mismatch stays fail-closed until Editor.render publishes that
    // width; it must never trigger a raw wrap-map rebuild in ordinary input.
    const onLastVisualLine = boundary?.physicalWidth === width
      ? boundary.onLastVisualLine
      : canAdmitDownHint
        ? renderedLayout?.physicalWidth === width ? renderedLayout.onLastVisualLine : false
        : undefined
    this.footerCompositionInProgress = true
    let projection: FooterPaintProjection
    try {
      projection = this.composeFooterProjection(width, this.taskBrowserAvailable(onLastVisualLine))
    } finally {
      this.footerCompositionInProgress = false
    }
    this.footer.setText(projection.text)
    this.commitFooterPendingProjection(projection)
    this.taskQuickPaintedBoundary = onLastVisualLine
    const latestLayout = this.quickHintCurrentEditorLayout
    const latestOwnerEligible = this.keybindings.keysFor('app.tasks.open').includes('down')
      && this.quickDownOwnerEligible()
    if (latestLayout?.physicalWidth === width) {
      this.quickHintLastEditorLayout = { ...latestLayout, downHintOwnerEligible: latestOwnerEligible }
    }
    if (latestLayout?.physicalWidth === width
      && ((latestOwnerEligible !== canAdmitDownHint)
        || (latestOwnerEligible && latestLayout.onLastVisualLine !== onLastVisualLine))) {
      this.scheduleQuickHintCompose({
        physicalWidth: latestLayout.physicalWidth,
        onLastVisualLine: latestLayout.onLastVisualLine,
      })
    }
    this.requestRender()
  }

  /** The SURFACE-owned footer physical-line budget (plan 2026-08-31 §6.1
   * / PR #57 review — host-owned by design: the composer never knows
   * about header/editor/dock/todo/working/widgets/fullscreen):
   *
   * - the composer's hard capacity is FOOTER_MAX_PHYSICAL_LINES (4);
   * - the effective budget is min(capacity, currently-available footer
   *   rows) — terminal height minus every pinned (`shrink: 0`) chrome row
   *   the ACTIVE surface lays above the footer. The transcript /
   *   ScrollView is the shrinkable region and is deliberately NOT
   *   subtracted (it shrinks to zero first);
   * - measuring via each component's own `render(width)` is the SAME
   *   pattern the mouse hit-map uses, so the measurement always matches
   *   what the layout actually paints;
   * - the REGULAR surface is a flowing document (overflow enters the
   *   terminal scrollback; the footer is never viewport-clipped there), so
   *   it always grants the FULL capacity and only fullscreen's pinned chrome
   *   rows are measured — on fullscreen the widget zones are pinned rows
   *   above the footer and are measured here too (PR-D);
   * - the command surface consumes the same effective total through
   *   mergeCommandSurface (its visible rows are capped first, then the
   *   Host instruction replaces the last one — no extra row).
   *
   * Floored at 0: when the pinned chrome alone already fills the
   * viewport the granted budget is ZERO and the footer renders nothing
   * at all — including the Host instruction (no footer line could avoid
   * the clip, and painting one would exceed the granted budget). */
  private footerPhysicalLineBudget(): FooterPhysicalLineBudget {
    const width = Math.max(1, this.terminal.columns)
    const height = Math.max(1, this.terminal.rows)
    // ONLY the fullscreen surface is a fixed-height VStack with pinned
    // (shrink: 0) chrome rows around a shrinkable ScrollView — that is
    // the layout that can clip the footer's own bottom rows, so only it
    // gets a dynamically shrunk budget: terminal height minus every
    // pinned chrome row ABOVE the footer. The widget zones are mounted on
    // BOTH roots (PR-D): on fullscreen they are pinned rows directly above
    // this budget's consumer and MUST be measured here, or a granted
    // widget row would silently eat into the footer's capacity.
    //
    // The REGULAR surface is a flowing document (sequential Container):
    // overflow pushes into the terminal scrollback and the footer stays
    // visible at the bottom — it is never viewport-clipped, so shrinking
    // its budget would only destroy information. It always receives the
    // full hard capacity.
    if (this.fullscreen === undefined) {
      return { perRow: FOOTER_MAX_PHYSICAL_LINES_PER_ROW, total: FOOTER_MAX_PHYSICAL_LINES }
    }
    let used = 0
    for (const chrome of [this.header, this.viewerSubjectBar, this.worktreeDock, this.dock, this.todoPanel, this.goalLine, this.queuePane, this.working, this.widgetsAbove, this.draftImagePreview, this.editorSeat, this.widgetsBelow]) {
      used += chrome.render(width).length
    }
    return {
      perRow: FOOTER_MAX_PHYSICAL_LINES_PER_ROW,
      total: Math.min(FOOTER_MAX_PHYSICAL_LINES, Math.max(0, height - used)),
    }
  }

  /** The fold-hint verb of one collapsible card: 'click' for the
   * click-only expandable owners, 'click-fold' for the long-user bubble in
   * a fullscreen WITHOUT Focus (click AND the expand master), else the
   * EFFECTIVE key of the owning action ('thinking' → the Thinking bulk
   * owner, 'fold' → the expand master; a user remap updates every `to
   * expand` hint; a disabled action falls back to a neutral phrase instead
   * of a stale default). */
  private expandHint(hint: ExpandHint): string {
    if (hint === 'click') return 'click'
    if (hint === 'click-fold') {
      const clickFold = this.keybindings.keyHint('app.transcript.toggleExpand')
      return clickFold === '' ? 'click' : `click / ${clickFold.toLowerCase()}`
    }
    if (hint === 'thinking') {
      const thinking = this.keybindings.keyHint('app.transcript.toggleThinking')
      return thinking === '' ? 'the thinking key' : thinking.toLowerCase()
    }
    const expand = this.keybindings.keyHint('app.transcript.toggleExpand')
    return expand === '' ? 'the expand key' : expand.toLowerCase()
  }

  /** The collapsed long-user bubble's marker row: the VISUAL affordance that
   * names the count as VISUAL rows (never logical lines) and the expand verb
   * resolved from the message's fold-hint owner. It is a hint, not the only
   * hit target — the whole bubble is the local disclosure surface. Fullscreen
   * is click-owned (with the effective key when Ctrl+O is still live there);
   * regular names the Ctrl+O master as the bidirectional `expand/collapse`
   * verb (regular never mounts mouse hit targets). Narrow bubbles drop the
   * verb and keep only the count so the marker never wraps. */
  private userCompactMarker(hiddenRows: number, availableWidth: number, hint: ExpandHint): string {
    const verb = this.fullscreen === undefined
      ? `${this.expandHint(hint)} expand/collapse`
      : `${this.expandHint(hint)} to expand`
    const full = `── ${hiddenRows} rows compacted · ${verb} ──`
    if (visibleWidth(full) <= availableWidth) return color.textDim(full)
    return color.textDim(`── ${hiddenRows} rows compacted ──`)
  }

  /** The long-user fold-hint owner for the CURRENT surface: regular is the
   * Ctrl+O recent-turn master; fullscreen without Focus offers the compact
   * marker click AND the effective expand key; fullscreen Focus is click-only
   * (Ctrl+O owns the Thought-root bulk there). Shared by the durable bubble
   * and the ephemeral pending lane so their labels never diverge. */
  private userFoldHint(): ExpandHint {
    if (this.fullscreen === undefined) return 'fold'
    if (isFocusDisplayPreset(this.displayState.preset)) return 'click'
    // Fullscreen Compact: Ctrl+O owns the Work spans, so the long-user fold is
    // a pure mouse-click affordance there.
    if (this.displayState.preset === 'compact') return 'click'
    return 'click-fold'
  }

  /**
   * Whether the effective `app.transcript.toggleExpand` action has a usable
   * key on the REGULAR surface. Fullscreen does not consult this (the mouse is
   * its disclosure owner); a remap or a disabled action flips it, and every
   * regular fold that would otherwise render collapsed falls open instead.
   */
  private regularExpandKeyAvailable(): boolean {
    return this.keybindings.keyHint('app.transcript.toggleExpand') !== ''
  }

  /**
   * Whether the CURRENT surface has an operable disclosure action for the
   * ordinary transcript folds: fullscreen always does (mouse), regular needs an
   * effective expand key. This is the ONE neutral capability the Work header,
   * Context-cluster header, ordinary message folds and long-user folds read.
   */
  private transcriptDisclosureActionAvailable(): boolean {
    return this.fullscreen !== undefined || this.regularExpandKeyAvailable()
  }

  /**
   * Whether an ordinary (non-Thinking) message fold can be presented COLLAPSED
   * at all on this surface. Thinking is deliberately excluded: its owner is
   * `Alt+T` and is decided by its own disclosure path. A surface with no
   * operable action presents the fold in full instead of rendering a dead
   * collapsed header.
   */
  private messageFoldDisclosureAvailable(): boolean {
    return this.transcriptDisclosureActionAvailable()
  }

  /**
   * Whether ambient Context clusters are disclosed FLAT (no header) because the
   * current surface has no operable cluster owner. The clustering itself is
   * semantic and happens on every preset/surface; only the presentation default
   * is capability-dependent.
   */
  private contextClusterDefaultExpanded(): boolean {
    return !this.transcriptDisclosureActionAvailable()
  }

  /**
   * The fold-hint OWNER of an ordinary (non-Thinking, non-Work-member) foldable
   * row: `fold` is the shared Ctrl+O transcript-detail master (regular surfaces
   * and fullscreen Full while its expand key is available), `click` is the
   * fullscreen mouse-owned fold where Ctrl+O does not own the ordinary card
   * (Compact, Focus's Thought-root bulk, or Full with the expand key disabled),
   * and `undefined` means the surface presents the row in full (no operable
   * action at all).
   */
  private ordinaryFoldHint(): ExpandHint {
    if (!this.messageFoldDisclosureAvailable()) return undefined
    if (this.fullscreen !== undefined
      && (this.displayState.preset === 'compact'
        || isFocusDisplayPreset(this.displayState.preset)
        || !this.regularExpandKeyAvailable())) {
      return 'click'
    }
    return 'fold'
  }

  /**
   * The regular transcript-detail master's derived bulk expansion for one turn:
   * master ON and the turn inside the current `EXPAND_RECENT_TURNS` boundary —
   * the SAME authority the ordinary folds use. Never applies on fullscreen
   * (fullscreen Compact owns Work through its own bulk, fullscreen Focus
   * through the Thought-root bulk).
   */
  private regularBulkOwnsTurn(turn: number): boolean {
    if (this.fullscreen !== undefined || !this.transcriptDisclosure.isTranscriptDetailExpanded()) return false
    return turn >= this.expandBoundary()
  }

  /** Whether the delivered-files tail's Ctrl+O master is owned on THIS surface:
   * the regular transcript-detail master, or fullscreen Full's generic master.
   * Fullscreen Focus (Thought-root bulk) and fullscreen Compact (Work bulk)
   * own Ctrl+O for something else, so they must never read the regular
   * master's derived expansion. */
  private deliveredFilesMasterOwned(): boolean {
    // Per-OWNER capability: the generic "fullscreen has a mouse" answer does not
    // cover the delivered-files tail (fullscreen clicks route to
    // `toggleMessageExpanded`, which ignores a non-foldable assistant card), so
    // fullscreen Compact/Focus have NO operable owner for it. Only the regular
    // transcript-detail master and fullscreen Full's generic master own it, and
    // only while the effective `app.transcript.toggleExpand` key exists.
    if (!this.regularExpandKeyAvailable()) return false
    if (this.fullscreen === undefined) return true
    return !isFocusDisplayPreset(this.displayState.preset) && this.displayState.preset !== 'compact'
  }

  /** Whether this surface can open the delivered-files browser at all: the
   *  injected read capability exists (the PiTui mount wires it from the
   *  application owner; a headless/foreign renderer does not). A surface
   *  without it has no operable entry for a capped tail, so the tail fails
   *  open instead of hiding files behind a command nothing executes. */
  private deliveredFilesEntryAvailable(): boolean {
    return this.dockOverlays.hasDeliveredFilesCapability()
  }

  /** Whether a painted per-file `Details` / list `Browse all` verb on the
   *  transcript tail is a REAL pointer target: only a fullscreen AltScreen
   *  routes transcript pointer events. This answers the TRANSCRIPT half only —
   *  the display preset is deliberately absent, because the tail's pointer
   *  capability is Full/Compact/Focus parity, not a preset permission. Regular
   *  terminals have no transcript mouse at all — `/deliverables` is their
   *  entry, so no pointer affordance may be painted there. */
  private deliveredFilesPointerOwned(): boolean {
    // A mount WITHOUT the browser capability has no executable action at all
    // (the click would silently do nothing), so it must not paint one — the
    // tail fails open there instead (`deliveredFilesEntryAvailable`).
    if (!this.dockOverlays.hasDeliveredFilesCapability()) return false
    return this.fullscreen !== undefined
  }

  /** The workspace root of the CURRENT display subject: the viewed child's own
   *  root while a child viewer is mounted, else the live main Session's root.
   *  A missing root is a real answer (the tail then paints the declared path
   *  unchanged); it must never fall back to `process.cwd()` or a stale
   *  component-captured cwd. */
  private displayWorkspaceRoot(): string | undefined {
    return this.displaySubjectPresentation?.workspaceRoot ?? this.workspaceRoot
  }

  /** The effective disclosure state of one ephemeral pending-user row: the
   * explicit per-row override wins, otherwise the surface rule — fullscreen
   * Focus is compact-by-default (Ctrl+O owns the Thought roots there), every
   * other surface follows the Ctrl+O master exactly like a recent durable
   * user prompt. */
  private pendingUserExpandedState(row: PendingUserRow): boolean {
    const override = this.transcriptDisclosure.pendingUserExpandedOf(pendingUserDisclosureKey(row))
    if (override !== undefined) return override
    if (this.fullscreen !== undefined && isFocusDisplayPreset(this.displayState.preset)) return false
    return this.transcriptDisclosure.isTranscriptDetailExpanded()
  }

  /** Build the ephemeral pending-user component for this surface. A text-only
   * pending row joins the SAME visual-row compaction as a durable text-only
   * user bubble when this surface has a disclosure affordance; otherwise it
   * renders in full (never a dead marker). */
  private pendingUserComponentFor(row: PendingUserRow): PendingUserComponent {
    if (row.foldableText !== true || !this.userDisclosureAffordanceAvailable() || !this.messageFoldDisclosureAvailable()) {
      return new PendingUserComponent(row, this.queueRunning)
    }
    const hint = this.userFoldHint()
    return new PendingUserComponent(row, this.queueRunning, {
      thresholdRows: USER_MESSAGE_COMPACT_THRESHOLD_ROWS,
      headRows: USER_MESSAGE_HEAD_ROWS,
      tailRows: USER_MESSAGE_TAIL_ROWS,
      expanded: this.pendingUserExpandedState(row),
      compactMarker: (hiddenRows, available) => this.userCompactMarker(hiddenRows, available, hint),
    })
  }

  /** Build the ephemeral pending-context component: the generic non-user
   * chrome (`context-generic` icon under the current IconStyle) with a
   * bounded width-aware body preview and the subject-derived waiting line. */
  private pendingContextComponentFor(row: PendingContextRow): PendingContextComponent {
    return new PendingContextComponent(row.text, this.queueRunning, this.iconStyle)
  }

  /** Whether the long-user fold has a usable expand affordance on THIS
   * surface. Fullscreen always does (the compact-marker click); regular needs
   * the effective `app.transcript.toggleExpand` key — compacting without one
   * would strand a full prompt collapsed with no way to open it. The
   * message-fold capability is checked FIRST, so a surface that presents the
   * fold in full (regular Compact) has no long-user affordance at all. */
  private userDisclosureAffordanceAvailable(): boolean {
    // The message-fold capability is the ONE authority: a surface without an
    // operable expand action presents every fold in full, so no long-user
    // disclosure exists there however many physical keys happen to be bound.
    // Without this the search grant would mint a disclosure owner that the
    // surface never had.
    if (!this.messageFoldDisclosureAvailable()) return false
    return this.fullscreen !== undefined || this.keybindings.keyHint('app.transcript.toggleExpand') !== ''
  }

  /** Whether one long-user candidate ACTUALLY compacts at the current
   * transcript width (the same visual-row threshold the bubble renderer
   * applies). Shared by the search-reveal admission (never force an expansion
   * that has no visible effect) and the Ctrl+O user-collapse predicate (a
   * short — or resized-short — bubble must not consume the press as a no-op). */
  private userMessageCompactsAtCurrentWidth(message: Extract<TranscriptMessage, { kind: 'user' }>): boolean {
    const inner = Math.max(1, this.transcriptRenderWidth() - visibleWidth(`${color.roleUser('❯')} `))
    return new Text(sanitizeDisplayText(message.text), 0, 0).render(inner).length > USER_MESSAGE_COMPACT_THRESHOLD_ROWS
  }

  /** Whether one pending-user row ACTUALLY compacts at the current transcript
   * width (the same visual-row threshold the pending bubble renderer applies),
   * so a stale override on a short row never consumes the Ctrl+O press. */
  private pendingUserCompactsAtCurrentWidth(row: PendingUserRow): boolean {
    const inner = Math.max(1, this.transcriptRenderWidth() - visibleWidth(`${color.roleUser('❯')} `))
    return new Text(sanitizeDisplayText(row.text), 0, 0).render(inner).length > USER_MESSAGE_COMPACT_THRESHOLD_ROWS
  }

  /**
   * Install slash-command + file-path autocompletion on the editor, plus
   * `@`-file mentions through the Host-file port (migration M1.10 — the
   * Direct adapter runs the fd whole-tree fuzzy search or the bounded
   * recursive fallback; the editor never touches the filesystem). The
   * default seam is UNAVAILABLE (`null`, the pre-migration `fdPath: null`
   * convention — no `@` completion); the runner always wires the real
   * port; tests that never exercise `@` may omit it.
   * @param extensionSuggest - M5: consulted AFTER the host provider returns
   *   null (the plugin autocomplete chain). Receives the same editor
   *   position; returns suggestions or null.
   * @param scope - M1.10: the Host identity the port is addressed by (the
   *   live SESSION when one exists, the workspace cwd otherwise). May be a
   *   live SOURCE resolved at suggestion time — the runner passes one so
   *   a session switch never needs a provider reinstall.
   * @param localCwd - the Client-local base for `/image` completion. Keep it
   *   separate from the Host session cwd; a remote attach may have different
   *   local and Host filesystems. A function keeps the client base live.
   * @param skillReferences - the detached human skill catalog for INLINE
   *   skill reference completion (the plain-text `/name` lexicon). A
   *   read-only Client presentation cache — never a command claim, never
   *   an authorization; the Host pre-step owns invocation.
   */
  setCommandCompletions(
    commands: readonly SlashCommand[],
    cwd: string,
    fileReferences: import('./runtime/host-file-port.ts').HostFilePort | null = null,
    extensionSuggest?: (query: {
      lines: readonly string[]
      cursorLine: number
      cursorCol: number
      signal: AbortSignal
      force?: boolean
    }) => Promise<{ items: import('@xmoon76/pi-tui').AutocompleteItem[]; prefix: string } | null>,
    scope: import('./runtime/host-file-port.ts').HostFileScope
      | (() => import('./runtime/host-file-port.ts').HostFileScope) = { kind: 'workspace', selectionRevision: 0 },
     localCwd: string | (() => string) = cwd,
    skillReferences: readonly import('./domain/catalog/skill.ts').HumanSkillSummary[] = [],
    hostShellCompletion: import('./runtime/host-shell-completion-port.ts').HostShellCompletionPort | undefined = undefined,
  ): void {
    // TSP I-C: the composition moved VERBATIM into the shared installed-provider
    // factory so the TSP renderer composes the same completion authority from the
    // same catalog install. This surface keeps only what is PiTui's own: the
    // installed-row record and the LIVE host-editor input mode plus the inline
    // attachment acceptance sink the base provider hands its acceptances to.
    const { provider } = createInstalledAutocompleteProvider({
      commands,
      cwd,
      fileReferences,
      extensionSuggest,
      scope,
      localCwd,
      skillReferences,
      hostShellCompletion,
      inputMode: () => this.editor.getInputMode(),
      localFdPath: undefined,
      inlineAttachmentAccept: acceptance => this.acceptInlineAttachment(acceptance),
    })
    this.installedCommandCompletions = [...commands]
    this.editor.setAutocompleteProvider(provider)
  }

  /**
   * Install the INLINE ATTACHMENT stager: the command plane's
   * ONE Client-local read + `DraftImageStore`/`DraftFileStore` staging entry,
   * reused by the leading `/image` `/attach` commands. The app never reads a
   * file and the command plane never edits the editor — the stager is handed a
   * narrow stake whose `commit` is this surface's ONE undoable edit.
   *
   * `undefined` disables inline attachment staging on this assembly (an
   * accepted file then only inserts its path, like any other completion). It
   * is a setter, not another position on `setCommandCompletions`: the stager
   * is a command-plane capability, independent of which completion catalog is
   * installed.
   */
  setInlineAttachmentStager(stager: import('./tui/interaction/autocomplete/inline-attachment.ts').InlineAttachmentStager | undefined): void {
    this.inlineAttachmentStager = stager
  }

  /**
   * Settle ONE inline attachment acceptance: the
   * vendored editor installs the applied document AFTER `applyCompletion`
   * returns, so the acceptance is settled in a microtask that FIRST proves the
   * live editor really holds the accepted document at the accepted cursor.
   * Nothing is read, staged or edited otherwise.
   *
   * A FILE acceptance then hands a stake to the command plane. The stake's
   * `commit` is the ONE real undoable edit: it re-proves the seat, the raw
   * draft and the exact fragment immediately before writing the canonical
   * placeholder in place. A stale stake never edits the live draft (the user
   * kept typing, Undo'd, switched the seat or the session) — it refuses, and
   * the intake's own fence reports it.
   */
  private acceptInlineAttachment(acceptance: import('./tui/interaction/autocomplete/inline-attachment.ts').InlineAttachmentAcceptance): void {
    queueMicrotask(() => {
      if (this.disposed) return
      // ACTION: the cursor now sits inside the path argument — open the
      // existing Client-local path candidates without another keystroke.
      if (acceptance.kind === 'action') {
        this.editor.openPathCompletion()
        return
      }
      // A DIRECTORY only continued the path seat: the ordinary reopen gate
      // (the accepted value may end with a separator) has already run through
      // the editor's own input path; nothing is read.
      if (acceptance.kind === 'directory') return
      // The accepted document must be the LIVE one: the editor state the fork
      // installed after applyCompletion. A canonical comparison (line array +
      // cursor) rejects every interleaved edit that landed in between.
      const seat = this.seatEditor()
      const raw = seat.getText()
      if (seat.id !== 'host' || raw !== acceptance.lines.join('\n')) return
      const cursor = this.editor.getCursor()
      if (cursor.line !== acceptance.cursorLine || cursor.col !== acceptance.cursorCol) return
      const stager = this.inlineAttachmentStager
      if (stager === undefined) return
      const span = acceptance.span
      if (span === undefined) return
      const generation = this.generation
      // `SeatEditor.getCursor()` is the FLAT offset (line lengths summed +
      // col), so the accepted {line,col} is converted once here.
      let acceptanceCursorOffset = acceptance.cursorCol
      for (let index = 0; index < acceptance.cursorLine; index += 1) {
        acceptanceCursorOffset += (acceptance.lines[index]?.length ?? 0) + 1
      }
      const acceptanceEpoch = this.editorEditEpoch
      const source = { seat, raw }
      /** The accepted OPERATION still owns the surface: same seat, same raw
       *  draft, same cursor AND the same edit epoch (no typing/Undo since).
       *  Text equality alone cannot tell "nothing happened" from
       *  "edit → Undo" (ABA). */
      const sourceCurrent = (): boolean => {
        if (this.disposed || this.generation !== generation) return false
        // PR2/F4+RFL010: the ONE write admission — a submission attempt that
        // took the composer while the async intake ran owns the document, and
        // a stopped surface never mutates it. (The hold leaves the draft
        // bytes unchanged, so the identity checks below alone would still
        // pass.)
        if (!this.draftWriteAdmitted()) return false
        const live = this.seatEditor()
        if (live !== source.seat || live.getText() !== source.raw) return false
        if (this.editorEditEpoch !== acceptanceEpoch) return false
        const cursor = live.getCursor?.()
        return cursor === undefined || cursor === acceptanceCursorOffset
      }
      stager({
        command: acceptance.command,
        path: acceptance.path,
        rawDraft: raw,
        span,
        // The seat identity AND the surface generation: a plugin editor taking
        // the seat (or a remount) is a different owner, even for identical
        // text.
        current: sourceCurrent,
        draft: () => {
          if (this.disposed || this.generation !== generation) return undefined
          const live = this.seatEditor()
          return live === source.seat ? live.getText() : undefined
        },
        commit: (placeholder: string) => this.commitInlineAttachment(
          source.seat, source.raw, span, placeholder, sourceCurrent,
        ),
        notify: (message, kind) => this.notify(message, kind ?? 'info'),
      })
    })
  }

  /**
   * Commit ONE canonical attachment placeholder in place: replace exactly the accepted fragment of the RAW draft through
   * the host editor's real undoable-edit seam, and place the cursor right
   * after the placeholder. The whole raw document is sliced — never rebuilt
   * from expanded text — so paste markers, other tokens and every other line
   * survive byte for byte, and ONE Undo restores the editable fragment.
   *
   * Returns false (and edits nothing) when the accepted OPERATION no longer
   * owns the surface — `sourceCurrent()` is the ONE fence (seat, raw draft,
   * cursor AND edit epoch), re-evaluated here, immediately before the write,
   * because the async intake may have taken any amount of time. The caller's
   * owned task keeps its ordinary failure classification for an editor-level
   * throw.
   */
  private commitInlineAttachment(
    seat: import('./tui/interaction/editor-seat-holder.ts').SeatEditor,
    expectedRaw: string,
    span: import('./tui/interaction/autocomplete/inline-attachment.ts').InlineAttachmentSpan,
    placeholder: string,
    sourceCurrent: () => boolean,
  ): boolean {
    if (!sourceCurrent()) return false
    // PR2/F4+RFL010: the LAST fence, re-read at the write itself — the ONE
    // admission (the sourceCurrent closure may run a tick earlier).
    if (!this.draftWriteAdmitted()) return false
    if (this.seatEditor() !== seat) return false
    const raw = seat.getText()
    if (raw !== expectedRaw) return false
    const lines = raw.split('\n')
    const line = lines[span.line]
    if (line === undefined || span.end > line.length || span.start >= span.end) return false
    const nextLine = `${line.slice(0, span.start)}${placeholder}${line.slice(span.end)}`
    const nextLines = [...lines]
    nextLines[span.line] = nextLine
    const next = nextLines.join('\n')
    // The seat's undoable seam takes a FLAT offset; the placeholder spans one
    // line, so the cursor is the sum of the preceding lines plus its end.
    let cursor = span.start + placeholder.length
    for (let index = 0; index < span.line; index += 1) cursor += (lines[index]?.length ?? 0) + 1
    if (seat.replaceTextUndoable === undefined) return false
    this.invalidateDraftPreviewCaches()
    seat.replaceTextUndoable(next, cursor)
    return true
  }

  /**
   * Open a single-choice picker overlay (SearchablePicker). Selecting calls
   * `onSelect` with the item value and closes; Esc calls `onCancel`.
   * @param items - choice rows.
   * @param onSelect - confirmed choice.
   * @param onCancel - dismissed without a choice.
   * @param options - search/hint/group configuration for the picker.
   * @returns a handle to close the picker or replace its rows (e.g. when
   * background data such as session titles arrives while it is open).
   */
  openPicker(
    items: readonly PickerItem[],
    onSelect: (value: string) => void,
    onCancel: () => void,
    options: PickerOptions = {},
  ): PickerHandle {
    return this.pickersHost.openPicker(items, onSelect, onCancel, options)
  }

  /** Open the Session Hub overlay (PR4). */
  openSessionHub(options: SessionHubOpenOptions): SessionHubHandle {
    return this.sessionHubHost.openSessionHub(options)
  }

  /**
   * Legacy Task Center entry: a thin forwarding wrapper over `openSessionHub`
   * with `initialTab: 'work'` and `sidechatAvailable: false`.
   */
  openTaskBrowser(
    items: readonly TaskPanelItem[],
    onSelect: (
      value: string,
      options?: { readonly forceFullscreen?: boolean },
    ) => 'close' | 'keep-open',
    onCancel: (state: TaskBrowserViewState) => void,
    options: TaskBrowserOptions,
  ): TaskBrowserHandle {
    return this.sessionHubHost.openTaskBrowser(items, onSelect, onCancel, options)
  }

  /** Open the ONE delivered-files browser (Delivered files PR1 / M6). */
  openDeliveredFiles(snapshot: DeliveredFilesSnapshot, intent?: DeliveredFilesOpenIntent): void {
    this.dockOverlays.openDeliveredFiles(snapshot, intent)
  }

  /** Close the live delivered-files browser (idempotent). */
  closeDeliveredFiles(): void {
    this.dockOverlays.closeDeliveredFiles()
  }

  /**
   * PR-Q: install the ONE application-level Queue manager on this mounted
   * PiTui surface. Exactly one surface is mounted per process; the controller
   * attaches once here and its `present()` drives the overlay below.
   */
  attachQueueManager(controller: QueueManagerController): void {
    this.dockOverlays.attachQueueManager(controller)
  }

  /** Close the live Queue manager overlay (idempotent). */
  closeQueueManager(): void {
    this.dockOverlays.closeQueueManager()
  }

  /** Rebuild cached tool cards after lazy Timeline receipt support/settings change. */
  invalidateTimelineReceipts(): void {
    this.dockOverlays.invalidateTimelineReceipts()
  }

  /** Install the application-level native Timeline controller on this surface. */
  attachTimelineController(controller: TimelineController): void {
    this.dockOverlays.attachTimelineController(controller)
  }

  /** Install the application-level Worktree controller on this surface. */
  attachWorktreeController(controller: WorktreeController): void {
    this.dockOverlays.attachWorktreeController(controller)
  }

  /** The shared Worktree entry used by the Dock, `app.worktree.open` and `/worktree`. */
  openWorktreeEntry(): void {
    this.dockOverlays.openWorktreeEntry()
  }

  /** Rebuild the Worktree Dock model from the controller + live keymap hint. */
  private rebuildWorktreeDock(): void {
    const presentation = this.dockOverlays.worktreeDockPresentation()
    if (presentation === undefined || !presentation.visible) {
      const hidden: DockWorktreeModel = { visible: false, title: '', action: 'none', hint: '' }
      this.worktreeDock.setModel(hidden)
      this.clearPointerGestureIf('worktree-dock')
      return
    }
    const hint = this.keybindings.keyHint('app.worktree.open')
    const subtitle = presentation.subtitle !== undefined && this.terminal.rows >= 12
      ? presentation.subtitle
      : undefined
    const model: DockWorktreeModel = {
      visible: true,
      title: presentation.title,
      ...(subtitle === undefined ? {} : { subtitle }),
      action: presentation.action,
      hint,
      ...(presentation.tone === undefined ? {} : { tone: presentation.tone }),
    }
    this.clearPointerGestureIf('worktree-dock')
    this.worktreeDock.setModel(model)
  }

  /** Rebuild the Worktree Dock at the current terminal width and repaint. */
  private renderWorktreePane(): void {
    this.rebuildWorktreeDock()
  }

  /** Close the live Worktree overlay (idempotent). */
  closeWorktreeOverlay(): void {
    this.dockOverlays.closeWorktreeOverlay()
  }

  /** Close the live Timeline overlay (idempotent). */
  closeTimelineOverlay(): void {
    this.dockOverlays.closeTimelineOverlay()
  }

  /**
   * Mount the `/model` picker as a root-owned responsive capturing overlay.
   */
  openModelPicker(component: Component & RowBudgetAware & { retireIfStale?(): void }): () => void {
    return this.pickersHost.openModelPicker(component)
  }

  /**
   * Retire the mounted `/model` panel when its captured Session subject (owner
   * or generation) is no longer current.
   */
  retireStaleModelPicker(): void {
    this.pickersHost.retireStaleModelPicker()
  }

  /**
   * Mount the independent `TeamDisableConfirmation` seat.
   */
  openTeamDisableConfirmation(request: TeamDisableConfirmationRequest): () => void {
    return this.pickersHost.openTeamDisableConfirmation(request)
  }

  /**
   * M6 UX PR1: present the ONE Client-local Exit Choice.
   */
  openExitChoice(model: ExitChoiceModel): void {
    this.pickersHost.openExitChoice(model)
  }

  /** Replace the painted model of the OPEN Exit Choice (a phase transition). */
  updateExitChoice(model: ExitChoiceModel): void {
    this.pickersHost.updateExitChoice(model)
  }

  /** Hide the open Exit Choice. Never a business action. */
  closeExitChoice(): void {
    this.pickersHost.closeExitChoice()
  }

  /**
   * Mount the `/preset` picker as a root-owned responsive capturing overlay.
   */
  openPresetPicker(component: Component & RowBudgetAware): () => void {
    return this.pickersHost.openPresetPicker(component)
  }

  /** Track an action-first editor even when it is mounted inside the Settings
   * workspace rather than as a standalone overlay. The returned unregister
   * callback is idempotent. */
  trackKeybindingEditor(panel: Component): () => void {
    return this.workspaceLaunchers.trackKeybindingEditor(panel)
  }

  /** The standalone content-row cap of the Keyboard shortcuts page (the
   *  same-lease Settings body lowers it through `setMaxRows`). */
  keybindingEditorMaxRows(): number {
    return this.workspaceLaunchers.keybindingEditorMaxRows()
  }

  /**
   * C2-R5: compose the ONE Footer layout page over THIS app's live dependencies
   * (status snapshot, task-browser routing gate, extension footer text and the
   * composer). The panel is mounted by the Settings workspace root inside the
   * SAME screen lease; this method only builds it and never opens an overlay.
   * `onSave` stays the command owner's single persist-first transaction; the
   * panel closes through its `onCancel` (clean/discard) or the save chain.
   */
  createFooterConfiguratorPanel(options: {
    model: FooterConfiguratorModel
    registry: FooterItemRegistry
    /** A layered composer for an unsaved custom-definition draft. */
    composer?: FooterComposer
    sessionOnly: boolean
    onSave: (layout: FooterLayoutV1, customItems?: readonly import('./domain/footer/custom-items.ts').FooterCustomItemSettings[]) => void | Promise<void>
    onCancel: () => void
  }): FooterConfiguratorPanel {
    return new FooterConfiguratorPanel({
      model: options.model,
      registry: options.registry,
      snapshot: () => this.statusStore.snapshot(),
      composer: options.composer ?? this.footerComposer,
      taskBrowserAvailable: () => this.taskBrowserAvailable(),
      extensionFooterText: () => this.extensionHost?.footerText() ?? '',
      maxVisible: () => Math.max(1, this.terminal.rows),
      requestRender: () => this.requestRender(),
      sessionOnly: options.sessionOnly,
      onSave: options.onSave,
      onCancel: options.onCancel,
    })
  }

  /** Open the selected-Job fullscreen workspace through WorkspaceLaunchers. */
  openJobInspector(options: JobInspectorOpenOptions): JobInspectorHandle {
    return this.workspaceLaunchers.openJobInspector(options)
  }

  /** Open the fullscreen Settings workspace through WorkspaceLaunchers. */
  openSettingsWorkspace(
    source: SettingsWorkspaceSource,
    options: SettingsWorkspaceOpenOptions,
  ): SettingsWorkspaceHandle {
    return this.workspaceLaunchers.openSettingsWorkspace(source, options)
  }

  /** Open the fullscreen Session Workspace through WorkspaceLaunchers. */
  openSessionWorkspace(options: SessionWorkspaceOpenOptions): SessionWorkspaceHandle {
    return this.workspaceLaunchers.openSessionWorkspace(options)
  }

  /** Open the fullscreen Schedule workspace through WorkspaceLaunchers. */
  openScheduleWorkspace(bindings: ScheduleWorkspaceBindings): ScheduleWorkspaceHandle {
    return this.workspaceLaunchers.openScheduleWorkspace(bindings)
  }

  /** The live terminal row budget for a fullscreen workspace panel. */
  workspaceRows(): number {
    return this.workspaceLeaseHost.workspaceRows()
  }

  /** The live terminal column budget for a fullscreen workspace panel. */
  workspaceColumns(): number {
    return this.workspaceLeaseHost.workspaceColumns()
  }

  /** The ONE app-owned transient notice (a workspace paints it, never owns it). */
  workspaceNotice(): { readonly text: string; readonly kind: 'info' | 'error' } | undefined {
    return this.workspaceLeaseHost.workspaceNotice()
  }

  /** Deliver exact text through the SAME Client-local clipboard owner the rest
   * of the surface uses (OSC52 emits bytes; it never claims a system-clipboard
   * acknowledgement). */
  copyWorkspaceText(text: string): void {
    this.workspaceLeaseHost.copyWorkspaceText(text)
  }

  /** Headless-test hook: the live workspace lease record, or undefined. */
  workspaceLeaseForTest(): WorkspaceLeaseRecord | undefined {
    return this.workspaceLeaseHost.workspaceLeaseForTest()
  }

  private mountedImageOccurrences(): TranscriptImageOccurrence[] {
    return this.transcriptProjection.mountedImageOccurrences()
  }



  /** A workspace lease must be idle and unclaimed (the shared lease primitive
   * re-asserts exactly these conditions before the physical switch). */
  private canLeaseImageWorkspace(): boolean {
    return this.mediaViewersHost.canLeaseImageWorkspace()
  }

  /** `/view-image`: open the leased image workspace in its list state. */
  openTranscriptImagePicker(): void {
    this.mediaViewersHost.openTranscriptImagePicker()
  }

  /** Open the image workspace DIRECTLY in its Viewer state. */
  openImageViewer(occurrence: TranscriptImageOccurrence): void {
    this.mediaViewersHost.openImageViewer(occurrence)
  }

  // ── PR2.5 published-visual selection / Copy / Viewer ────────────────────

  /** Whether one mounted figure is the transient visual selection. */
  private isVisualSelected(message: TranscriptMessage, ref: string): boolean {
    const selection = this.visualSelection
    return selection !== undefined && selection.message === message && selection.ref === ref
  }

  /**
   * Whether one handle's source is still the CURRENT legit occurrence: the
   * row must still be mounted with its visual body, and the sidecar derived
   * from the official Session must still commit the SAME publication object.
   * A re-render that rebuilds the figure keeps the source current; a policy/
   * window/session change does not.
   */
  private visualSourceCurrent(handle: TranscriptVisualHandle): boolean {
    if (handle.generation !== this.transcriptProjection.visualEpoch) return false
    if (!this.visualAssistantBodies.has(handle.message)) return false
    const publications = assistantVisualPresentation(handle.message)?.publications
    if (publications === undefined) return false
    return publications.find(publication => publication.ref === handle.ref) === handle.publication
  }

  /** Resolve one (message, ref) against the CURRENT figure set and sidecar. */
  private currentVisualHandle(message: TranscriptMessage, ref: string): TranscriptVisualHandle | undefined {
    const handle = this.visualFigureHandles.get(message)?.get(ref)
    if (handle === undefined || !this.visualSourceCurrent(handle)) return undefined
    return handle
  }

  /** Every current published-visual occurrence of the mounted window, in the
   * ACTUAL display order: the ordered figures of each Assistant body (the
   * placement plan's `pieces`, tail included), then the mounted message order.
   * The publication list is authorization order only — a marker order that
   * differs from the publication order must not reorder the selection cycle. */
  private mountedVisualHandles(): TranscriptVisualHandle[] {
    const handles: TranscriptVisualHandle[] = []
    for (const block of this.mountedTranscriptBlocks) {
      if (block.block.kind !== 'message') continue
      const message = block.block.message
      const record = this.visualAssistantBodies.get(message)
      const byRef = this.visualFigureHandles.get(message)
      const publications = assistantVisualPresentation(message)?.publications
      if (record === undefined || byRef === undefined || publications === undefined) continue
      const currentByRef = new Map(publications.map(publication => [publication.ref, publication]))
      for (const ref of record.body.visualRefs()) {
        const handle = byRef.get(ref)
        if (handle !== undefined && currentByRef.get(ref) === handle.publication) handles.push(handle)
      }
    }
    return handles
  }

  /** The selected handle, or undefined when the selection is no longer a
   * current legit occurrence (which clears it before returning). */
  private selectedVisualHandle(): TranscriptVisualHandle | undefined {
    const selection = this.visualSelection
    if (selection === undefined) return undefined
    const handle = this.currentVisualHandle(selection.message, selection.ref)
    if (handle === undefined) {
      this.transcriptProjection.clearVisualSelection()
      this.requestRender()
      return undefined
    }
    return handle
  }

  /** `app.visual.selectNext`: cycle the current window's published visuals. */
  private selectNextVisual(): boolean {
    const handles = this.mountedVisualHandles()
    if (handles.length === 0) {
      this.notify('No published visuals in the current transcript window', 'info')
      return true
    }
    const selection = this.visualSelection
    const current = selection === undefined
      ? -1
      : handles.findIndex(handle => handle.message === selection.message && handle.ref === selection.ref)
    const next = (current + 1) % handles.length
    const handle = handles[next]!
    this.transcriptProjection.selectVisual(handle.message, handle.ref)
    this.requestRender()
    this.notify(`Selected ${next + 1}/${handles.length} · ${handle.publication.source.title}`, 'info')
    return true
  }

  /** The live select-key hint, with no dangling separator when the action has
   *  been disabled (`false` or no effective key). */
  private visualSelectHint(): string {
    const hint = this.keybindings.keyHint('app.visual.selectNext')
    return hint === '' ? 'Select a visual first' : `Select a visual first · ${hint}`
  }

  /** `app.visual.copySelected`: copy the selected figure's exact payload. */
  private copySelectedVisual(): boolean {
    const handle = this.selectedVisualHandle()
    if (handle === undefined) {
      // The honest one-line route: never guess "the last visual".
      this.notify(this.visualSelectHint(), 'info')
      return true
    }
    this.copyVisualPayload(handle)
    return true
  }

  /** `app.visual.openSelected`: open the selected SVG in the leased viewer.
   * A Chart has no viewer (its exact values live on the row) — the request is
   * answered truthfully instead of minting a second surface. */
  private openSelectedVisual(): boolean {
    const handle = this.selectedVisualHandle()
    if (handle === undefined) {
      this.notify(this.visualSelectHint(), 'info')
      return true
    }
    if (handle.publication.source.svgSource === undefined) {
      this.notify('Chart has no viewer', 'info')
      return true
    }
    this.openSvgViewer(handle)
    return true
  }

  /**
   * The ONE visual payload contract: a chart copies
   * `JSON.stringify(final ChartFact, null, 2)`; an SVG copies the admitted
   * `PublishedVisual.source.svgSource` raw bytes (no trim, no re-encoding).
   * The shared Client-local clipboard owner is the transport; the notice is
   * published only after it settles AND the same source is still current.
   */
  private copyVisualPayload(handle: TranscriptVisualHandle): void {
    // ADMISSION, not just notice suppression: the same current-source proof
    // `openSvgViewer` applies must gate the WRITE itself. A stale frame target
    // must never start a clipboard write; the settle fence below only decides
    // whether an already-started write may report.
    if (!this.visualSourceCurrent(handle)) return
    const copy = this.copySelection
    const runner = this.events.runOwned
    if (copy === undefined || runner === undefined) {
      this.notify('Copy failed', 'error')
      return
    }
    const source = handle.publication.source
    const text = source.chart !== undefined ? JSON.stringify(source.chart, null, 2) : source.svgSource
    if (text === undefined) {
      this.notify('Copy failed', 'error')
      return
    }
    runner('visual copy', () => copy(text), {
      onResult: (ok) => {
        if (this.disposed || !this.visualSourceCurrent(handle)) return
        this.notify(ok ? 'Copied visual' : 'Copy failed', ok ? 'info' : 'error')
      },
      onError: () => {
        if (this.disposed || !this.visualSourceCurrent(handle)) return
        this.notify('Copy failed', 'error')
      },
    })
  }

  /** Open one published SVG in the existing leased image workspace. */
  private openSvgViewer(handle: TranscriptVisualHandle): void {
    this.mediaViewersHost.openSvgViewer(handle)
  }

  /** Open the live output viewer through MediaViewersHost. */
  openOutputViewer(options: {
    title: string
    initial: string
    refresh: () => string
    onStop?: () => void
    canStop?: () => boolean
    closeHint?: 'back' | 'close'
    onClose?: () => void
    intervalMs?: number
  }): () => void {
    return this.mediaViewersHost.openOutputViewer(options)
  }

  /** Headless-test hook: the open SVG viewer's source fence, or undefined. */
  svgViewerFenceForTest(): { readonly handle: TranscriptVisualHandle } | undefined {
    return this.mediaViewersHost.svgViewerFenceForTest()
  }

  /** Record one deliberate theme selection (see {@link themeFollowsTerminal}). */
  noteThemeSelection(value: string): void {
    this.themeController.noteThemeSelection(value)
  }

  /** Whether the latest deliberate selection still follows the terminal (`auto`). */
  themeFollowsTerminal(): boolean {
    return this.themeController.themeFollowsTerminal()
  }

  /** Start a follow-up observation through the app-owned task entry (a report
   *  or hand-off start, never the boot/settings caller's boundary). */
  private startOwnedAutoThemeFlight(): void {
    const owned = this.events.runOwned
    if (owned === undefined) return
    owned('theme autodetect', () => this.themeController.startAutoThemeFlight(), {
      onError: (error) => {
        if (!this.disposed) this.notify(`theme detection failed: ${safeErrorMessage(error)}`, 'error')
      },
    })
  }

  /** Push the runtime facts of an open Settings workspace back through its
   *  pull projection. */
  private refreshSettingsWorkspaceFacts(): void {
    this.workspaceLaunchers.refreshSettingsWorkspaceFacts()
  }

  /** Switch the active color theme and repaint everything. Every surface
   * re-renders from its semantic state with the NEW palette: header,
   * footer, dock, todo panel, queue pane, busy indicator, messages, and
   * the editor. (Overlays like settings construct their theme per open, so
   * they pick up the new palette on their next render too.)
   * An optional DELIBERATE selection commits its intent before the observers. */
  applyTheme(theme: 'dark' | 'light', selection?: { readonly value: string }): void {
    this.installThemePalette(theme, undefined, selection, undefined)
  }

  /**
   * The ONE palette-install transaction. The palette/runtime state is installed
   * first (a failure here must never steal the previous intent); a DELIBERATE
   * selection then commits the intent, Auto tenure, tracking and plugin record
   * BEFORE the observer/repaint callbacks, so a callback that synchronously
   * chooses a newer theme already sees — and wins over — the committed
   * selection. A derived apply passes no selection and records no intent.
   */
  private installThemePalette(
    theme: 'dark' | 'light' | 'custom',
    custom: ColorPalette | undefined,
    selection: { readonly value: string } | undefined,
    pluginName: string | undefined,
  ): void {
    setTheme(theme, custom)
    // Phase 4: track the current theme id (the advanced host-state
    // facade's getTheme); the controller also bumps the render-cache revision.
    const revision = this.themeController.setCurrentTheme(theme)
    // Publish the theme into the surface slice BEFORE the repaint: the
    // outlet refresh reads the revision from the store, so the order
    // matters (F-14 — a theme switch must re-bake extension ANSI).
    this.extensionHost?.updateSurface({ themeId: theme, themeRevision: revision })
    this.themeController.setActivePluginThemeName(pluginName)
    if (selection !== undefined) {
      this.themeController.commitThemeSelection(selection.value)
      this.trackTerminalTheme(false)
    }
    // A throwing observer must not abort the switch: the repaint runs whatever
    // the observers did, and the first observer failure is reported afterwards.
    try {
      this.themeController.notifyThemeChanged()
    } finally {
      this.repaintAllSurfaces()
    }
    // The plugin RECORD and the deliberate intent are runtime facts the open
    // Settings workspace projects; refresh its pull snapshot after the commit.
    if (pluginName !== undefined || selection !== undefined) this.refreshSettingsWorkspaceFacts()
  }

  /** The theme identity the surface is currently painted with (`dark`, `light`
   *  or `custom`). This is the RUNTIME palette fact — the persisted configured
   *  theme is the settings document's, and the two are deliberately kept apart
   *  by the Settings workspace's Detail. */
  currentTheme(): string {
    return this.themeController.currentTheme()
  }

  /** Observe a live palette switch. The returned release is idempotent; a
   *  listener runs AFTER the new palette is installed and BEFORE the repaint,
   *  so rebuilding pre-painted ANSI in it paints the new skin on this frame. */
  onThemeChanged(listener: () => void): () => void {
    return this.themeController.onThemeChanged(listener)
  }

  /** Apply a resolved custom palette and repaint everything. */
  applyPalette(palette: ColorPalette, selection?: { readonly value: string }): void {
    this.installThemePalette('custom', palette, selection, undefined)
  }

  /** Apply a PLUGIN theme palette and remember which plugin theme is the
   * live selection: when that theme unloads (HMR), the runner's unload
   * hook consults {@link activePluginTheme} and restores the builtin
   * fallback — a gone plugin must not leave its palette on screen (the
   * review's P2). */
  applyPluginPalette(name: string, palette: ColorPalette, selection?: { readonly value: string }): void {
    this.installThemePalette('custom', palette, selection, name)
  }

  /** Drop the plugin-theme selection (a builtin or custom-file theme is
   * being applied — no unload fallback applies). */
  clearActivePluginTheme(): void {
    this.themeController.setActivePluginThemeName(undefined)
    this.refreshSettingsWorkspaceFacts()
  }

  /** The plugin theme name currently applied, if any. */
  activePluginTheme(): string | undefined {
    return this.themeController.activePluginTheme()
  }

  /** Re-render every palette-dependent surface from its semantic state. */
  private repaintAllSurfaces(): void {
    // The welcome card keeps its OWN render cache (keyed on width): unlike
    // the Text-based surfaces, clearing the messages view never invalidates
    // it, so a theme switch would leave its ANSI-baked text in the OLD
    // palette. Drop the cache here.
    this.welcomeCard.invalidate()
    this.transcriptProjection.rebuildMessages()
    // Extension outlets re-render with the live palette (theme revision).
    this.extensionHost?.refreshOutlets()
    this.renderHeader()
    this.renderViewerSubjectBar()
    this.renderDock()
    this.renderTodoPanel()
    this.renderGoalLine()
    this.renderQueuePane()
    this.renderWorktreePane()
    // PR-D: the widget zones are budgeted against the chrome ABOVE them, and
    // the footer's fullscreen physical budget measures the granted widget
    // rows — recompute the zones after that chrome and compose the footer
    // LAST (the same order refreshChrome keeps on every invalidation).
    this.renderWidgets()
    this.renderFooter()
    this.working.refresh()
    this.editor.invalidate()
    // A leased workspace can own its own ANSI-baked components (notably the
    // Session Reader's Markdown). Its invalidate() is the existing per-open
    // seam; without it a palette switch repaints chrome but leaves the body in
    // the previous palette.
    this.workspaceLeaseHost.currentWorkspaceLease()?.panel.invalidate?.()
    for (const shell of this.companionPanelOverlayShells) shell.invalidate()
    // The open Settings workspace projects the runtime fact from a PULL snapshot: a
    // palette change must reach it at the moment it happens, not at the next explicit
    // refresh (`R`) or settlement.
    this.refreshSettingsWorkspaceFacts()
    this.requestRender()
  }

  /**
   * Request the terminal-background observation for the CURRENT Auto intent.
   * This is the ONE entry every production selection uses (boot restore, the
   * Settings theme row, the reload re-apply and the hand-off completion point).
   *
   * A call merges onto the running observation when no new deliberate selection
   * happened since it started (ordinary concurrent sampling never issues a
   * second OSC 11). A selection revision change — or any live report — makes the
   * previous observation non-current: it drains without committing and exactly
   * one follow-up observation reads the latest screen/intent/hint. Boot/settings
   * callers keep their existing `runDetached`/`detach` boundary; report/hand-off
   * follow-ups use the app-owned task entry.
   */
  autoDetectTheme(): Promise<void> {
    return this.themeController.autoDetectTheme()
  }

  /**
   * Follow the terminal's live colour-scheme reports while `following` is true:
   * this only toggles Mode 2031 notifications on both screens (the one that
   * owns the terminal writes the mode; a stopped screen records the flag so its
   * next start restores the right mode). The initial sample comes exclusively
   * from {@link autoDetectTheme}, so enabling tracking never re-queries the
   * terminal. A report is a change HINT: it supersedes any uncommitted
   * observation and triggers ONE background re-observation while the live
   * selection still follows the terminal. Idempotent.
   * @param following - whether reported scheme changes should keep arriving.
   */
  trackTerminalTheme(following: boolean): void {
    if (!this.themeController.setSchemeTracking(following)) return
    this.tui.setTerminalColorSchemeNotifications(following)
    this.fullscreen?.setTerminalColorSchemeNotifications(following)
    // A LEASED workspace screen owns the physical terminal while it is open, so it joins
    // the SAME state sync: `auto` chosen inside the workspace would otherwise subscribe
    // nothing (and a switch to a manual theme would keep the subscription) until the
    // lease ended. Job and Settings are the two leases.
    this.workspaceLeaseHost.currentJobWorkspace()?.screen.setTerminalColorSchemeNotifications(following)
    this.workspaceLeaseHost.currentWorkspaceLease()?.screen.setTerminalColorSchemeNotifications(following)
  }

  /** (Re)register the scheme-report fan-out on every screen. */
  private refreshSchemeRegistrations(): void {
    // Every caller of this function has just changed WHICH screen owns the
    // terminal (start, fullscreen enter/exit, a workspace lease opening or
    // closing, a resume). The SIXEL readiness projection must follow the same
    // ownership, or a restored screen keeps a projection sampled for a screen
    // that no longer exists. (RFL-011.)
    this.syncSixelObservation()
    for (const dispose of this.schemeDisposers) dispose()
    this.schemeDisposers = []
    const screens: Array<TuiMainScreen | TuiAltScreen> = [this.tui]
    if (this.fullscreen !== undefined) screens.push(this.fullscreen)
    // A Job or Settings workspace screen owns the terminal just like the
    // transcript alt screen: scheme reports arrive THERE while it is leased.
    const jobWorkspace = this.workspaceLeaseHost.currentJobWorkspace()
    if (jobWorkspace !== undefined) screens.push(jobWorkspace.screen)
    const workspaceLease = this.workspaceLeaseHost.currentWorkspaceLease()
    if (workspaceLease !== undefined) screens.push(workspaceLease.screen)
    for (const screen of screens) {
      this.schemeDisposers.push(screen.onTerminalColorSchemeChange((scheme) => {
        // A scheme report means the terminal's REAL background may have changed,
        // so the Direct SIXEL owner re-observes it before the next raster is
        // composited: a semi-transparent picture must never keep blending over the
        // previous background. (No SIXEL handle: nothing to do.)
        (this.graphics?.mode === 'sixel' || this.graphics?.mode === 'zellij-negotiated') && this.graphics.resample()
        this.themeController.handleTerminalColorSchemeReport(scheme)
      }))
    }
  }

  /**
   * Queue an approval prompt and resolve when the user decides (the TUI
   * approval interaction owner; TS5 §8.3). The dialog body stays in the TS4
   * `tui/panels/approval-dialog.ts` presentation.
   * @param request - the tool, reason, and optional abort signal.
   * @param agentInputWait - whether the main Agent is BLOCKED on this approval:
   *   the Agent/Host approval port passes `true`; the fail-closed default is
   *   `false`, so a Client-local approval surface could never claim the pane's
   *   `waiting_input` by accident.
   * @returns the user's decision.
   */
  showApprovalPrompt(
    request: ApprovalPromptRequest,
    agentInputWait = false,
  ): Promise<ApprovalOutcome> {
    // M6 UX PR1: a real Host modal always outranks the Client-local Exit
    // Choice. A blocked request that is already aborted never takes the seat
    // and must not withdraw the choice either.
    if (request.signal?.aborted !== true) this.pickersHost.preemptClientExitChoice()
    // Phase 3B / B1-A modal precedence: the blocking owner ARRIVES — leave the
    // Job workspace BEFORE the approval claims the seat, so the restored surface
    // is the one the approval mounts on and no second keyboard owner can exist.
    // The abandonment refuses NEW workspace leases across its callbacks, so a
    // callback can never lease a screen that would coexist with this approval; a
    // newer blocking owner started by a callback is rejected by the approval
    // owner's own stage fence, not by this line.
    //
    // An ALREADY-ABORTED request is never a blocking owner: the approvals owner
    // settles it `cancelled` synchronously without mounting a prompt (the
    // runtime settles before queueing), so neither the Job workspace nor the
    // on-demand Task Quick is preempted for an interaction that can never
    // appear on the screen.
    if (request.signal?.aborted !== true) {
      this.workspaceLeaseHost.abandonWorkspaceForBlockingOwner()
      // B4-B: a blocking owner retires the on-demand Task Quick at its
      // composition commit (main-plan §5).
      this.leaveTaskQuick()
    }
    return this.approvals.showPrompt(request, agentInputWait)
  }

  /** Headless-test hook: the live approval action-sheet frame, or undefined
   * when no prompt is presenting one (a fullscreen swap keeps the SAME frame;
   * a settle/A→B replacement must never leak the previous one). */
  approvalFrameForTest(): Component | undefined {
    return this.approvals.activeFrame()
  }

  /**
   * Allow direct and leader-bound triggers from the explicit modal-safe
   * inspection whitelist before Question / Approval consume their ordinary
   * input. Component-owned fixed response keys win over configurable
   * inspection remaps; no generic Host shortcut ladder runs behind the modal.
   */
  private handleModalInspectionAction(data: string): TuiInputListenerResult | undefined {
    if (this.activeQuestions === undefined && !this.approvals.isActive()) return undefined
    this.clearPointerGestureIf('modal-peek')
    const activeFrame = this.activeQuestions !== undefined
      ? this.activeQuestions.frame
      : this.approvals.activeFrame()
    if (activeFrame !== undefined && !this.ownsPhysicalKeyboard(activeFrame)) return undefined
    const peek = this.activeModalPeek()
    if (peek !== undefined) {
      if (componentKeymap.matches(data, 'interaction.togglePeek')
        || matchesKey(data, 'escape') || matchesKey(data, 'enter')) {
        this.keybindings.cancelLeader()
        this.clearExitConfirmation()
        this.exitModalPeek(true)
        return { consume: true }
      }
      if (componentKeymap.matches(data, 'interaction.copyMarkdown')) {
        this.keybindings.cancelLeader()
        this.clearExitConfirmation()
        this.copyActiveModalMarkdown()
        return { consume: true }
      }
      if (this.noAnswerNavigation !== undefined
        && this.agentInputWaitActive()
        && componentKeymap.matches(data, 'interaction.navigateWorkspace')) {
        this.keybindings.cancelLeader()
        this.clearExitConfirmation()
        this.exitModalPeek(false)
        this.beginNoAnswerNavigation()
        return { consume: true }
      }
      if (matchesKey(data, 'up') || matchesKey(data, 'k')) {
        this.keybindings.cancelLeader()
        this.clearExitConfirmation()
        this.scrollFullscreenTranscriptBy(-1)
        return { consume: true }
      }
      if (matchesKey(data, 'down') || matchesKey(data, 'j')) {
        this.keybindings.cancelLeader()
        this.clearExitConfirmation()
        this.scrollFullscreenTranscriptBy(1)
        return { consume: true }
      }
      if (componentKeymap.matches(data, 'question.pageUp')
        || componentKeymap.matches(data, 'question.pageDown')) {
        const page = Math.max(1, (this.fullscreenScroll?.viewportHeight ?? 1) - 1)
        const direction = componentKeymap.matches(data, 'question.pageUp') ? -1 : 1
        this.keybindings.cancelLeader()
        this.clearExitConfirmation()
        this.scrollFullscreenTranscriptBy(direction * page)
        return { consume: true }
      }
      if (matchesKey(data, 'home')) {
        this.keybindings.cancelLeader()
        this.clearExitConfirmation()
        this.scrollFullscreenTranscriptEdge('start')
        return { consume: true }
      }
      if (matchesKey(data, 'end')) {
        this.keybindings.cancelLeader()
        this.clearExitConfirmation()
        this.scrollFullscreenTranscriptEdge('end')
        return { consume: true }
      }
      if (getKeybindings().matches(data, 'tui.altScreen.previousPrompt')) {
        this.keybindings.cancelLeader()
        this.clearExitConfirmation()
        this.events.onTranscriptTurnOlder?.()
        return { consume: true }
      }
      if (getKeybindings().matches(data, 'tui.altScreen.nextPrompt')) {
        this.keybindings.cancelLeader()
        this.clearExitConfirmation()
        this.events.onTranscriptTurnNewer?.()
        return { consume: true }
      }
      for (const action of MODAL_INSPECTION_ACTIONS) {
        if (!this.keybindings.matches(data, action)) continue
        this.keybindings.cancelLeader()
        this.clearExitConfirmation()
        this.dispatchResolvedAction(action, data)
        return { consume: true }
      }
      const peekLeader = this.keybindings.leaderMachine()
      if (peekLeader !== undefined) {
        this.modalInspectionLeader = true
        try {
          peekLeader.feed(data)
        } finally {
          this.modalInspectionLeader = false
        }
      }
      this.clearExitConfirmation()
      return { consume: true }
    }
    const leader = this.keybindings.leaderMachine()
    if (this.activeQuestions?.flow.ownsFixedKey(data) === true
      || (this.approvals.isActive() && this.approvals.ownsFixedKey(data))) {
      // A modal response key wins over both a leader prefix and a leader
      // completion, then continues through the component's normal handler.
      this.keybindings.cancelLeader()
      return undefined
    }
    if (componentKeymap.matches(data, 'interaction.togglePeek')) {
      this.keybindings.cancelLeader()
      this.clearExitConfirmation()
      if (this.activeScreen.mode === 'fullscreen'
        && this.activeQuestions?.flow.isPlanReviewFlow() !== true) {
        this.toggleModalPeek()
      }
      return { consume: true }
    }
    if (componentKeymap.matches(data, 'interaction.copyMarkdown')) {
      this.keybindings.cancelLeader()
      this.clearExitConfirmation()
      this.copyActiveModalMarkdown()
      return { consume: true }
    }
    // The split Client's modal-safe no-answer navigation: an EXPLICIT
    // whitelist between the modal's fixed response keys above and the ordinary
    // inspection/editor ladder. It is enabled ONLY for a LIVE forwarded
    // interaction (the Agent is blocked on THIS answer: a foreground
    // Question/Approval, never a continued late-answer form, which is not part
    // of the forwarded presentation and cannot be suspended by the hold). The
    // root hold is committed before the seat is withdrawn, so no local cancel
    // can become a Host answer.
    if (this.noAnswerNavigation !== undefined
      && this.agentInputWaitActive()
      && componentKeymap.matches(data, 'interaction.navigateWorkspace')) {
      this.keybindings.cancelLeader()
      this.clearExitConfirmation()
      this.beginNoAnswerNavigation()
      return { consume: true }
    }
    for (const action of MODAL_INSPECTION_ACTIONS) {
      if (!this.keybindings.matches(data, action)) continue
      // A direct inspection key is its own gesture; never leave a half-armed
      // leader sequence behind it.
      this.keybindings.cancelLeader()
      this.clearExitConfirmation()
      if (!this.dispatchResolvedAction(action, data)) return undefined
      return { consume: true }
    }
    if (leader !== undefined) {
      this.modalInspectionLeader = true
      let outcome: ReturnType<typeof leader.feed>
      try {
        outcome = leader.feed(data)
      } finally {
        this.modalInspectionLeader = false
      }
      if (outcome.kind === 'consumed' || outcome.kind === 'cancelled-consume') {
        this.clearExitConfirmation()
        return { consume: true }
      }
      if (outcome.kind === 'activated') {
        if (outcome.consumed) {
          this.clearExitConfirmation()
          return { consume: true }
        }
        // A safe inspection dispatch can decline, matching the direct-key
        // contract; let the current modal handle the completion key.
        this.clearExitConfirmation()
      } else if (outcome.kind === 'cancelled-pass') {
        this.clearExitConfirmation()
      }
    }
    return undefined
  }


  /**
   * Ask the user one or more questions through the dialog overlay. One
   * question is on screen at a time; numbered keys select/toggle options,
   * Enter confirms the current question, Esc (or an aborted signal) rejects.
   * Questions without options collect a typed free-text answer.
   * @param questions - the questions to ask.
   * @param signal - optional abort; settles the flow rejected.
   * @returns the answers, in question order.
   */
  /**
   * Install the authoritative settled-answer lookup (M3-3B): the surface
   * wires it to the `userQuestions` projection so a timed-out question's card
   * shows what the user finally answered. `undefined` clears it (teardown).
   */
  setSettledQuestionAnswersLookup(
    lookup: ((callId: string) => readonly { id: string; selected: string[]; custom?: string }[] | undefined) | undefined,
  ): void {
    this.settledQuestionAnswers = lookup
  }

  /**
   * Install (or clear) the ONE modal-safe no-answer navigation entry the split
   * composition root wires after the `/sessions` command registration settled.
   * Alt+W is inert without it (Direct, TSP and headless fixtures never install
   * one).
   */
  setNoAnswerNavigation(control: NoAnswerNavigationControl | undefined): void {
    this.noAnswerNavigation = control
    // The modal hint reads these synchronously at render time: the verb paints
    // only where the control is installed AND actually usable right now (the
    // same predicate the key press consults), so the hint can never advertise
    // an entry that would answer "unavailable".
    setNoAnswerNavigationInstalled(
      control !== undefined,
      control === undefined ? undefined : () => control.available(),
    )
  }

  /**
   * Install (or clear) the ONE PiTUI Host Editor `←←` control the composition
   * root wires after the `/sessions` command registration settled. The gesture
   * is inert without it (TSP, headless fixtures and an unregistered `/sessions`
   * never install a usable one). Installing or replacing the control drops any
   * first-Press latch armed under the previous instance.
   */
  setEditorWorkspaceEntry(control: EditorWorkspaceEntryControl | undefined): void {
    this.editorWorkspaceEntry = control
    this.clearLeftWorkspaceArm()
  }

  /**
   * Withdraw the PRESENTATION of the listed live Question/Approval requests
   * without answering or cancelling the official invocation. Matching queued
   * flows leave their queues BEFORE the active one settles, so no withdrawn
   * successor is ever promoted onto the seat. The split root delivery's hold /
   * epoch makes every local cancellation here stale; Direct never calls this.
   */
  withdrawPresentations(lifetimes: readonly AbortSignal[]): void {
    if (lifetimes.length === 0) return
    const selected = new Set(lifetimes)
    for (const state of [...this.questionQueue]) {
      if (state.signal !== undefined && selected.has(state.signal)) this.abortQuestion(state)
    }
    const active = this.activeQuestions
    if (active !== undefined && active.signal !== undefined && selected.has(active.signal)) {
      this.settleQuestions(active, undefined)
    }
    this.approvals.withdrawPresentations(lifetimes)
  }

  /**
   * The split Client's modal-safe Alt+W: commit the root presentation-only hold
   * FIRST, withdraw the local modal seat, then open the EXISTING registered
   * Session Workspace. The hold is released when that lease closes — or at
   * once when the entry cannot present/lease, which restores the original
   * dialog through the root delivery's normal re-offer path.
   */
  private beginNoAnswerNavigation(): void {
    const navigation = this.noAnswerNavigation
    if (navigation === undefined) return
    if (!navigation.available()) {
      this.notify('Session browsing is not available here; the dialog stays open.', 'error')
      return
    }
    this.clearModalPeekState()
    let release: (() => void) | undefined
    try {
      release = navigation.begin()
    } catch (error) {
      this.notify(`Could not suspend the dialog for navigation: ${safeErrorMessage(error)}`, 'error')
      return
    }
    let removeCloseHook: (() => void) | undefined
    const releaseOnce = (): void => {
      removeCloseHook?.()
      removeCloseHook = undefined
      const run = release
      release = undefined
      run?.()
    }
    removeCloseHook = this.workspaceLeaseHost.armWorkspaceCloseHook(releaseOnce)
    try {
      navigation.open()
    } catch (error) {
      releaseOnce()
      this.notify(`Could not open sessions: ${safeErrorMessage(error)}`, 'error')
      return
    }
    // The command opens the fullscreen lease SYNCHRONOUSLY; a refused/absent
    // lease means the Browser never appeared, so the dialog must come back
    // instead of leaving the editor under a hold that no close would release.
    if (this.workspaceLeaseHost.currentWorkspaceLease()?.kind !== 'sessions') {
      releaseOnce()
      this.notify('Sessions could not be opened; the dialog is back.', 'error')
    }
  }

  /**
   * The result text a settled `ask_user_question` card should render: the
   * authoritative projection batch when one exists, else the card's own
   * recorded result. Presentation-only enrichment — persisted Session events
   * are never rewritten.
   */
  private questionAnswerText(message: { readonly callId?: string; readonly result: string }): string {
    if (message.callId === undefined || this.settledQuestionAnswers === undefined) return message.result
    const answers = this.settledQuestionAnswers(message.callId)
    // ONLY an absent settled entry falls back to the call's own recorded
    // result. An EMPTY answer batch is a real rc.2 outcome (a late reply
    // settled the question without a readable batch), so the settled entry is
    // the authoritative fact and the card must not keep showing the timeout /
    // pending payload it recorded earlier.
    if (answers === undefined) return message.result
    return JSON.stringify({ answers })
  }

  askQuestions(
    questions: readonly TuiQuestion[],
    signal?: AbortSignal,
    status?: TuiQuestionStatus,
    /**
     * Whether the main Agent is BLOCKED on this input. The Agent question
     * channel's LIVE foreground wait passes `true`; a CONTINUED late-answer form
     * (the Agent already continued and the answer arrives as a new turn), the
     * `/login` authorization prompt, plugin confirms and tests keep the
     * fail-closed `false` default. Only `true` can become the pane's
     * `waiting_input`.
     */
    agentInputWait = false,
  ): Promise<TuiQuestionAnswer[]> {
    // M6 UX PR1: a foreground Question is a real Host modal and wins the seat
    // over the Client-local Exit Choice.
    this.pickersHost.preemptClientExitChoice()
    // A disposed surface must never leave the caller hanging: settle
    // rejected immediately (M0 stale-generation contract — the runner's
    // questions provider may fire during exit teardown).
    if (this.disposed) {
      return Promise.reject(cancellationError('question flow cancelled'))
    }
    return new Promise<TuiQuestionAnswer[]>((resolve, reject) => {
      if (questions.length === 0) {
        resolve([])
        return
      }
      const state: QuestionState = {
        flow: new QuestionFlow(
          questions.map(question => ({
            id: question.id,
            question: question.question,
            ...question.header !== undefined ? { header: question.header } : {},
            ...question.detail !== undefined ? { detail: question.detail } : {},
            ...question.options !== undefined ? { options: question.options } : {},
            ...question.multiSelect !== undefined ? { multiSelect: question.multiSelect } : {},
            ...question.intent !== undefined ? { intent: question.intent } : {},
            ...question.masked !== undefined ? { masked: question.masked } : {},
          })),
          (answers) => this.settleQuestions(state, answers),
          () => this.settleQuestions(state, undefined),
          status?.onAnswerMutation,
          status?.onDraftChange,
          status?.initialDraft,
        ),
        suspendedOverlays: new Set(),
        resolve,
        reject,
        signal,
        agentInputWait,
        // The split navigation hint paints only for a LIVE forwarded wait
        // (the Agent is blocked on THIS answer); a continued late-answer form
        // or a Client-local ask never carries the fact.
        ...status === undefined
          ? (agentInputWait ? { status: { navigationEligible: true } } : {})
          : {
            status: agentInputWait ? { ...status, navigationEligible: true } : status,
          },
      }
      state.flow.setStatus(state.status)
      if (signal?.aborted === true) {
        reject(cancellationError('question flow aborted'))
        return
      }
      if (signal !== undefined) {
        const onAbort = (): void => {
          try {
            this.abortQuestion(state)
          } catch (error) {
            this.routeTerminalSettlementFailure('question abort settlement', error)
          }
        }
        state.onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }
      // One flow on screen at a time; concurrent requests queue FIFO and
      // show when the active one settles (an overwrite would orphan the
      // first promise forever — its identity guard would refuse to settle).
      if (this.activeQuestions === undefined) {
        this.presentQuestion(state)
      } else {
        this.questionQueue.push(state)
      }
    })
  }

  /**
   * The plan-review inspection (FR7 A4): a ONE-SHOT read-only viewport
   * request. It resolves the OFFICIAL `intent.callId` against the CURRENT
   * mounted transcript (native `tool.callId` or a nested PTC `subCallId`),
   * commits a DEDICATED one-shot presentation (the located card and its
   * hiding ancestors open exactly like a search navigation, through the SAME
   * reveal path resolution — no search target, no synthetic match, no second
   * ScrollView), scrolls the same fullscreen viewport to the card's measured
   * row, and reports whether the locate was PROVEN. Every failed proof rolls
   * the presentation back before returning, so the caller's fallback never
   * inherits a half-applied reveal.
   *
   * The locate requires BOTH identities: the official Question's Session and
   * the current display subject's Session must be known and equal; an unknown
   * identity is not a proven locate (fail closed to the detail fallback).
   */
  /**
   * The read-only admission BOTH the Fullscreen inspection and the Regular
   * card-presence probe share: the flow is still the live seat owner AND the
   * official Question's Session is provably the CURRENT display subject. An
   * unknown identity on either side fails closed — a card in some other
   * Session is never "the plan above", and the question's own detail stays the
   * reading entry in the exception.
   */
  private planReviewTargetAdmitted(state: QuestionState, reviewSessionId: string | undefined): boolean {
    if (this.activeQuestions !== state) return false
    const displaySubject = this.statusStore.snapshot().view.subject
    const displaySessionId = displaySubject.kind === 'main'
      ? this.mainSessionIdText
      : this.displaySubjectPresentation?.sessionId
    if (reviewSessionId === undefined || displaySessionId === undefined) return false
    return reviewSessionId === displaySessionId
  }

  /**
   * Locate one OFFICIAL plan tool card in the CURRENT mounted transcript by
   * the official `intent.callId` (a native `tool.callId`, or a nested PTC
   * `subCallId` — the sub-call renders INSIDE its root card, so the reveal
   * targets the ROOT message plus the child id). Local, read-only, no
   * scroll and no presentation write: the Fullscreen inspection and the
   * Regular card-presence probe share this ONE identity lookup.
   */
  private locatePlanCard(callId: string): { card: TranscriptMessage; ptcSubCallId?: string } | undefined {
    let ptcSubCallId: string | undefined
    const matches = (tool: Extract<TranscriptMessage, { kind: 'tool' }>): boolean => {
      if (tool.name !== 'exit_plan_mode') return false
      if (tool.callId === callId) return true
      if (tool.subCallId === callId) {
        ptcSubCallId = callId
        return true
      }
      return false
    }
    const find = (messages: readonly TranscriptMessage[]): TranscriptMessage | undefined => {
      for (const message of messages) {
        if (message.kind === 'tool') {
          if (matches(message)) return message
          const nested = find(message.subCalls ?? [])
          if (nested !== undefined) return message
        }
      }
      return undefined
    }
    const card = find(this.messages)
    return card === undefined ? undefined : { card, ...(ptcSubCallId === undefined ? {} : { ptcSubCallId }) }
  }

  private inspectPlanReview(state: QuestionState, reviewSessionId: string | undefined): boolean {
    const question = state.flow.planReviewQuestionForHost()
    const callId = question?.intent?.callId
    if (question === undefined || callId === undefined || callId === '') return false
    // Currentness + identity admission: the flow must still be the live seat
    // owner AND the official Question's Session must prove it is the current
    // display subject (the SAME admission the card-presence probe uses).
    if (!this.planReviewTargetAdmitted(state, reviewSessionId)) return false
    // A locate without a fullscreen viewport has nothing to address.
    const scroll = this.fullscreenScroll
    if (scroll === undefined) return false
    const located = this.locatePlanCard(callId)
    if (located === undefined) return false
    const { card, ptcSubCallId } = located
    // An EXPLICIT new View supersedes an earlier user collapse of this card
    // (the user is asking to see the plan again). The collapse marker is
    // dropped here; a collapse made DURING the new reading lease still wins
    // (the reveal predicates honor it), so a repaint never fights the user.
    if (this.expandedOverride.get(card) === false) this.transcriptDisclosure.deleteExpandedOverride(card)
    // A plan View never edits the SEARCH request's suppression record: a child
    // the user collapsed under search stays collapsed for search after this
    // lease ends (the plan lease ignores that record while it is active).
    // Commit the one-shot presentation and re-project: the card and the
    // hiding ancestors open, and (for a PTC target) the nested child opens.
    this.planInspection = ptcSubCallId === undefined
      ? { message: card }
      : { message: card, subCallId: ptcSubCallId }
    this.planReviewRegularReveal = false
    this.planReviewRevealPending = false
    this.transcriptViewport.clearFocusLiveHeightState()
    this.transcriptProjection.rebuildMessages('focus-disclosure')
    // Prove the target's real rendered row in the fresh row map; a failure
    // ROLLS THE PRESENTATION BACK so the fallback inherits nothing.
    let docRow = 0
    let cardEntry: (typeof this.messageRows)[number] | undefined
    for (const entry of this.messageRows) {
      if (entry.message === card) { cardEntry = entry; break }
      docRow += entry.height
    }
    if (cardEntry === undefined) {
      this.releasePlanInspectionReveal()
      return false
    }
    // A PTC target is located INSIDE the root card: scroll to the CHILD's own
    // measured row (the root's program body / earlier siblings may be long),
    // never merely to the root card's top. The child's hit is the same
    // geometry the disclosure/hit map uses; an unproven child fails closed.
    if (ptcSubCallId !== undefined) {
      const hit = cardEntry.subCallHits?.find(candidate => candidate.subCallId === ptcSubCallId)
      if (hit === undefined) {
        this.releasePlanInspectionReveal()
        return false
      }
      docRow += hit.top
    }
    scroll.updateLayout(this.transcriptContentHeight, scroll.viewportHeight, () => this.requestRender())
    const targetStart = this.transcriptWelcomeHeight + docRow
    scroll.scrollTo(Math.max(0, targetStart - Math.floor(scroll.viewportHeight / 3)), { disableFollow: true })
    this.requestRender()
    return true
  }

  /** Release the plan inspection's one-shot presentation (reading-step Esc
   * back, a failed locate, or the question settling): the located card keeps
   * any user-opened disclosure, but the QUESTION never leaves a pinned reveal
   * or a forced PTC expansion behind. Presentation-only. */
  private releasePlanInspectionReveal(): void {
    if (this.planInspection === undefined) return
    this.revokePlanInspectionLease()
    this.transcriptProjection.rebuildMessages('focus-disclosure')
  }

  /** Drop the one-shot plan inspection lease WITHOUT rebuilding: callers that
   * already batch a disclosure transaction (Focus/Work/cluster/message
   * toggles) rebuild once themselves. */
  private revokePlanInspectionLease(): void {
    this.planReviewRegularReveal = false
    this.planReviewRevealPending = false
    if (this.planInspection === undefined) return
    this.planInspection = undefined
    // The search navigation's explicit collapses are a DIFFERENT request's
    // state and survive a plan View/reading/settlement untouched (the plan
    // lease writes no search suppression of its own).
    this.transcriptViewport.clearFocusLiveHeightState()
  }

  /** The ONE-SHOT plan inspection presentation (FR7 A4): the card the current
   * reading step is located on, plus the PTC child that must open inside it.
   * Presentation-only display state; it never enters the question, the wire or
   * the transcript corpus, and it is released by the reading step / settle /
   * a failed locate / a session switch. */
  private planInspection: { readonly message: TranscriptMessage; readonly subCallId?: string } | undefined

  private planReviewRegularReveal = false

  private planReviewRevealPending = false

  /** Mount one flow into the editor seat and make it the active one. Every
   * step below that can run a synchronous callback is followed by an identity
   * fence: a flow that a callback preempted, replaced or cancelled must never
   * mount, focus or publish its frame (Phase 3A / PR-B §B2/§B5). */
  private presentQuestion(state: QuestionState): void {    // Phase 3B / B1-A modal precedence: leave the Job workspace BEFORE the
    // question claims the seat (`activeQuestions` below), so the flow mounts and
    // focuses on the restored surface — never on a screen the workspace still
    // owns, and never with the Job swallowing the user's answer keys. The
    // abandonment refuses NEW workspace leases across its callbacks, so a
    // callback can never lease a screen the question would then be invisible
    // behind.
    this.workspaceLeaseHost.abandonWorkspaceForBlockingOwner()
    // The abandonment above runs the workspace's owner callback, which can
    // synchronously present a NEWER Question. That newer flow already owns the
    // seat, and a callback's newer operation always wins: this OLDER request
    // joins the existing FIFO instead of overwriting it, so both promises keep a
    // live owner and neither flow is clobbered (the queue advances through the
    // ONE handover authority when the newer flow settles).
    if (this.activeQuestions !== undefined) {
      this.questionQueue.push(state)
      return
    }
    // M6: a question owns the seat now — any pending leader sequence is
    // cancelled (focus-transition cancellation).
    this.keybindings.cancelLeader()
    // B4-B: a blocking owner retires the on-demand Task Quick at its
    // composition commit (main-plan §5), BEFORE the question claims the seat
    // — the band must not outlive its keyboard ownership.
    this.leaveTaskQuick()
    this.clearModalPeekState()
    this.clearFullscreenPointerGestures()
    // Set the active flow BEFORE touching overlays: showOverlayOnHost and
    // the suspension bookkeeping branch on it — and the optional seat tenant
    // must be PARKED before the Save Location handoff below can run any
    // focus/Broker callback, so no transient ACTIVE → PARK round trip (and no
    // save-settle restore of the tenant) is observable.
    const previousSaveLocation = this.activeSaveLocation
    this.activeQuestions = state
    // Whether THIS presentation still owns the seat when its park fails. A
    // cleanup callback may already have settled it through the normal abort path,
    // which handed the seat — and with it the queue authority — to a NEWER
    // successor: that successor's own release owns the FIFO advance, so this
    // rollback must never dequeue a queued flow over it.
    let ownsSeatAtRollback = false
    // Parking re-projects the seat and may RETIRE a stale tenant, whose caller
    // cleanup can throw (rolled back below) or synchronously settle/replace
    // THIS flow: never continue into a suspension/seat mount for a dead flow.
    this.parkOptionalSeatOrRollback(
      // A legally queued successor takes the seat through the ONE queue authority;
      // only without one are the roots this state acquired handed back. The
      // successor is dequeued and handed over in ONE rollback step, and the
      // handover's own initial suspension is owned by `handOverQuestion` (this
      // presentation never reached its suspension).
      () => {
        if (!ownsSeatAtRollback) return
        const next = this.shiftLiveQuestion()
        if (next === undefined) this.releaseAbandonedSuspension(state)
        else this.handOverQuestion(state, next)
      },
      [
        () => { state.settled = true },
        () => releaseAbortBinding(state),
        // The identity fenced slot clear — and the ONE fact the abandonment
        // decision above reads: whether this flow was still the seat owner when
        // its park failed (a callback that already handed over to a newer
        // successor leaves that successor's slot untouched).
        () => {
          ownsSeatAtRollback = this.activeQuestions === state
          if (ownsSeatAtRollback) this.activeQuestions = undefined
        },
      ],
    )
    if (this.abandonIfDead(this.questionFlowIsLive(state), state)) return
    // A Host question is authoritative over a Client-local Save Location
    // prompt: presenting a question settles the prompt as cancelled (the
    // caller's owned workflow classifies it and notifies nothing). The save
    // settle HANDS OFF its suspension graph to this flow instead of restoring
    // the seat/focus/roots (Phase 3A / PR-B §B2), and it re-reads the live
    // question identity: a callback that already settled this flow makes the
    // handoff a no-op and the settle falls back to its own safe restoration.
    if (previousSaveLocation !== undefined) {
      this.settleSaveLocation(previousSaveLocation, { kind: 'cancelled' }, state)
      // The prompt's disposal aborts its completion port, whose subscribers can
      // synchronously cancel THIS flow (or open a newer one): a dead flow must
      // never mount a frame.
      if (this.abandonIfDead(this.questionFlowIsLive(state), state)) return
    }
    this.projectActivity()
    if (this.abandonIfDead(this.questionFlowIsLive(state), state)) return
    // A question is a logical capturing modal: the broker directly suspends
    // every visible logical ROOT (hidden, topology intact) until the flow
    // settles. Child topology, focus intent and z-order stay in the broker.
    this.overlayBroker.suspendVisibleRoots(state)
    // The suspension hands the keyboard to the seat owner and may fire a plugin
    // focus/blur callback: re-read the identity before building the frame.
    if (this.abandonIfDead(this.questionFlowIsLive(state), state)) return
    this.revealPlanReviewCardOnRegular(state)
    if (this.abandonIfDead(this.questionFlowIsLive(state), state)) return
    this.installPlanReviewSeam(state)
    state.flow.onTogglePeek = () => this.toggleModalPeek()
    state.flow.onCopyMarkdown = () => this.copyActiveModalMarkdown()
    const frame = new QuestionFrame(
      state.flow,
      () => this.terminal.rows,
      () => this.fullscreen !== undefined,
      () => this.modalPeek?.kind === 'question' && this.modalPeek.owner === state,
    )
    state.frame = frame
    // Re-vendor lifecycle follow-up P1: the flow only PROJECTS into the
    // seat — the previous occupant (the editor's compiled component) stays
    // ALIVE but detached; the non-owning replace() never disposes it (a
    // disposed component tree would render empty after the round-trip).
    this.editorSeat.replace(frame)
    this.syncQueueLayout(this.terminal.columns, this.terminal.rows)
    const screen = this.activeScreen
    screen.setFocus(frame)
    // The focus transition runs the previous owner's onBlur: a newer operation
    // it started (a settle, a replacement, a disposal) owns the final state.
    if (this.abandonIfDead(this.questionFlowIsLive(state), state)) return
    // The question flow owns the seat (follow-up P1).
    this.setFocusSeat('overlay')
    // PR-D (external review P2): the seat occupant just changed height, so the
    // fullscreen widget grant and the footer capacity are stale — go through
    // the HOST render funnel (syncSurfaceGeometry → syncLiveWidgetBudget, then
    // the footer recompose) instead of painting the raw screen. A capturing
    // overlay was already focused in the reported sequence, so
    // setFocusSeat('overlay') above is a no-op and this is the ONLY budget
    // sync the replacement gets.
    this.requestRender()
  }

  private revealPlanReviewCardOnRegular(state: QuestionState, rebuild = true): void {
    if (this.fullscreen !== undefined) return
    const callId = state.flow.planReviewQuestionForHost()?.intent?.callId
    if (callId === undefined || callId === '') {
      this.planReviewRevealPending = true
      return
    }
    if (!this.planReviewTargetAdmitted(state, state.status?.reviewSessionId)) {
      this.planReviewRevealPending = true
      return
    }
    const located = this.locatePlanCard(callId)
    if (located === undefined) {
      this.planReviewRevealPending = true
      return
    }
    this.planReviewRevealPending = false
    this.planInspection = located.ptcSubCallId === undefined
      ? { message: located.card }
      : { message: located.card, subCallId: located.ptcSubCallId }
    this.planReviewRegularReveal = true
    this.transcriptViewport.clearFocusLiveHeightState()
    if (rebuild) this.transcriptProjection.rebuildMessages('focus-disclosure')
  }

  private syncPlanReviewRevealToSurface(): void {
    if (this.fullscreen !== undefined) {
      if (this.planReviewRegularReveal) this.revokePlanInspectionLease()
      return
    }
    const state = this.activeQuestions
    if (state === undefined || !this.questionFlowIsLive(state)
      || !state.flow.isPlanReviewFlow() || this.planInspection !== undefined) return
    this.revealPlanReviewCardOnRegular(state, false)
  }

  /** Install (or clear) the plan-review host seam on ONE flow. Every mount
   * path uses this: a directly presented question AND a queued successor handed
   * over after a settle. The capability is a LIVE probe (the View row reflects
   * the current Fullscreen executability) and the reading step drives the SAME
   * transcript ScrollView; Regular installs the same one-shot reveal at
   * presentation so the running plan card is readable above the seat. Leaving
   * the step (or settling) releases the presentation. */
  private installPlanReviewSeam(state: QuestionState): void {
    if (!state.flow.isPlanReviewFlow()) {
      state.flow.setPlanInspection(undefined)
      this.planReviewRevealPending = false
      return
    }
    state.flow.setPlanInspection({
      canInspect: () => this.fullscreen !== undefined,
      inspect: () => this.inspectPlanReview(state, state.status?.reviewSessionId),
      // Local card-readability probe: the SAME read-only Session/currentness
      // admission as the inspection, then the official callId identity lookup
      // AND the effective expansion. A card that exists but is folded is not
      // the "plan above in terminal history" that Regular's guidance line
      // names; an identity mismatch/unknown, no card or a folded card means
      // the question's own full text is the reading path.
      cardPresent: () => {
        const callId = state.flow.planReviewQuestionForHost()?.intent?.callId
        if (callId === undefined || callId === '') return false
        if (!this.planReviewTargetAdmitted(state, state.status?.reviewSessionId)) return false
        const located = this.locatePlanCard(callId)
        if (located === undefined) return false
        return this.transcriptDisclosure.effectiveMessageExpanded(located.card, this.expandBoundary(), this.userExpandBoundary())
      },
    })
    state.flow.onPlanReadingScroll = (direction, page) => {
      const pageDelta = Math.max(1, (this.fullscreenScroll?.viewportHeight ?? 1) - 1)
      this.scrollFullscreenTranscriptBy(direction * (page ? pageDelta : 1))
    }
    // Home/End use the existing ScrollView owners (never a second viewport or
    // a guessed row): the reading lease forwards the jump, the host clamps.
    state.flow.onPlanReadingEdge = (edge) => {
      this.scrollFullscreenTranscriptEdge(edge)
    }
    state.flow.onPlanReadingEnd = () => this.releasePlanInspectionReveal()
  }

  /** Abort one flow (its signal fired). The ACTIVE flow settles rejected
   * and the queue advances; a QUEUED flow is removed from the queue and
   * rejected without ever being presented (the settle identity guard
   * would otherwise drop it silently and leave its promise pending). */
  private abortQuestion(state: QuestionState): void {
    if (state.settled === true) return
    if (this.activeQuestions === state) {
      this.settleQuestions(state, undefined)
      return
    }
    state.settled = true
    if (state.onAbort !== undefined && state.signal !== undefined) {
      state.signal.removeEventListener('abort', state.onAbort)
    }
    const index = this.questionQueue.indexOf(state)
    if (index !== -1) this.questionQueue.splice(index, 1)
    state.reject(cancellationError('question flow cancelled'))
  }

  /** Cancel every pending flow: each promise rejects exactly once. */
  private cancelQuestionFlows(): void {
    for (const state of [...this.questionQueue]) this.abortQuestion(state)
    if (this.activeQuestions !== undefined) {
      this.settleQuestions(this.activeQuestions, undefined)
    }
  }

  /** Route a key while a question flow is showing; the Host inspection
   * exception is handled immediately before this all-key modal owner. */
  private handleQuestionKey(data: string): TuiInputListenerResult {
    const state = this.activeQuestions
    if (state === undefined) return undefined
    state.flow.handleInput(data)
    this.requestRender()
    return { consume: true }
  }

  /**
   * Phase 3A / PR-B: take the next LIVE queued Question flow, skipping entries a
   * callback already settled. Together with `handOverQuestion` this is the ONE
   * queue authority: the normal settlement AND a failed presentation's rollback
   * use it, so a legally queued flow can never be stranded by a caller cleanup
   * failure. The DEQUEUE and the handover are deliberately separate steps: every
   * caller commits the successor fact BEFORE the handover runs, so a throwing
   * handover (which has already installed that successor) can never be mistaken
   * for "there was no successor".
   */
  private shiftLiveQuestion(): QuestionState | undefined {
    let next: QuestionState | undefined
    do {
      next = this.questionQueue.shift()
    } while (next !== undefined && next.settled === true)
    return next
  }

  /**
   * Hand the seat, the suspension graph and the focus order to the next flow.
   * Ownership TRANSFER: the editor and the suspended overlays are never restored
   * between two queued flows (a restore would flash the editor row and reveal
   * overlays that must stay hidden under the question).
   */
  private handOverQuestion(settled: QuestionState, target: QuestionState): void {
    // Ownership transfer: the seat and the suspended overlays pass to the
    // next flow directly — the editor and the overlays are NEVER restored
    // between two queued flows (a restore would flash the editor row and
    // reveal overlays that must stay hidden under the question).
    runSyncDisposalSteps('question settlement handover', [
      // The successor inherits every root the predecessor's modal already owns
      // (UNION in place, never dropped) and then takes its OWN suspension below
      // over whatever is STILL visible. "Has a frame" is NOT the same fact as "its
      // initial suspension completed": a predecessor can be superseded WHILE its
      // suspension is running (a root's `onBlur` aborts it), by which time its
      // frame exists but its roots are neither hidden nor resumed — a successor
      // that trusted that frame would leave them painted under itself, and the
      // superseded suspension skips its remaining hides once the set was handed
      // over. Re-suspending the visible set here closes both: already hidden roots
      // are filtered by visibility (no re-suspension, no focus move), and a root a
      // callback re-showed while the modal owned the seat is hidden exactly like
      // at a fresh presentation.
      () => this.clearModalPeekState(),
      () => {
        for (const handle of settled.suspendedOverlays) target.suspendedOverlays.add(handle)
        settled.suspendedOverlays = new Set()
      },
      () => { target.flow.setStatus(target.status) },
      // A QUEUED successor gets its own plan-review host seam: without this a
      // queued plan-review question would mount with no live View capability
      // (the decision list would silently drop to Keep/Approve).
      () => this.installPlanReviewSeam(target),
      () => {
        target.flow.onTogglePeek = () => this.toggleModalPeek()
        target.flow.onCopyMarkdown = () => this.copyActiveModalMarkdown()
      },
      () => {
        const frame = new QuestionFrame(
          target.flow,
          () => this.terminal.rows,
          () => this.fullscreen !== undefined,
          () => this.modalPeek?.kind === 'question' && this.modalPeek.owner === target,
        )
        target.frame = frame
        // Re-vendor lifecycle follow-up P1: the next flow only PROJECTS
        // into the seat — the settled flow's frame is simply unmounted
        // (its lifetime belongs to the settled question state, never the
        // seat).
        this.editorSeat.replace(frame)
      },
      () => { this.activeQuestions = target },
      // The successor's OWN initial suspension over the still-visible roots. It
      // runs AFTER the successor is committed as the live owner, so a callback it
      // fires (the seat-owner focus transition) observes the successor, never the
      // abandoned predecessor.
      () => this.overlayBroker.suspendVisibleRoots(target),
      // That suspension hands the keyboard to the seat owner and may fire a focus
      // / blur callback that settles or replaces THIS successor — the same window
      // `presentQuestion` fences after its own suspension. Only a STILL-live
      // successor may take the keyboard and publish its own seat: a superseded one
      // hands back the suspension it still owns (its successor already took the
      // graph) and must never re-focus its retired frame over the newer owner.
      () => { this.abandonIfDead(this.questionFlowIsLive(target), target) },
      () => { if (this.questionFlowIsLive(target)) this.activeScreen.setFocus(target.frame!) },
      // The next queued flow owns the seat (follow-up P1).
      () => { if (this.questionFlowIsLive(target)) this.setFocusSeat('overlay') },
      () => { if (this.questionFlowIsLive(target)) this.revealPlanReviewCardOnRegular(target) },
      // The wait that owns the surface CHANGED — a different flow, possibly
      // with a different `agentInputWait` — while the phase stays
      // `waiting-question`, so the activity projection (and with it the
      // effective pane state) must be re-derived here, exactly like the
      // final-restoration branch.
      () => this.projectActivity(),
      // PR-D (external review P2): the handover installed a DIFFERENT
      // QuestionFrame in the seat (its height can differ) while the seat
      // stays 'overlay', so this is the only place that can re-derive the
      // widget grant and the footer capacity — through the HOST render
      // funnel, not the raw screen.
      () => this.syncQueueLayout(this.terminal.columns, this.terminal.rows),
      () => this.requestRender(),
    ])
  }

  /** Resolve the question flow with its answers, or reject on cancel/abort. */
  private settleQuestions(state: QuestionState, answers: TuiQuestionAnswer[] | undefined): void {
    if (this.activeQuestions !== state || state.settled === true) return
    // SB-3: a HUMAN answer must pass the invocation's commit admission in this
    // exact synchronous stack. A refusal is not a user settlement: nothing is
    // latched, nothing is answered, and the flow is left to its own lifetime.
    if (answers !== undefined && state.status?.commit !== undefined && !state.status.commit()) {
      this.notify(SESSION_ARCHIVE_ANSWER_REFUSED_NOTICE, 'info')
      return
    }
    state.settled = true
    // The successor the LIVE queue yielded, recorded BEFORE the handover runs.
    let handover: QuestionState | undefined
    // M3-6 PR3: the pre-handover presentation cleanup is NON-TRUNCATING; the
    // handover decision reads the LIVE queue AFTER those callbacks (so a queued
    // request synchronously cancelled/enqueued by a callback is respected and
    // never mounted from a stale snapshot); and the caller's promise settlement
    // is a final OBLIGATION step of the SAME batch.
    runSyncDisposalSteps('question settlement', [
      () => this.keybindings.cancelLeader(),
      // FR7: a settling plan-review releases its temporary reveal grant and
      // forced PTC expansion (the question must never leave a pinned reveal
      // behind; user-opened disclosures are untouched by this).
      () => { if (state.flow.isPlanReviewFlow()) this.releasePlanInspectionReveal() },
      // M3-3B park/reopen: the owner receives the flow's FINAL local progress
      // before the seat is torn down, so parking a continued Question keeps the
      // user's answers, free text and current question exactly as they left them
      // (a mutation-time notification alone would miss tab/page moves).
      () => state.status?.onDraftChange?.(state.flow.draftSnapshot()),
      () => this.clearModalPeekState(),
      () => this.clearFullscreenPointerGestures(),
      () => {
        if (state.onAbort !== undefined && state.signal !== undefined) {
          state.signal.removeEventListener('abort', state.onAbort)
        }
      },
      // LIVE handover decision: the queue is read AFTER the cleanup callbacks
      // above, so a request they synchronously enqueued (or cancelled) is
      // respected. A queued request whose signal was synchronously aborted by one
      // of them is already settled (its abort listener fired) — skipped instead
      // of mounting a cancelled flow the seat could never settle again.
      () => { handover = this.shiftLiveQuestion() },
      // The successor fact is committed BEFORE the handover runs: a throwing
      // handover step (a focus/onBlur callback, the render funnel) has already
      // installed and logically committed that successor, so "the handover
      // returned normally" must never be the discriminator — the restoration
      // below would otherwise clear the live successor and strand its promise.
      () => { if (handover !== undefined) this.handOverQuestion(state, handover) },
      () => {
        if (handover !== undefined) return
          // Final restoration: the editor FIRST, then the suspended overlays —
          // a restored capturing overlay focuses itself through
          // setHidden(false), so the editor must not be re-focused afterwards.
          // M9: restore the CURRENT seat occupant (an ACTIVE optional tenant,
          // else the host default or plugin editor). Re-vendor lifecycle
          // follow-up P1: the flow releases the seat BEFORE the mount —
          // mountSeatChild() derives the occupant from the LIVE owner, so the
          // release must precede it or the editor would never remount
          // (plan §2.6). Phase 3A / PR-B: the optional tenant is restored only
          // here (the LAST blocker left) and only when its subject is still
          // current; a synchronously opened newer blocking owner keeps it
          // PARKED and is projected instead.
          runSyncDisposalSteps('question settlement restoration', [
            () => { this.activeQuestions = undefined },
            () => this.maybeRestoreOptionalSeat(),
            () => this.mountSeatChild(),
            // M9 (round-1 finding 5): focus the LIVE seat owner (the ACTIVE
            // optional tenant or the host/plugin editor) as the fallback — a
            // restored capturing overlay re-claims the keyboard through the
            // broker restore, and a callback of this SAME batch that already
            // opened one keeps it (Phase 3A / PR-B: the live owner wins).
            () => this.focusSeatFallback(),
            // The broker restores the directly suspended roots with their OWN
            // focus intent; the previously focused one reclaims the keyboard.
            () => this.overlayBroker.resumeSuspendedRoots(state),
            () => this.projectActivity(),
            // PR-D (external review P2): the editor is back in the seat, so the
            // widget grant may GROW again — re-derive it (and the footer
            // capacity) through the host render funnel.
            () => this.syncQueueLayout(this.terminal.columns, this.terminal.rows),
            () => this.requestRender(),
          ])
      },
      () => settle(state, answers),
    ])
  }

  /**
   * M3-6 PR3: contain a terminal callback's settlement failure. An
   * `AbortSignal` listener is invoked by the EventTarget dispatcher, so a throw
   * there becomes a next-tick `uncaughtException` that the caller's synchronous
   * batch cannot collect. Route it to the OWNED diagnostic sink the runner
   * attaches (never a silent drop); a bare headless TuiApp with no sink
   * re-raises it asynchronously instead of swallowing it.
   *
   * The route uses `runOwned`'s `onResult` PRIMARY-failure path deliberately: a
   * result-consumer failure is classified with cancellation DISABLED, so an
   * AbortError/`ABORT_ERR`-shaped cleanup failure is still recorded as an error
   * — the task-local `isCancellation` predicate cannot override the built-in
   * error-shape classifier (a cleanup failure is never a user cancellation).
   */
  private routeTerminalSettlementFailure(label: string, error: unknown): void {
    const runOwned = this.events.runOwned
    if (runOwned !== undefined) {
      runOwned(label, (): void => {}, { onResult: () => { throw error } })
      return
    }
    queueMicrotask(() => { throw error })
  }

  /**
   * Ask the user where a Client-local artifact should be saved (Pre-Stage-D
   * export convergence): a narrow directory chooser in the editor seat with
   * a FIXED filename. This is filesystem UI, NOT an agent question — it never
   * goes through TuiQuestion / QuestionFlow / askQuestions.
   * @param request - the prompt title, the fixed filename and the initial
   *   directory value.
   * @param deps - the Client-local filesystem facts (resolution, validation,
   *   collision check, directory completion).
   * @param signal - optional abort; settles the prompt as cancelled (the
   *   caller's owned workflow classifies it and notifies nothing).
   * @returns the selected directory, or cancelled.
   */
  askSaveLocation(
    request: SaveLocationRequest,
    deps: SaveLocationDeps,
    signal?: AbortSignal,
  ): Promise<SaveLocationResult> {
    // A disposed surface must never leave the caller hanging: settle
    // rejected immediately (the same stale-generation contract as
    // askQuestions).
    if (this.disposed) {
      return Promise.reject(cancellationError('save location cancelled'))
    }
    return new Promise<SaveLocationResult>((resolve, reject) => {
      // The abort fact is re-read through this accessor: a synchronous callback
      // run by the workspace abandonment below can abort the request, and a
      // narrowed property read could not observe it.
      const isAborted = (): boolean => signal?.aborted === true
      // ONE refusal ladder, evaluated BEFORE the prompt is constructed and
      // RE-EVALUATED after the workspace abandonment below: a synchronous
      // callback that creates a NEWER blocking owner always wins, so this request
      // is refused (and no prompt is ever constructed) instead of replacing the
      // newer owner's seat or mounting behind its input routing. A rejection
      // BEFORE construction is deliberate: a refused request must never start the
      // prompt's completion work (the component's async refresh would otherwise
      // stay live with no owner to dispose it).
      const refusal = (): string | undefined => {
        if (isAborted()) return 'save location aborted'
        if (this.activeSaveLocation !== undefined) return 'a save location prompt is already active'
        if (this.activeQuestions !== undefined || this.approvals.isActive()) {
          return 'a host question or approval is active'
        }
        return undefined
      }
      const earlyRefusal = refusal()
      if (earlyRefusal !== undefined) {
        reject(cancellationError(earlyRefusal))
        return
      }
      // Phase 3B / B1-A modal precedence: leave the Job workspace BEFORE the
      // prompt state (and its frame) exists, so the Save Location prompt mounts
      // on the restored surface and the workspace can never swallow its keys. The
      // abandonment refuses NEW workspace leases across its callbacks, so a
      // callback can never lease a screen the prompt would then be invisible
      // behind.
      this.workspaceLeaseHost.abandonWorkspaceForBlockingOwner()
      if (this.disposed) {
        // The abandonment disposed the surface: the caller must never hang.
        reject(cancellationError('save location cancelled'))
        return
      }
      const lateRefusal = refusal()
      if (lateRefusal !== undefined) {
        reject(cancellationError(lateRefusal))
        return
      }
      const state: SaveLocationState = {
        prompt: new SaveLocationPrompt(
          request,
          deps,
          (result) => this.settleSaveLocation(state, result),
        ),
        suspendedOverlays: new Set(),
        resolve,
        reject,
        signal,
      }
      state.prompt.onChange = () => this.requestRender()
      if (signal !== undefined) {
        const onAbort = (): void => {
          try {
            this.cancelSaveLocation(state)
          } catch (error) {
            this.routeTerminalSettlementFailure('save location abort settlement', error)
          }
        }
        state.onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.presentSaveLocation(state)
    })
  }

  /** Mount one Save Location prompt into the editor seat and make it the
   * active one. */
  private presentSaveLocation(state: SaveLocationState): void {
    // A prompt owns the seat now: any pending leader sequence is cancelled
    // (focus-transition cancellation).
    this.keybindings.cancelLeader()
    this.clearModalPeekState()
    // B4-B: a blocking owner retires the on-demand Task Quick at its
    // composition commit (main-plan §5).
    this.leaveTaskQuick()
    this.activeSaveLocation = state
    // Phase 3A / PR-B: the logical blocking intent is already committed above,
    // so PARK the optional tenant BEFORE the prompt mounts/focuses — the tenant
    // must never be a keyboard target while the prompt owns the seat. A
    // throwing stale-tenant cleanup rolls the intent back (and releases the
    // prompt) instead of leaving an unpresented owner behind.
    this.parkOptionalSeatOrRollback(
      // A Save Location has no queue: only hand back what the failed prompt
      // acquired.
      () => this.releaseAbandonedSuspension(state),
      [
        () => { state.settled = true },
        () => releaseAbortBinding(state),
        () => { if (this.activeSaveLocation === state) this.activeSaveLocation = undefined },
        () => state.prompt.dispose(),
      ],
    )
    // Mirror of `presentQuestion`: every step below that can run a synchronous
    // callback is followed by an identity fence, so a cleanup callback that
    // cancels or replaces THIS prompt can never mount a dead frame or hide a
    // live overlay root into its own dead suspension set.
    if (this.abandonIfDead(this.saveLocationFlowIsLive(state), state)) return
    this.projectActivity()
    if (this.abandonIfDead(this.saveLocationFlowIsLive(state), state)) return
    // The prompt is a logical capturing modal: the broker directly suspends
    // every visible logical ROOT (topology intact) until it settles.
    this.overlayBroker.suspendVisibleRoots(state)
    if (this.abandonIfDead(this.saveLocationFlowIsLive(state), state)) return
    const frame = new SaveLocationFrame(state.prompt)
    state.frame = frame
    // The prompt only PROJECTS into the seat — the previous occupant (the
    // editor's compiled component) stays ALIVE but detached; the non-owning
    // replace() never disposes it (the same rule as the question flow).
    this.editorSeat.replace(frame)
    const screen = this.activeScreen
    screen.setFocus(frame)
    if (this.abandonIfDead(this.saveLocationFlowIsLive(state), state)) return
    this.setFocusSeat('overlay')
    // The Save Location capture writes NO ActivityStatus section of its own
    // (unlike Question/Approval, which project through projectActivity), so
    // the footer hint refresh is owned HERE: after `activeSaveLocation` and
    // the seat/focus commit, recompose from the CURRENT state. Never rely on
    // a focus-seat transition happening to re-render (a seat that is already
    // 'overlay' would skip it and keep a stale `↓ view`).
    this.renderFooter()
    // PR-D (external review P2): the seat occupant changed height (a
    // Save Location frame is not the editor), so the widget grant and the
    // footer capacity must be re-derived through the HOST render funnel — the
    // raw screen render would leave both stale. Same rule as presentQuestion.
    this.requestRender()
  }

  /** Abort one prompt (its signal fired): the active prompt settles
   * rejected. */
  private cancelSaveLocation(state: SaveLocationState): void {
    if (state.settled === true) return
    if (this.activeSaveLocation === state) {
      this.settleSaveLocation(state, { kind: 'cancelled' })
      return
    }
    state.settled = true
    if (state.onAbort !== undefined && state.signal !== undefined) {
      state.signal.removeEventListener('abort', state.onAbort)
    }
    state.reject(cancellationError('save location cancelled'))
  }

  /** Cancel the active prompt (surface stop/teardown). */
  private cancelSaveLocationPrompt(): void {
    if (this.activeSaveLocation !== undefined) {
      this.settleSaveLocation(this.activeSaveLocation, { kind: 'cancelled' })
    }
  }

  /** Route a key while a Save Location prompt is showing; every key is
   * consumed. */
  private handleSaveLocationKey(data: string): TuiInputListenerResult {
    const state = this.activeSaveLocation
    if (state === undefined) return undefined
    state.prompt.handleInput(data)
    this.requestRender()
    return { consume: true }
  }

  /**
   * Settle the prompt with its result (or cancelled), restoring the editor
   * seat and the suspended overlays.
   * @param handoffToQuestion - Phase 3A / PR-B: the Question flow that
   *   superseded this prompt. When it is STILL the live active flow, the
   *   prompt hands its suspension graph over instead of restoring the seat,
   *   the focus fallback and the broker roots (the question owns all three
   *   from here on). A callback that invalidated that flow in the meantime
   *   makes the handoff a no-op, so this settle takes its own safe
   *   restoration path instead of resurrecting a settled target.
   */
  private settleSaveLocation(
    state: SaveLocationState,
    result: SaveLocationResult,
    handoffToQuestion?: QuestionState,
  ): void {
    if (this.activeSaveLocation !== state || state.settled === true) return
    state.settled = true
    // The handoff decision is taken INSIDE the batch, AFTER the cleanup
    // callbacks: `state.prompt.dispose()` aborts the prompt's completion port,
    // whose subscribers can synchronously cancel or replace the flow that
    // superseded this prompt. Only a flow that is STILL the live, unsettled
    // active question may receive the suspension graph; a stale target makes
    // this settle take its own safe restoration path instead of resurrecting a
    // settled/dead presentation (Phase 3A / PR-B §B2/§B5).
    let handoffTaken = false
    // M3-6 PR3: the presentation/prompt cleanup is NON-TRUNCATING and the
    // caller's promise settlement is a final OBLIGATION step of the SAME batch
    // (notably independent of a throwing `state.prompt.dispose()`).
    runSyncDisposalSteps('save location settlement', [
      () => {
        if (state.onAbort !== undefined && state.signal !== undefined) {
          state.signal.removeEventListener('abort', state.onAbort)
        }
      },
      () => state.prompt.dispose(),
      // Final restoration: the editor FIRST, then the suspended overlays — a
      // restored capturing overlay focuses itself through setHidden(false), so
      // the editor must not be re-focused afterwards (the question-flow rule).
      () => { this.activeSaveLocation = undefined },
      () => {
        // Phase 3A / PR-B: the suspension ownership TRANSFERS to the question
        // that superseded this prompt — the roots stay hidden under it and are
        // revealed by ITS final settle. The seat remount, the focus fallback
        // and the broker resume below are skipped in that case.
        const target = handoffToQuestion
        if (target === undefined || this.disposed || this.activeQuestions !== target
          || target.settled === true) return
        handoffTaken = true
        // UNION, never replace: a callback inside this batch (for example the
        // prompt's completion-abort subscriber) may already have opened a NEWER
        // overlay that the broker appended to the flow's suspension set — those
        // roots must be resumed by the flow's own final settle, not stranded.
        for (const handle of state.suspendedOverlays) target.suspendedOverlays.add(handle)
        state.suspendedOverlays = new Set()
      },
      () => { if (!handoffTaken) this.maybeRestoreOptionalSeat() },
      () => { if (!handoffTaken) this.mountSeatChild() },
      // Phase 3A / PR-B: never steal the keyboard from a capturing overlay a
      // callback of THIS batch just opened (the newer owner wins).
      () => { if (!handoffTaken) this.focusSeatFallback() },
      () => { if (!handoffTaken) this.overlayBroker.resumeSuspendedRoots(state) },
      () => this.projectActivity(),
      // The prompt released the seat: recompose the footer from the restored
      // state (the Save Location capture has no ActivityStatus section, so
      // its hint restoration is this explicit obligation — never dependent
      // on the focus seat happening to change). Runs before the caller's
      // promise settlement, so a callback that synchronously opens the NEXT
      // owner paints that owner's live state, never a stale `↓ view`.
      () => this.renderFooter(),
      // PR-D (external review P2): the editor is back in the seat — re-derive
      // the widget grant and the footer capacity through the host render funnel
      // (the raw screen render left both stale after the prompt's taller frame).
      () => this.requestRender(),
      () => state.resolve(result),
    ])
  }
}

// Style helpers from the terminal theme runtime's token functions.
import { HostProcessTerminal } from './tui/terminal/process-terminal.ts'
import { color } from './tui/theme/runtime.ts'

/**
 * Construct the TUI on the process terminal (raw-mode stdin/stdout), without
 * starting it. The runner passes the presentation bridge and workspace root
 * through the options. The caller SAVES the returned app BEFORE calling
 * `start()`, so a throw from `start()` after the terminal/process-slot
 * acquisition is still reachable by the surface teardown.
 *
 * This is the process ENTRY POINT, so it is also where the terminal identity
 * fact is read: `TERM_PROGRAM=tern` enables the Tern cwd/progress projections
 * (a direct `new TuiApp(...)` keeps them off for deterministic headless tests).
 */
export function createProcessTui(events: TuiAppEvents, options: TuiAppOptions = {}): TuiApp {
  return new TuiApp(new HostProcessTerminal(), events, {
    ...options,
    ternTerminal: options.ternTerminal ?? isTernTerminal(),
  })
}
