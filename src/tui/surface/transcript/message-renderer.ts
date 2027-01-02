/**
 * Transcript message renderer: the pure host-side rendering mechanics for one
 * transcript message (component cache, extension renderer chain, fold
 * disclosure surfaces, delivered files, visual Assistant bodies, and the
 * message-level cards). Migrated out of the TuiApp facade (Phase 2A); the
 * facade composes it with a narrow host seam and keeps only thin delegates.
 * @module @xmoon76/dsh-pi-tui/tui/surface/transcript/message-renderer
 */

import {
  Container,
  Markdown,
  Text,
  truncateToWidth,
  visibleWidth,
  type Component,
  type RowSelectionMeta,
} from '@xmoon76/pi-tui'
import type { ActionCardProposal } from '@deepseek-ai/dsh-action-cards/types'
import type { ImageLoader } from '../../../client/media/image/loader.ts'
import type { SvgRasterLoader } from '../../../client/media/svg/raster-loader.ts'
import type { UserShellSubmissionState } from '../../../app/submission/user-shell.ts'
import { isPtcImageContext } from '../../../domain/transcript/context-semantics.ts'
import { finalizedBlockFallbackText, openOpaqueBlockFallbackText } from '../../../domain/transcript/content-blocks.ts'
import { isSurfacedContext } from '../../../domain/transcript/semantics.ts'
import type { IconStyle } from '../../../domain/display/icons.ts'
import type { ImageAttachmentRefLike } from '../../../domain/media/types.ts'
import { planVisualPlacement, type VisualPiece } from '../../../domain/visual/placement.ts'
import { assistantVisualPresentation, assistantVisualPresentationRevision } from '../../../domain/visual/presentation.ts'
import { humanFacingVisualResult, type PublishedVisual } from '../../../domain/visual/publication.ts'
import { isVisualToolName } from '../../../domain/visual/tools.ts'
import { compileView } from '../../../extension/internal/component-compiler.ts'
import type { RendererRegistry } from '../../../extension/internal/renderer-registry.ts'
import type { ExtensionView } from '../../../extension/public-types.ts'
import {
  assistantPresentationRevision,
  textWithAttachmentMarkers,
  transcriptSearchSourceKey,
  type AssistantDisplayBlock,
  type TranscriptMessage,
} from '../../../transcript.ts'
import { isUserMessageDisclosureCandidate } from '../../app/disclosure.ts'
import { localShellHasHiddenBody, localShellOutcomeSummary } from '../../app/overlay-input-helpers.ts'
import { searchPresentationSensitive, semanticSnapshotOf } from '../../app/search-reveal-helpers.ts'
import { expandedThinkingTextComponent } from '../../app/transcript-components.ts'
import {
  FOLDED_COMMAND_LINES,
  FOLDED_DIFF_LINES,
  RESULT_PREVIEW_LINES,
  TERMINAL_RESULT_TOOLS,
  USER_MESSAGE_COMPACT_THRESHOLD_ROWS,
  USER_MESSAGE_HEAD_ROWS,
  USER_MESSAGE_TAIL_ROWS,
  XML_ENVELOPE_RESULT_TOOLS,
  preview,
} from '../../app/transcript-format.ts'
import {
  addContiguousTextRows,
  bakesFoldedWidth,
  pureActionCardFenceMessage,
} from '../../app/transcript-hit-geometry.ts'
import { applyPatchLocationsCount } from '../../app/transcript-values.ts'
import type {
  ExpandHint,
  MessageComponentEntry,
  TranscriptImageOccurrence,
  TranscriptVisualHandle,
  TranscriptVisualHit,
  WorkflowHit,
} from '../../app/types.ts'
import type { ImageThumbnail, ImageThumbnailTheme } from '../../components/media/image-thumbnail.ts'
import { FileAttachmentComponent } from '../../components/media/file-attachment.ts'
import { AssistantMarkdownComponent } from '../../components/transcript/assistant-markdown-source-proof.ts'
import { CompactTextPreview } from '../../components/transcript/compact-text-preview.ts'
import { NoticeContextRow, RecallContextRow, RelayContextRow } from '../../components/transcript/context-row.ts'
import { renderDiffViewRows } from '../../components/transcript/diff.ts'
import { isLocalShellCard } from '../../components/transcript/local-shell-card.ts'
import type { SearchSourceRegion } from '../../components/transcript/search-presentation.ts'
import { layoutSelectionRowsForText, legacySelectionRowsForText, prefixedSelectionRows } from '../../components/transcript/selection-provenance.ts'
import { VisualAssistantBody, VisualAssistantDisposalFrame } from '../../components/transcript/visual-assistant-body.ts'
import type { VisualFigureOptions } from '../../components/transcript/visual-figure.ts'
import {
  BulletedComponent,
  DeliveredFilesComponent,
  ThinkingCompactComponent,
  UserBubbleComponent,
} from '../../components/transcript-leaves.ts'
import type { ImageGraphics } from '../../graphics/native-image.ts'
import type { ImageProtocolPreference } from '../../graphics/image-protocol-preference.ts'
import { iconLead, iconPrefix } from '../../icons.ts'
import type { AppKeybindingId } from '../../keybindings/types.ts'
import { stripActionCardFences } from '../../presentation/action-cards.ts'
import { sanitizedPhysicalLine } from '../../presentation/lines.ts'
import { sanitizeDisplayLog, sanitizeDisplayText } from '../../presentation/terminal-text.ts'
import { color, HOST_MARKDOWN_OPTIONS, markdownTheme } from '../../theme/runtime.ts'
import { parseTimelineReceipt, timelineFoldedPreview } from '../../timeline/receipt-presentation.ts'
import { contextPresentationKind } from '../../transcript/context-structure.ts'
import { summarizeDiffs } from '../../transcript/diff-projection.ts'
import {
  askAnswersSummary,
  compactToolPresentation,
  firstLine,
  FOLDED_JSON_RESULT_TOOLS,
  foldedCallPreview,
  foldedResultSummaryFor,
  GOAL_TOOL_NAMES,
  goalResultSummary,
  imageFoldedPreview,
  parseCallPreview,
  readFoldedPreview,
  skillFoldedPreview,
  systemContextBody,
  toolCardHeader,
  toolIconSemantic,
  toolTitle,
  writeFoldedPreview,
  type ToolPresenter,
} from '../../transcript/tool-presentation.ts'
import type { WorkflowPhasePresentation } from '../../transcript/workflow-presentation.ts'
import { TranscriptToolBodyRenderer } from './tool-body-renderer.ts'

/** Minimal keybinding view needed by the transcript renderers. */
export interface TranscriptKeybindings {
  revision(): number
  keyHint(action: AppKeybindingId): string
}

/** The render-state snapshot computed by the host for one foldable message. */
export interface TranscriptMessageRenderState {
  expanded: boolean
  fullReveal: boolean
  expandHint: ExpandHint
  deliverableSurface: string
  actionCardSurface: string
}

/** Per-message sub-call hit geometry recorded at render time. */
export interface TranscriptSubCallHits {
  hits: ReadonlyArray<{ top: number; height: number; subCallId: string }>
  regions: ReadonlyArray<SearchSourceRegion>
  total: number
}

/** Per-message workflow hit geometry recorded at render time. */
export interface TranscriptWorkflowHits {
  hits: ReadonlyArray<{ top: number; height: number; hit: WorkflowHit }>
  total: number
}

/** One mounted Assistant visual body (row map read-back geometry). */
export interface TranscriptVisualBodyRecord {
  readonly body: VisualAssistantBody
  readonly indent: number
}

/** Accessor over the TuiApp-owned image-occurrence capture buffer. */
export interface TranscriptImageOccurrenceCapture {
  get(): TranscriptImageOccurrence[] | undefined
  set(value: TranscriptImageOccurrence[] | undefined): void
}

/**
 * The narrow seam the TuiApp composition root implements for the two pure
 * transcript renderers. Shared Maps remain owned by TuiApp until Phase 2B
 * migrates them together with the transcript surface.
 */
export interface TranscriptRendererHost {
  // ── Transitional shared render state (owned by TuiApp until Phase 2B) ──
  readonly messageComponents: Map<TranscriptMessage, MessageComponentEntry>
  readonly visualFigureHandles: Map<TranscriptMessage, Map<string, TranscriptVisualHandle>>
  readonly visualAssistantBodies: Map<TranscriptMessage, TranscriptVisualBodyRecord>
  readonly subCallHitsByMessage: Map<TranscriptMessage, TranscriptSubCallHits>
  readonly workflowHitsByMessage: Map<TranscriptMessage, TranscriptWorkflowHits>
  readonly searchSourceRegionsByMessage: Map<TranscriptMessage, readonly SearchSourceRegion[]>
  readonly messageImageOccurrences: Map<TranscriptMessage, TranscriptImageOccurrence[]>
  visualEpoch(): number
  isVisualSelected(message: TranscriptMessage, ref: string): boolean
  /** Clear the TuiApp-owned transient visual selection only for this row. */
  clearVisualSelectionFor(message: TranscriptMessage): void

  // ── Read-only environment and revision snapshots ───────────────────────
  iconStyle(): IconStyle
  imageTheme(): ImageThumbnailTheme | undefined
  workspaceRoot(): string | undefined
  displayWorkspaceRoot(): string | undefined
  isFullscreen(): boolean
  imageLoader(): ImageLoader | undefined
  svgRasterLoader(): SvgRasterLoader | undefined
  graphics(): ImageGraphics | undefined
  imageProtocolPreference(): ImageProtocolPreference
  keybindings(): TranscriptKeybindings
  present(): ToolPresenter | undefined
  renderers(): RendererRegistry | undefined
  themeRevision(): number
  searchPresentationRevision(): number
  subCallExpandedRevision(): number
  actionCardRevision(): number
  hasActionCardPort(): boolean
  timelineReceiptRevision(): number
  workflowDisclosureRevision(): number
  timelineReceiptDecimals(): number

  // ── Read-only query seams ──────────────────────────────────────────────
  transcriptRenderWidth(): number
  userExpandBoundary(): number
  messageRenderState(message: TranscriptMessage, boundary: number, userBoundary: number): TranscriptMessageRenderState
  subCallExpanded(id: string): boolean
  forcesSubCallExpandedTemporarily(id: string): boolean
  workflowRunOpen(message: Extract<TranscriptMessage, { kind: 'workflow' }>): boolean
  workflowPhaseOpen(runId: string, phaseKey: string, phase: WorkflowPhasePresentation): boolean
  searchContextMember(message: Extract<TranscriptMessage, { kind: 'workflow' }>): { phaseKey: string; seq: number } | undefined
  actionCardTailProposal(message: TranscriptMessage): ActionCardProposal | undefined
  withActionCardTail(body: Component, message: TranscriptMessage, width: number): Component
  deliveredFilesPointerOwned(): boolean
  deliveredFilesEntryAvailable(): boolean
  contextSenderDisplayNameOf(message: TranscriptMessage): string | undefined
  expandHint(hint: ExpandHint): string
  localShellSubmissionOf(message: TranscriptMessage): UserShellSubmissionState | undefined
  questionAnswerText(message: { readonly callId?: string; readonly result: string }): string
  userDisclosureAffordanceAvailable(): boolean
  messageFoldDisclosureAvailable(): boolean
  userCompactMarker(hiddenRows: number, availableWidth: number, hint: ExpandHint): string
  /** The stable TuiApp identity used as `RowSelectionMeta.owner`. */
  renderOwner(): object

  // ── Controlled action seams ────────────────────────────────────────────
  /** Accessor over TuiApp's capture buffer; the renderer's
   *  withCapturedImageOccurrences owns the single exception-safe write. */
  readonly capturedImageOccurrences: TranscriptImageOccurrenceCapture
  recordImageOccurrence(message: TranscriptMessage, imageIndex: number, ref: ImageAttachmentRefLike): void
  imageThumbnail(ref: ImageAttachmentRefLike, message: TranscriptMessage, imageIndex: number, collapsedRef?: () => boolean): ImageThumbnail
  occurrenceCollapsedRef(message: TranscriptMessage, imageIndex: number): () => boolean
  settleThumbnailRender(): void
  copyVisualPayload(handle: TranscriptVisualHandle): void
  openSvgViewer(handle: TranscriptVisualHandle): void
  onRendererError(record: { id: string; error: unknown; slot?: 'message' | 'tool'; owner: string }): void
  onRendererRecovered(record: { id: string; slot?: 'message' | 'tool'; owner: string }): void
}

/** Render a TuiApp transcript message into its host component tree. */
export class TranscriptMessageRenderer {
  private readonly host: TranscriptRendererHost
  private readonly toolBody: TranscriptToolBodyRenderer

  constructor(host: TranscriptRendererHost, toolBody?: TranscriptToolBodyRenderer) {
    this.host = host
    this.toolBody = toolBody ?? new TranscriptToolBodyRenderer(host, this)
  }

  componentForMessage(
    message: TranscriptMessage,
    boundary: number,
    width = this.host.transcriptRenderWidth(),
    userBoundary = this.host.userExpandBoundary(),
  ): Component {
    // Focus-expanded turns reveal their process TIMELINE (plan §15.1 +
    // the secondary-disclosure supplement): in FULLSCREEN the foldable
    // process cards default COMPACT inside an open Thought and only the
    // per-card override full-reveals them; in REGULAR any expanded root
    // full-reveals (no mouse, no dead compact cards). Collapsed Focus
    // turns never reach this method: their process rows are absent from
    // the projection.
    const state = this.host.messageRenderState(message, boundary, userBoundary)

    // M7 (plan §12.1): the cache identity embeds the RENDERER id + the
    // registry revision — a renderer registering/unloading rebuilds the
    // affected components (an HMR must never hit an old component).
    const entry = this.host.messageComponents.get(message)
    if (entry === undefined) {
      const built = this.buildMessage(message, boundary, userBoundary, state, width)
      this.captureComponentState(built, message)
      this.host.messageComponents.set(message, built)
      return built.component
    }
    // Staleness: fold boundary, theme revision, expansion, the full-reveal
    // flag, the click-hint owner, the WIDTH a width-BAKING build truncated
    // its folds at (a resize re-bakes ONLY those entries at the new
    // content width — render-time width-aware builds and plugin views
    // stay cached, so a resize never re-runs a plugin renderer for
    // unchanged content), the RENDERER identity (registry revision
    // changed → the winner may differ), or the message's own content. The
    // registry revision comparison is the CHEAP gate (plan §23): renderer
    // functions run only inside buildMessage, never for unchanged content.
    const rendererRegistry = this.host.renderers()
    const rendererRevisionChanged = rendererRegistry !== undefined && entry.rendererRevision !== rendererRegistry.revisionOf()
    const hasActionCardTailNow = message.kind === 'assistant' && this.host.actionCardTailProposal(message) !== undefined
    // The Host long-user fold state (the user boundary, expansion, full-reveal
    // and hint) is read ONLY by the HOST user bubble, and a user message never
    // reads the PROCESS boundary at all (`effectiveMessageExpanded`'s user
    // branch uses its own boundary). A plugin-owned kind:'user' presentation
    // consumes none of it — its snapshot has no expanded field and the Host
    // draws no marker. Leaving those Host-only inputs in the identity re-ran
    // extension user renderers on every process/user boundary shift or surface
    // swap. The renderer-registry revision still handles Host↔plugin ownership
    // changes.
    const userCandidate = isUserMessageDisclosureCandidate(message)
    const pluginOwnsUser = userCandidate && entry.rendererId !== undefined
    const foldStateChanged = pluginOwnsUser
      ? false
      : userCandidate
        ? entry.userBoundary !== userBoundary
          || entry.expanded !== state.expanded
          || entry.fullReveal !== state.fullReveal
          || entry.expandHint !== state.expandHint
        : entry.boundary !== boundary
          || entry.expanded !== state.expanded
          || entry.fullReveal !== state.fullReveal
          || entry.expandHint !== state.expandHint
    const cacheIdentityChanged = foldStateChanged
      || entry.deliverableSurface !== state.deliverableSurface
      || (entry.actionCardSurface ?? '') !== state.actionCardSurface
      || (entry.actionCardRevision !== undefined && entry.actionCardRevision !== this.host.actionCardRevision()
        && (entry.actionCardTail === true || hasActionCardTailNow))
      || (entry.builtWidth !== undefined && entry.builtWidth !== width)
      || entry.themeRev !== this.host.themeRevision()
      || entry.iconStyle !== this.host.iconStyle()
      || entry.keymapRev !== this.host.keybindings().revision()
      // Only cards whose RENDERED ROWS depend on the search target (a Workflow
      // search-only context row, a PTC search-forced sub-call body) need the
      // search revision in their cache identity — a global key would re-run
      // every plugin renderer on each search jump. Every other card's search
      // reveal is already covered by `foldStateChanged` (the effective
      // expansion/full-reveal), and the highlight lives in the mount wrapper.
      || (entry.searchPresentationRev !== this.host.searchPresentationRevision() && searchPresentationSensitive(message))
      || rendererRevisionChanged
    if (cacheIdentityChanged || this.componentStale(entry, message)) {
      // Streaming reuse: a pure single-text Host Assistant card keeps its
      // Markdown instance (and pi-tui's lexed-block, rendered-block and
      // highlighted-code caches) while every cache identity other than the
      // message text is unchanged. Any shape, wrapper, theme, fold or content
      // transition falls through to the full dispose + rebuild below.
      const currentComponent = entry.component
      const canReuseAssistantMarkdown = !cacheIdentityChanged
        && message.kind === 'assistant'
        && currentComponent instanceof AssistantMarkdownComponent
        && entry.rendererId === undefined
        && entry.text !== message.text
        && entry.content === message.content
        && entry.displayBlocks === message.displayBlocks
        && entry.visualPresentationRevision === assistantVisualPresentationRevision(message)
        && entry.interrupted === (message.interrupted === true)
        && (assistantVisualPresentation(message)?.publications?.length ?? 0) === 0
        && !pureActionCardFenceMessage(message)
        && message.displayBlocks === undefined
        && !(message.content !== undefined && message.content.some(block => block.type !== 'text'))
        && message.interrupted !== true
        && (message.deliverables?.length ?? 0) === 0
        && !hasActionCardTailNow
        && entry.actionCardTail !== true
      if (canReuseAssistantMarkdown && currentComponent instanceof AssistantMarkdownComponent) {
        const nextText = sanitizeDisplayText(stripActionCardFences(message.text))
        if (currentComponent.setText(nextText)) {
          entry.contentVersion = (entry.contentVersion ?? 0) + 1
        }
        this.captureComponentState(entry, message)
        return currentComponent
      }
      // Dispose the OLD component (a thumbnail's loader subscription) so a
      // rebuild never leaks listeners (round-1 finding 7).
      const previous = entry.component as { dispose?: () => void } | undefined
      if (previous?.dispose !== undefined) {
        try {
          previous.dispose()
        } catch {
          // Best effort: a cached component's dispose must not break a paint.
        }
      }
      const rebuilt = this.buildMessage(message, boundary, userBoundary, state, width)
      entry.component = rebuilt.component
      entry.boundary = rebuilt.boundary
      entry.userBoundary = rebuilt.userBoundary
      entry.builtWidth = rebuilt.builtWidth
      entry.themeRev = rebuilt.themeRev
      entry.iconStyle = rebuilt.iconStyle
      entry.expanded = rebuilt.expanded
      entry.fullReveal = rebuilt.fullReveal
      entry.expandHint = rebuilt.expandHint
      entry.deliverableSurface = rebuilt.deliverableSurface
      entry.actionCardSurface = rebuilt.actionCardSurface
      entry.actionCardRevision = rebuilt.actionCardRevision
      entry.actionCardTail = rebuilt.actionCardTail
      entry.keymapRev = rebuilt.keymapRev
      entry.searchPresentationRev = rebuilt.searchPresentationRev
      entry.rendererId = rebuilt.rendererId
      entry.rendererRevision = rebuilt.rendererRevision
      entry.contentVersion = (entry.contentVersion ?? 0) + 1
      this.captureComponentState(entry, message)
    }
    return entry.component
  }

  /**
   * Build one message's component + renderer identity in a SINGLE pass
   * (round-1 finding 1: the recorded identity always matches the view
   * actually built). When the renderer registry is present, the plugin
   * chain runs ONCE here and its result — view + rendererId + the
   * registry revision (even for a HOST-fallback entry — round-1 finding
   * 2) — is what the cache stores. Renderers never run in the frame loop
   * for unchanged content (plan §23).
   */
  buildMessage(
    message: TranscriptMessage,
    boundary: number,
    userBoundary: number,
    state: { expanded: boolean; fullReveal: boolean; expandHint: ExpandHint; deliverableSurface: string; actionCardSurface: string },
    width: number,
  ): MessageComponentEntry {
    const registry = this.host.renderers()
    // Capture the revision that produced this renderer SELECTION before the
    // callback runs: a plugin render() may synchronously dispose/register
    // renderers (re-entrant mutation), and stamping a revision read AFTER the
    // callback would claim a freshness the component does not have — the next
    // gate would then skip the reconcile and keep a disposed renderer's view.
    const rendererRevision = registry?.revisionOf()
    // An open opaque Assistant item is a transient display contract, not part
    // of the semantic renderer snapshot. Host rendering must own this frame so
    // an extension renderer cannot hide the immediate pending row; once the
    // block closes, the normal extension path resumes.
    const hasOpenOpaque = message.kind === 'assistant'
      && message.displayBlocks?.some(block => block.kind === 'open-opaque') === true
    const rendered = registry === undefined || hasOpenOpaque
      ? undefined
      : this.renderThroughExtensions(message, state.expanded)
    // The width-baking flag is a HOST-build property: plugin components
    // never bake width (compiled views wrap at render time), so a resize
    // must not invalidate them — the renderer-cache contract (renderers
    // never run for unchanged content) survives resizes.
    const hostBuilt = rendered === undefined
    if (!hostBuilt) {
      // An extension renderer owns the whole card: the host sub-call tree
      // is not rendered, so its render-time hit map must not survive (a
      // ghost click target could toggle an invisible child). The Workflow
      // hit map is cleared with it — a plugin-rendered workflow card must
      // never dispatch host workflow actions against stale geometry
      // (review finding).
      this.host.subCallHitsByMessage.delete(message)
      this.host.workflowHitsByMessage.delete(message)
      this.host.searchSourceRegionsByMessage.delete(message)
      // A plugin-owned component renders no Host image occurrences, so a
      // stale candidate list from a previous Host build must not survive.
      this.host.messageImageOccurrences.delete(message)
    }
    return {
      // The EFFECTIVE expansion (the surface-adaptive rule) drives the
      // renderer: fullscreen secondaries default compact (per-card
      // override full-reveals), regular expanded roots full-reveal.
      component: hostBuilt
        ? this.renderHostMessage(message, state, width)
        : this.host.withActionCardTail(
            this.withDeliveredFiles(rendered.component, message, state.expanded),
            message,
            width,
          ),
      boundary,
      userBoundary,
      builtWidth: hostBuilt && bakesFoldedWidth(message, state.expanded) ? width : undefined,
      themeRev: this.host.themeRevision(),
      iconStyle: this.host.iconStyle(),
      expanded: state.expanded,
      fullReveal: state.fullReveal,
      expandHint: state.expandHint,
      deliverableSurface: state.deliverableSurface,
      actionCardSurface: state.actionCardSurface,
      actionCardRevision: this.host.actionCardRevision(),
      actionCardTail: message.kind === 'assistant' && this.host.actionCardTailProposal(message) !== undefined,
      // The RENDERED fold hints bake the EFFECTIVE key: the keymap
      // revision joins the cache identity so a remap/safe-mode/plugin
      // rebuild refreshes every hint-bearing card (review finding).
      keymapRev: this.host.keybindings().revision(),
      rendererId: rendered?.rendererId,
      rendererRevision,
      subCallExpandedRev: this.host.subCallExpandedRevision(),
      searchPresentationRev: this.host.searchPresentationRevision(),
    }
  }

  /** Build one HOST message component while collecting its rendered image
   * occurrences in render order (Image UX PR2). Called once per host build
   * from `buildMessage`; the capture buffer is restored in `finally` so a
   * throwing renderer never leaks a half-built candidate list into the picker. */
  renderHostMessage(
    message: TranscriptMessage,
    state: { expanded: boolean; fullReveal: boolean; expandHint: ExpandHint },
    width: number,
  ): Component {
    return this.withCapturedImageOccurrences(message, () =>
      this.renderMessage(message, state.expanded, state.expandHint, state.fullReveal, width))
  }

  /** Record the message values a component was built from. */
  captureComponentState(entry: MessageComponentEntry, message: TranscriptMessage): void {
    switch (message.kind) {
      case 'user':
      case 'assistant':
      case 'thinking':
      case 'system':
        entry.text = message.text
        entry.content = message.kind === 'user' || message.kind === 'assistant' || message.kind === 'system'
          ? message.content
          : undefined
        entry.displayBlocks = message.kind === 'assistant' ? message.displayBlocks : undefined
        entry.presentationRevision = message.kind === 'assistant' ? assistantPresentationRevision(message) : undefined
        entry.visualPresentationRevision = message.kind === 'assistant' ? assistantVisualPresentationRevision(message) : undefined
        entry.interrupted = message.kind === 'assistant' ? message.interrupted === true : undefined
        entry.running = message.kind === 'thinking' ? message.running : undefined
        entry.label = message.kind === 'system' ? message.label : undefined
        entry.summary = message.kind === 'system' ? message.summary : undefined
        entry.senderDisplayName = message.kind === 'system' ? this.host.contextSenderDisplayNameOf(message) : undefined
        break
      case 'tool':
        entry.status = message.status
        entry.args = message.args
        entry.result = message.result
        entry.meta = message.meta
        entry.subCalls = message.subCalls
        entry.subtreeRevision = message.subtreeRevision
        entry.error = message.error
        entry.resultBlocks = message.resultBlocks
        entry.timelineReceiptRevision = this.host.timelineReceiptRevision()
        break
      case 'workflow':
        // The run status and the members array reference (replaced on every
        // visible member/status change — plan §6.2) drive the staleness
        // check; the run name is durable and never changes. The disclosure
        // revision covers Run/Phase toggles and one-shot transitions (PR2
        // plan §16.8 — the rendered rows depend on the disclosure state).
        entry.status = message.status
        entry.members = message.members
        entry.workflowDisclosureRev = this.host.workflowDisclosureRevision()
        break
      case 'summary':
        break
      case 'command':
        entry.commandOutcome = message.outcome
        break
      case 'compaction':
        entry.text = message.text
        entry.items = message.items
        entry.tokens = message.tokens
        entry.running = message.running
        entry.errorText = message.error
        // The combined manual-compaction owner: the fused command (and its
        // outcome reference) is part of the card's rendered facts, so a fuse
        // or settlement must rebuild it.
        entry.compactionSourceCommand = message.sourceCommand
        entry.commandOutcome = message.sourceCommand?.outcome
        break
    }
  }

  /** Whether the message content changed since the component was built. */
  componentStale(entry: MessageComponentEntry, message: TranscriptMessage): boolean {
    switch (message.kind) {
      case 'user':
        return entry.text !== message.text || entry.content !== message.content
      case 'assistant':
        return entry.text !== message.text || entry.content !== message.content
          || entry.displayBlocks !== message.displayBlocks
          || entry.presentationRevision !== assistantPresentationRevision(message)
          || entry.visualPresentationRevision !== assistantVisualPresentationRevision(message)
          || entry.interrupted !== (message.interrupted === true)
      case 'thinking':
        return entry.text !== message.text || entry.running !== message.running
      case 'system':
        // `content` is the image-bearing PTC Context's structured display
        // projection: a new row (or a replaced content array) must rebuild it
        // so stale thumbnails/occurrences never survive a source change.
        return entry.text !== message.text || entry.label !== message.label || entry.summary !== message.summary
          || entry.content !== message.content
          || entry.senderDisplayName !== this.host.contextSenderDisplayNameOf(message)
      case 'tool':
        return entry.status !== message.status || entry.args !== message.args
          || entry.result !== message.result || entry.meta !== message.meta
          || entry.subCalls !== message.subCalls
          || entry.subtreeRevision !== message.subtreeRevision
          || entry.timelineReceiptRevision !== this.host.timelineReceiptRevision()
          || ((message.subCalls?.length ?? 0) > 0 && entry.subCallExpandedRev !== this.host.subCallExpandedRevision())
          || entry.error !== message.error || entry.resultBlocks !== message.resultBlocks
      case 'workflow':
        // The members array reference is replaced on every visible change
        // (plan §6.2), so reference comparison is the reliable invalidation
        // evidence — never an in-place-mutation coincidence. The disclosure
        // revision invalidates on Run/Phase toggles and one-shot
        // transitions (PR2 plan §16.8).
        return entry.status !== message.status || entry.members !== message.members
          || entry.workflowDisclosureRev !== this.host.workflowDisclosureRevision()
      case 'summary':
        return false
      case 'command':
        // The outcome object reference is replaced on settlement, so
        // reference comparison is the reliable invalidation evidence.
        return entry.commandOutcome !== message.outcome
      case 'compaction':
        return entry.text !== message.text || entry.items !== message.items
          || entry.tokens !== message.tokens || entry.running !== message.running
          || entry.errorText !== message.error
          || entry.compactionSourceCommand !== message.sourceCommand
          || entry.commandOutcome !== message.sourceCommand?.outcome
    }
  }

  /** Render an ordered Assistant display projection. Open opaque items are
   * independent dim rows; content items reuse the finalized block renderer. */
  renderAssistantDisplaySequence(
    displayBlocks: readonly AssistantDisplayBlock[],
    makeText: (text: string) => Component,
    message: TranscriptMessage,
  ): Component {
    const container = new Container()
    const canRenderImages = this.host.imageLoader() !== undefined && this.host.imageTheme() !== undefined
    let textBlocks: import('@deepseek-ai/dsh-llm').ContentBlock[] = []
    const flushText = (): void => {
      if (textBlocks.length > 0) {
        container.addChild(makeText(textWithAttachmentMarkers(textBlocks)))
        textBlocks = []
      }
    }
    let imageIndex = 0
    for (const displayBlock of displayBlocks) {
      if (displayBlock.kind === 'open-opaque') {
        flushText()
        container.addChild(new Text(color.textDim(sanitizeDisplayText(openOpaqueBlockFallbackText(displayBlock.blockType))), 0, 0))
        // An open image block RESERVES its occurrence rank: the ordinal is
        // the block's position among ALL image blocks of the message, so a
        // later block closing first (out-of-order block-end is legal in the
        // DSH stream invariant) never renumbers an earlier occurrence.
        if (displayBlock.blockType === 'image') imageIndex += 1
        continue
      }
      const block = displayBlock.block
      if (block.type === 'text') {
        textBlocks.push(block)
      } else if (block.type === 'image') {
        if (!canRenderImages) {
          // Loader-less hosts keep the image position as an inline marker —
          // and still register the source occurrence as a viewer candidate
          // (the Viewer will show `Preview unavailable`; no read is fired).
          textBlocks.push(block)
          this.host.recordImageOccurrence(message, imageIndex, block.attachment as ImageAttachmentRefLike)
        } else {
          flushText()
          container.addChild(this.host.imageThumbnail(
            block.attachment as ImageAttachmentRefLike,
            message,
            imageIndex,
            this.host.occurrenceCollapsedRef(message, imageIndex),
          ))
        }
        imageIndex += 1
      } else if (block.type === 'file') {
        flushText()
        container.addChild(new FileAttachmentComponent(block.attachment, { fallbackColor: color.textDim }))
      } else if (block.type === 'reasoning' || block.type === 'tool-call') {
        // These blocks belong to the existing thinking/tool surfaces, not the
        // assistant's ordinary markdown body. Every other finalized block
        // falls through to the explicit bounded fallback below.
        continue
      } else {
        flushText()
        container.addChild(new Text(color.textDim(sanitizeDisplayText(finalizedBlockFallbackText(block))), 0, 0))
      }
    }
    flushText()
    return container
  }

  /**
   * Render finalized message blocks IN ORDER (plan §15.2): text blocks fold
   * into one text component per run, images use the existing thumbnail path
   * when available (or their flat marker without a loader), files use their
   * metadata-only row, and unknown blocks use the bounded explicit fallback.
   * Reasoning and tool-call blocks retain their existing process ownership.
   */
  renderBlockSequence(
    content: readonly import('@deepseek-ai/dsh-llm').ContentBlock[],
    makeText: (text: string) => Component,
    message: TranscriptMessage,
  ): Component {
    return this.renderAssistantDisplaySequence(
      content.map(block => ({ kind: 'content' as const, block })),
      makeText,
      message,
    )
  }

  /**
   * Render a user message with its flat marker plus rich attachment rows.
   * Existing image-only/mixed-image UX keeps one submitted bubble followed by
   * thumbnail rows. When a file or generic block is present, segments become
   * ordered bubble/row children so `[text, file, text, unknown, image]` keeps
   * its finalized block order without resolving bytes or paths.
   */
  renderUserBlocks(
    content: readonly import('@deepseek-ai/dsh-llm').ContentBlock[],
    message: TranscriptMessage,
  ): Component {
    const container = new Container()
    const marker = `${color.roleUser('❯')} `
    const bubble = (child: Component): void => {
      container.addChild(new UserBubbleComponent(child, marker, color.roleUserBg))
    }
    const hasOrderedRows = content.some(block => block.type === 'file' || (block.type !== 'text' && block.type !== 'image'))
    if (!hasOrderedRows) {
      bubble(new Text(sanitizeDisplayText(textWithAttachmentMarkers(content)), 0, 0))
      let imageIndex = 0
      for (const block of content) {
        if (block.type === 'image') {
          if (this.host.imageLoader() !== undefined && this.host.imageTheme() !== undefined) {
            container.addChild(this.host.imageThumbnail(
              block.attachment as ImageAttachmentRefLike,
              message,
              imageIndex,
              this.host.occurrenceCollapsedRef(message, imageIndex),
            ))
          } else {
            this.host.recordImageOccurrence(message, imageIndex, block.attachment as ImageAttachmentRefLike)
          }
          imageIndex += 1
        }
      }
      return container
    }

    let textBlocks: import('@deepseek-ai/dsh-llm').ContentBlock[] = []
    const flushText = (): void => {
      if (textBlocks.length > 0) {
        bubble(new Text(sanitizeDisplayText(textWithAttachmentMarkers(textBlocks)), 0, 0))
        textBlocks = []
      }
    }
    let imageIndex = 0
    for (const block of content) {
      if (block.type === 'text') {
        textBlocks.push(block)
      } else if (block.type === 'image') {
        textBlocks.push(block)
        flushText()
        if (this.host.imageLoader() !== undefined && this.host.imageTheme() !== undefined) {
          container.addChild(this.host.imageThumbnail(
            block.attachment as ImageAttachmentRefLike,
            message,
            imageIndex,
            this.host.occurrenceCollapsedRef(message, imageIndex),
          ))
        } else {
          this.host.recordImageOccurrence(message, imageIndex, block.attachment as ImageAttachmentRefLike)
        }
        imageIndex += 1
      } else if (block.type === 'file') {
        flushText()
        bubble(new FileAttachmentComponent(block.attachment, { fallbackColor: color.textDim }))
      } else {
        flushText()
        bubble(new Text(color.textDim(sanitizeDisplayText(finalizedBlockFallbackText(block))), 0, 0))
      }
    }
    flushText()
    return container
  }

  /**
   * Render the ONE ordered Assistant body for qualified published visuals.
   * The bullet wrapper stays the SAME single `BulletedComponent` owner as the
   * no-visual path; the ordered body only replaces the inner markdown/block
   * sequence, never the transcript row or its disclosure identity.
   */
  renderVisualAssistantBody(
    message: Extract<TranscriptMessage, { kind: 'assistant' }>,
    publications: readonly PublishedVisual[],
    bullet: string,
  ): Component {
    const strippedText = stripActionCardFences(message.text)
    const displayContent = message.content?.map(block =>
      block.type === 'text' ? { ...block, text: stripActionCardFences(block.text) } : block)
    const blocks = displayContent !== undefined && displayContent.length > 0
      ? displayContent
      : [{ type: 'text' as const, text: strippedText }]
    const plan = planVisualPlacement({
      text: strippedText,
      ...(displayContent === undefined ? {} : { content: displayContent }),
      publications,
    })
    // A rebuild replaces the exact occurrence set this row commits: the old
    // handles must never satisfy a press, a selection or a copy receipt.
    this.host.visualFigureHandles.delete(message)
    const body = new VisualAssistantBody({
      pieces: plan.pieces,
      definitions: plan.definitions,
      blocks,
      theme: markdownTheme,
      markdownOptions: HOST_MARKDOWN_OPTIONS,
      paint: text => color.textDim(text),
      requestRender: () => this.host.settleThumbnailRender(),
      figure: piece => this.visualFigureOptions(message, piece),
      nonText: (block, blockIndex) => this.renderVisualAssistantNonText(block, blockIndex, message),
    })
    this.host.visualAssistantBodies.set(message, { body, indent: visibleWidth(bullet) })
    return new BulletedComponent(body, bullet)
  }

  /**
   * Build the per-figure inputs for one published occurrence: the exact
   * authorized publication, the live selection predicate and the Copy/View
   * intents. The figure owns no Session and no keymap; every business effect
   * resolves the CURRENT handle here at execution time.
   */
  visualFigureOptions(
    message: Extract<TranscriptMessage, { kind: 'assistant' }>,
    piece: VisualPiece,
  ): VisualFigureOptions {
    const handle: TranscriptVisualHandle = {
      message,
      ref: piece.ref,
      publication: piece.publication,
      generation: this.host.visualEpoch(),
    }
    let byRef = this.host.visualFigureHandles.get(message)
    if (byRef === undefined) {
      byRef = new Map()
      this.host.visualFigureHandles.set(message, byRef)
    }
    byRef.set(piece.ref, handle)
    const source = piece.publication.source
    const isSvg = source.svg !== undefined && source.svgSource !== undefined
    return {
      publication: piece.publication,
      selected: () => this.host.isVisualSelected(message, piece.ref),
      paint: text => color.textDim(text),
      requestRender: () => this.host.settleThumbnailRender(),
      imageProtocolPreference: this.host.imageProtocolPreference(),
      onCopy: () => this.host.copyVisualPayload(handle),
      ...(isSvg ? { onView: () => this.host.openSvgViewer(handle) } : {}),
      ...(isSvg && this.host.svgRasterLoader() !== undefined && this.host.imageTheme() !== undefined
        ? {
            svgLoader: this.host.svgRasterLoader(),
            svgTheme: this.host.imageTheme(),
            svgAdmissionWidth: source.svgAdmissionWidth,
            ...(this.host.graphics() === undefined ? {} : { graphics: this.host.graphics() }),
          }
        : {}),
    }
  }

  /**
   * Materialize one non-text Assistant ContentBlock through the EXISTING host
   * renderer (image occurrence + viewer ownership, file row, bounded fallback).
   * This is the same behavior `renderBlockSequence` uses at that position.
   */
  renderVisualAssistantNonText(
    block: import('@deepseek-ai/dsh-llm').ContentBlock,
    blockIndex: number,
    message: Extract<TranscriptMessage, { kind: 'assistant' }>,
  ): Component | undefined {
    if (block.type === 'reasoning' || block.type === 'tool-call') return undefined
    if (block.type === 'image') {
      let imageIndex = 0
      for (const [index, candidate] of (message.content ?? []).entries()) {
        if (index >= blockIndex) break
        if (candidate.type === 'image') imageIndex += 1
      }
      if (this.host.imageLoader() !== undefined && this.host.imageTheme() !== undefined) {
        return this.host.imageThumbnail(
          block.attachment as ImageAttachmentRefLike,
          message,
          imageIndex,
          this.host.occurrenceCollapsedRef(message, imageIndex),
        )
      }
      this.host.recordImageOccurrence(message, imageIndex, block.attachment as ImageAttachmentRefLike)
      return new Text(sanitizeDisplayText(textWithAttachmentMarkers([block])), 0, 0)
    }
    if (block.type === 'file') {
      return new FileAttachmentComponent(block.attachment, { fallbackColor: color.textDim })
    }
    return new Text(color.textDim(sanitizeDisplayText(finalizedBlockFallbackText(block))), 0, 0)
  }

  /**
   * The painted published-visual geometry of one message entry, in ENTRY
   * coordinates. The Assistant body renders at the bullet's inner width, so
   * the figure's columns shift by the bullet prefix; rows are unchanged (the
   * visual body is the first painted child of every Assistant wrapper).
   */
  visualHitsOf(message: TranscriptMessage, width: number): ReadonlyArray<TranscriptVisualHit> {
    const record = this.host.visualAssistantBodies.get(message)
    const byRef = this.host.visualFigureHandles.get(message)
    if (record === undefined || byRef === undefined) return []
    const inner = Math.max(1, width - record.indent)
    const hits: TranscriptVisualHit[] = []
    for (const painted of record.body.paintedVisualHits(inner)) {
      const handle = byRef.get(painted.ref)
      if (handle === undefined) continue
      hits.push({
        handle,
        top: painted.top,
        height: painted.height,
        actions: painted.actions.map(action => ({
          action: action.action,
          row: action.row,
          startCol: action.startCol + record.indent,
          endCol: action.endCol + record.indent,
        })),
        ...(painted.thumbnailBody === undefined
          ? {}
          : {
              thumbnailBody: {
                startRow: painted.thumbnailBody.startRow,
                endRow: painted.thumbnailBody.endRow,
                // Kitty paints under the bullet indent; Direct SIXEL states its
                // own figure-relative left edge because the Screen owns the DCS
                // position (column 1).
                startCol: painted.thumbnailBody.startCol ?? record.indent,
                endCol: painted.thumbnailBody.endCol + (painted.thumbnailBody.startCol ?? record.indent),
              },
            }),
      })
    }
    return hits
  }

  /**
   * Render one transcript message as a pi-tui component — the HOST
   * renderer (M7: extensions are consulted by buildMessage, which owns
   * the plugin chain + identity; renderMessage itself never re-runs a
   * renderer, so a throwing renderer is invoked exactly once per build
   * and the host fallback is single-path).
   */
  withDeliveredFiles(
    body: Component,
    message: TranscriptMessage,
    expanded: boolean,
  ): Component {
    if (message.kind !== 'assistant' || message.deliverables === undefined || message.deliverables.length === 0) return body
    const result = new Container()
    result.addChild(body)
    result.addChild(new Text('', 0, 0))
    result.addChild(new DeliveredFilesComponent(message.deliverables, expanded, {
      pointerActions: this.host.deliveredFilesPointerOwned(),
      // A surface without the injected browser capability has no executable
      // `/deliverables` entry, so the tail must not advertise one.
      commandEntry: this.host.deliveredFilesEntryAvailable(),
      // The CURRENT display subject's root: a viewer's files must never be
      // shortened against the main Session's cwd (and a missing root keeps the
      // declared path unchanged instead of guessing one).
      workspaceRoot: this.host.displayWorkspaceRoot(),
    }))
    return result
  }

  renderMessage(message: TranscriptMessage, expanded: boolean, expandHint: ExpandHint, fullReveal: boolean, width: number): Component {
    if (message.kind === 'user') {
      // dsh-web parity: the user's own input is a floating BUBBLE (its
      // `--dsw-specific-bubble` background block) with a brand-blue ❯ —
      // never kimi's amber text colour, and never the assistant's whale
      // blue. The ❯ leads the FIRST line; wrapped continuation lines keep
      // the background and indent under the marker, so multi-line input
      // stays aligned inside one block.
      if (message.content !== undefined && message.content.some(block => block.type !== 'text')) {
        return this.renderUserBlocks(message.content, message)
      }
      // Long text-only prompts compact at the VISUAL-ROW level: the bubble
      // renders head + marker + tail while collapsed. `expanded` (the
      // surface-adaptive disclosure rule) comes from the render-cache
      // identity, so Ctrl+O / a fullscreen marker click rebuilds this
      // component from the canonical full text — the text is never mutated.
      // An EXPANDED long prompt keeps the same compact-capable bubble: the
      // bubble only reports that it is collapse-eligible, and its whole BODY
      // is the local collapse surface. A regular surface with NO effective
      // expand key has no affordance at all (fullscreen keeps the marker
      // click), so it must render the full prompt rather than strand it.
      if (this.host.userDisclosureAffordanceAvailable() && this.host.messageFoldDisclosureAvailable()) {
        const hint = expandHint
        return new UserBubbleComponent(
          new Text(sanitizeDisplayText(message.text), 0, 0),
          `${color.roleUser('❯')} `,
          color.roleUserBg,
          {
            thresholdRows: USER_MESSAGE_COMPACT_THRESHOLD_ROWS,
            headRows: USER_MESSAGE_HEAD_ROWS,
            tailRows: USER_MESSAGE_TAIL_ROWS,
            expanded,
            compactMarker: (hiddenRows, available) => this.host.userCompactMarker(hiddenRows, available, hint),
          },
        )
      }
      return new UserBubbleComponent(
        new Text(sanitizeDisplayText(message.text), 0, 0),
        `${color.roleUser('❯')} `,
        color.roleUserBg,
      )
    }
    if (message.kind === 'assistant') {
      // The leading bullet marks the FIRST markdown line; wrapped
      // continuation lines indent under it (kimi prefix+indent parity), so
      // the bullet never floats alone on its own row. The bullet follows
      // the icon style (the whale under emoji, the list bullet under
      // symbols/minimal — the continuation indent depends on it, so it is
      // never hidden). The markdown stays a LIVE child: a terminal resize
      // re-renders it at the new width, so tables reflow instead of
      // re-wrapping a frozen render (the 5a76526 regression).
      const bullet = color.primary(iconPrefix('assistant-bullet', this.host.iconStyle()))
      // The card is the SAME bulleted live Markdown; the subclass only makes
      // that Markdown's own source-cell proof reachable for the search
      // presentation (F2). Every other build (plugin, composite, visual,
      // delivered/interrupted wrapper) is unchanged.
      const makeAssistantText = (text: string): Component => {
        const displayText = sanitizeDisplayText(stripActionCardFences(text))
        return new AssistantMarkdownComponent(
          new Markdown(displayText, 0, 0, markdownTheme, undefined, HOST_MARKDOWN_OPTIONS),
          bullet,
          displayText,
        )
      }
      // ONLY the exact final Assistant row carries a sidecar (the runtime
      // derives it from the complete Direct Session log). Every other answer
      // keeps the original path byte for byte.
      const publications = assistantVisualPresentation(message)?.publications
      const visualBody = publications === undefined || publications.length === 0
        ? undefined
        : this.renderVisualAssistantBody(message, publications, bullet)
      if (visualBody === undefined) {
        // The row no longer carries a qualified visual: no figure geometry may
        // survive as a click/selection/copy target.
        this.host.visualAssistantBodies.delete(message)
        this.host.visualFigureHandles.delete(message)
        this.host.clearVisualSelectionFor(message)
      }
      const body = visualBody ?? (pureActionCardFenceMessage(message)
        ? new Container()
        : message.displayBlocks !== undefined
          ? this.renderAssistantDisplaySequence(message.displayBlocks, makeAssistantText, message)
          : message.content !== undefined && message.content.some(block => block.type !== 'text')
            ? this.renderBlockSequence(message.content, makeAssistantText, message)
            : makeAssistantText(message.text))
      let bodyWithStatus = body
      if (message.interrupted) {
        const interrupted = new Container()
        interrupted.addChild(body)
        const interruptedRow = color.textDimItalic('  (interrupted)')
        interrupted.addChild(new Text(interruptedRow, 0, 0, undefined, layoutSelectionRowsForText(interruptedRow)))
        bodyWithStatus = interrupted
      }
      const withFiles = this.withDeliveredFiles(bodyWithStatus, message, expanded)
      const withCard = this.host.withActionCardTail(withFiles, message, width)
      if (visualBody === undefined) return withCard
      if (withCard === visualBody) return withCard
      return new VisualAssistantDisposalFrame(withCard, visualBody)
    }
    if (message.kind === 'thinking') {
      // The unified Thinking disclosure card (plan §4/§13): COMPACT is
      // the width-aware ThinkingCompactComponent — its rows truncate AT
      // RENDER TIME to the current terminal width, so a resize keeps the
      // fixed three-row geometry and never freezes a stale truncation
      // (the message cache does not key on width). FULL stays a plain
      // Text: the `🌊 Thinking` title plus the whole reasoning body
      // (dim+italic so reasoning never reads like the assistant's actual
      // output), wrapping normally per the Text/Markdown policy; the
      // compact preview is never repeated next to the full body.
      if (!expanded) {
        return new ThinkingCompactComponent(message, this.host.expandHint(expandHint), this.host.iconStyle())
      }
      return expandedThinkingTextComponent(
        message.text === '' ? undefined : sanitizeDisplayText(message.text),
        this.host.iconStyle(),
      )
    }
    if (message.kind === 'system') {
      // Form-aware surfaced Context: a known notice/relay/recall form owns a
      // standalone presentation (producer summary, Agent message, Session
      // recall). An image-bearing PTC row is the exception: a foreign declared
      // form must still keep its ordered structured media on the generic
      // Context path (the specialized rows paint flat text only), and the
      // malformed/form-bearing row stays independent because carriage already
      // requires a genuinely absent form.
      if (isSurfacedContext(message) && !isPtcImageContext(message)) {
        const kind = contextPresentationKind(message)
        const rowOptions = {
          message,
          expanded,
          expandHint: this.host.expandHint(expandHint),
          iconStyle: this.host.iconStyle(),
          senderDisplayName: this.host.contextSenderDisplayNameOf(message),
        }
        if (kind === 'notice') return new NoticeContextRow(rowOptions)
        if (kind === 'relay') {
          return new RelayContextRow({
            ...rowOptions,
            geometry: {
              thresholdRows: USER_MESSAGE_COMPACT_THRESHOLD_ROWS,
              headRows: USER_MESSAGE_HEAD_ROWS,
              tailRows: USER_MESSAGE_TAIL_ROWS,
            },
          })
        }
        if (kind === 'recall') return new RecallContextRow(rowOptions)
      }
      // Labeled entries are context injections: the row names the producer
      // like the Web ContextInjectionRow (Context injection · label), with a notice
      // form's one-line account on the folded row. Unlabeled entries keep
      // the generic section marker.
      if (message.label !== undefined) {
        const row = new Container()
        // The fold stores the icon SEMANTIC; the glyph resolves against the
        // CURRENT icon style, so a live switch repaints already-folded rows.
        // iconPrefix hides the separator entirely when the style hides the
        // icon (minimal) — never a dangling leading space.
        const icon = iconPrefix(message.icon ?? 'context-generic', this.host.iconStyle())
        const label = sanitizedPhysicalLine(message.label)
        if (expanded) {
          const injectionHead = color.textMuted(`${icon}Context injection ${label}`)
          row.addChild(new Text(injectionHead, 0, 0, undefined, layoutSelectionRowsForText(injectionHead)))
          if (isPtcImageContext(message)) {
            // The producer's structured content is the ONE display authority
            // for an image-bearing PTC Context: text and images render in
            // their original order, the flat text (which carries the same
            // markers) is never painted beside it, and each image keeps its
            // real source-occurrence ordinal for the existing /view-image
            // path. Loader-less hosts record a metadata-only occurrence and
            // paint the attachment marker without starting a read.
            row.addChild(this.renderBlockSequence(
              message.content,
              text => new Text(color.textDim(sanitizeDisplayText(text)), 0, 0),
              message,
            ))
          } else {
            // Injected content stays dimmed like tool-card bodies: context is
            // never mistaken for the assistant's actual output. XML-framed
            // envelopes (the skill loader's `<skill_content>` body, the skill
            // catalog and workspace instructions' `<system-reminder>` frame)
            // render their parsed content line by line — never the raw tags
            // (the same no-XML rule as the read/write/skill tool cards); a
            // malformed skill envelope renders no body at all. Plain context
            // text keeps the raw-body behavior.
            const body = systemContextBody(message.text)
            if (body === undefined) {
              row.addChild(new Text(color.textDim(sanitizeDisplayText(message.text)), 0, 0))
            } else {
              for (const line of body) {
                row.addChild(new Text(color.textDim(sanitizeDisplayText(line)), 0, 0))
              }
            }
          }
        } else {
          // The folded row shows the producer's one-line account, falling
          // back to the skill envelope's instruction count (the tool-card
          // `— N lines of instructions` suffix) when the row is a skill
          // injection without a summary, so the fold still says something
          // about what the model received.
          const summary = message.summary === undefined
            ? sanitizedPhysicalLine(skillFoldedPreview(message.text))
            : ` — ${sanitizedPhysicalLine(message.summary)}`
          // Folded rows truncate to one line: a long label/summary must not
          // wrap the context row (same rule as folded thinking). The
          // truncation uses the transcript CONTENT width (the gutter
          // contract), so the baked line fits the paint width exactly and
          // the row can never wrap.
          const foldedContext = truncateToWidth(
            color.textMuted(`${icon}Context injection ${label}${summary} (${this.host.expandHint(expandHint)} to expand)`),
            width,
            '…',
          )
          row.addChild(new Text(foldedContext, 0, 0, undefined, legacySelectionRowsForText(foldedContext)))
        }
        return row
      }
      const unwrapped = sanitizeDisplayText(systemContextBody(message.text)?.join('\n') ?? message.text)
      const text = expanded
        ? `${color.textMuted('§')} ${color.textDim(unwrapped)}`
        : color.textMuted(`§ ${truncateToWidth(preview(unwrapped, 2), Math.max(1, width - 22), '…')} (${this.host.expandHint(expandHint)} to expand)`)
      const rows = text.split('\n')
      const prefixes = expanded
        ? rows.map((_row, index) => (index === 0 ? 2 : 0))
        : rows.map(() => 2)
      return new Text(text, 0, 0, undefined, prefixedSelectionRows(rows, prefixes))
    }
    if (message.kind === 'summary') {
      // Windowing: turns older than the display window collapse to one line.
      const summaryText = color.textDim(sanitizeDisplayText(message.text))
      return new Text(summaryText, 0, 0)
    }
    if (message.kind === 'compaction') {
      // Compaction card (web CompactionItem parity): a title row with the
      // shadowed item/token counts, expandable to the summary body. The
      // running card shows "Compacting context…" until the summary lands.
      // The title icon follows the icon style (hidden under minimal — the
      // text and the error colour carry the state).
      // A CORRELATED manual compaction is the combined owner of its `/compact`
      // command (official CompactionCommandCard parity): the command's name
      // joins the title and its outcome is the presentation fallback — the
      // command's error text and settlement message must not disappear into
      // the hidden row.
      const command = message.sourceCommand
      const commandOutcomeText = command?.outcome?.text === undefined ? undefined : sanitizeDisplayText(command.outcome.text)
      const commandName = command?.name === null || command?.name === undefined ? '' : ` /${sanitizedPhysicalLine(command.name)}`
      // The command's error KIND drives the failed state even when the
      // normalized outcome omitted its text ('' = failed without a message)
      // — a failed manual /compact must never title `Context compacted`.
      const commandError = command !== undefined && command.outcome?.kind === 'error'
        ? commandOutcomeText ?? ''
        : undefined
      const lead = iconLead('compaction', this.host.iconStyle())
      const failed = commandError !== undefined
        ? commandError
        : message.error === undefined ? undefined : sanitizeDisplayText(message.error)
      const title = failed !== undefined
        ? color.error(`${lead}Compaction failed${commandName}`)
        : message.running === true
          ? color.textMuted(`${lead}Compacting context…${commandName}`)
          : color.text(`${lead}Context compacted${commandName}`)
      const counts = (message.items > 0 || message.tokens > 0)
        ? `Compacted ${message.items} history item${message.items === 1 ? '' : 's'} (~${message.tokens} tokens)`
        : ''
      const card = new Container()
      card.addChild(new Text(title, 0, 0, undefined, layoutSelectionRowsForText(title)))
      if (expanded) {
        if (counts !== '') {
          const countsText = color.textDim(counts)
          card.addChild(new Text(countsText, 0, 0, undefined, layoutSelectionRowsForText(countsText)))
        }
        if (message.text !== '') {
          card.addChild(new Markdown(sanitizeDisplayText(message.text), 0, 0, markdownTheme, undefined, HOST_MARKDOWN_OPTIONS))
        } else if (failed !== undefined && failed !== '') {
          card.addChild(new Text(color.error(failed), 0, 0))
        }
        const commandOutcome = commandOutcomeText
        if (commandOutcome !== undefined && commandOutcome !== '' && commandOutcome !== failed) {
          card.addChild(new Text(color.textDim(commandOutcome), 0, 0))
        }
      } else {
        // ONE physical preview row: a multiline command outcome folds to its
        // first line (the full body is the expanded presentation).
        const outcomeFallback = commandOutcomeText ?? (failed !== undefined && failed !== '' ? failed : undefined)
        const outcomePreview = outcomeFallback === undefined ? undefined : firstLine(outcomeFallback)
        const parts = [counts, outcomePreview].filter(part => part !== '' && part !== undefined)
        card.addChild(new Text(truncateToWidth(
          color.textDim(`${parts.join(' — ')}${parts.length === 0 ? '' : ' '}(${this.host.expandHint(expandHint)} to expand)`),
          width,
          '…',
        ), 0, 0))
      }
      return card
    }
    if (message.kind === 'workflow') {
      // The Workflow card owns its Run/Phase disclosure (PR2 plan §7.1) —
      // the generic secondary `expanded` never applies to it.
      return this.toolBody.renderWorkflowCard(message, width)
    }
    if (message.kind === 'command') {
      // The Command-owned host card (post-PR166 plan §11): a real
      // `kind: 'command'` node never routes through the generic Tool
      // renderer. The row keeps the slash-command icon family and the
      // status-pill vocabulary; a no-text success is the pill alone
      // (never a synthetic "executed" body). Long outcomes stay operable:
      // folded shows the ONE-LINE first-line preview, expanded renders the
      // full body (markdown), and the fold is independent of any Thought
      // root.
      const card = new Container()
      const title = message.name === null ? 'command' : `/${sanitizedPhysicalLine(message.name)}`
      // The official args are the VERBATIM raw input INCLUDING the separator
      // whitespace after the name (`parseCommand` keeps it), so the separator
      // is never doubled: a verbatim leading space is kept, a spaceless
      // fragment gets exactly one.
      const rawArgs = message.args === null ? null : sanitizedPhysicalLine(message.args)
      const args = rawArgs === null || rawArgs === '' ? ''
        : /^[\s]/.test(rawArgs) ? rawArgs : ` ${rawArgs}`
      const icon = iconPrefix('slash-command', this.host.iconStyle())
      const pill = message.outcome === null
        ? color.textDim('[running]')
        : message.outcome.kind === 'error'
          ? color.error('[error]')
          : color.success('[ok]')
      const headIdentity = color.textDim(`${icon}${title}${args}`)
      const statusPart = ` ${pill}`
      const visibleStatus = truncateToWidth(statusPart, width, '…')
      const identityBudget = Math.max(0, width - visibleWidth(visibleStatus))
      const visibleIdentity = identityBudget === 0 ? '' : truncateToWidth(headIdentity, identityBudget, '…')
      // Header field regions (row 0): the title is the command NAME, the
      // rendered args the ARGS field (anchors, not raw ordinals — the same
      // rule as the Tool header). The OUTCOME is an anchor-only source while
      // expanded (a markdown body has no provable column mapping); folded,
      // its one-line preview row carries the exact geometry.
      const outcomeText = message.outcome?.text === undefined ? undefined : sanitizeDisplayText(message.outcome.text)
      const outcomePreview = outcomeText === undefined || outcomeText === '' ? undefined : firstLine(outcomeText)
      {
        const commandRegions: SearchSourceRegion[] = []
        const nameStart = visibleWidth(icon)
        const nameEnd = nameStart + visibleWidth(title)
        if (nameEnd > nameStart) {
          commandRegions.push({ sourceKey: transcriptSearchSourceKey({ kind: 'command-field', field: 'name' }), anchorRow: 0, rowStart: 0, rowEnd: 1, columns: { startCol: nameStart, endCol: nameEnd }, enumerable: false })
        }
        if (args !== '') {
          const argsStart = nameEnd
          const argsEnd = argsStart + visibleWidth(args)
          commandRegions.push({ sourceKey: transcriptSearchSourceKey({ kind: 'command-field', field: 'args' }), anchorRow: 0, rowStart: 0, rowEnd: 1, columns: { startCol: argsStart, endCol: argsEnd }, enumerable: false })
        }
        if (!expanded && outcomePreview !== undefined) {
          const previewStart = 2
          const previewEnd = previewStart + visibleWidth(outcomePreview)
          commandRegions.push({ sourceKey: transcriptSearchSourceKey({ kind: 'command-field', field: 'outcome' }), anchorRow: 1, rowStart: 1, rowEnd: 2, columns: { startCol: previewStart, endCol: previewEnd }, enumerable: false })
        }
        if (commandRegions.length > 0) this.host.searchSourceRegionsByMessage.set(message, commandRegions)
        else this.host.searchSourceRegionsByMessage.delete(message)
      }
      if (expanded) {
        const commandHead = `${headIdentity}${statusPart}`
        card.addChild(new Text(commandHead, 0, 0, undefined, layoutSelectionRowsForText(commandHead)))
        const body = outcomeText ?? ''
        if (body !== '') {
          const outcomeColor = message.outcome?.kind === 'error' ? color.error : undefined
          card.addChild(new Markdown(outcomeColor === undefined ? body : outcomeColor(body), 0, 0, markdownTheme, undefined, HOST_MARKDOWN_OPTIONS))
        }
      } else {
        const foldedCommandHead = `${visibleIdentity}${visibleStatus}`
        card.addChild(new Text(foldedCommandHead, 0, 0, undefined, layoutSelectionRowsForText(foldedCommandHead)))
        if (outcomePreview !== undefined) {
          // A disclosure hint appears ONLY when content was actually cut
          // (more lines than the preview, or a width truncation) — a fully
          // visible one-line outcome stays clean. The hint's width is
          // RESERVED up front, so a width cut still leaves the affordance
          // visible instead of truncating it away with the preview tail.
          const truncated = (outcomeText?.includes('\n') === true)
            || visibleWidth(outcomePreview) > Math.max(0, width - 2)
          const outcomeColor = message.outcome?.kind === 'error' ? color.error : color.textDim
          const hint = truncated ? color.textDim(` (${this.host.expandHint(expandHint)} to expand)`) : ''
          const previewBudget = hint === '' ? width : Math.max(2, width - visibleWidth(hint))
          const preview = truncateToWidth(`  ${outcomeColor(outcomePreview)}`, previewBudget, '…')
          const previewRow = truncateToWidth(`${preview}${hint}`, width, '…')
          const previewEnd = Math.min(visibleWidth(previewRow), 2 + visibleWidth(outcomePreview))
          card.addChild(new Text(previewRow, 0, 0, undefined, [{
            kind: 'content',
            spans: previewEnd > 2 ? [{ startCol: 2, endCol: previewEnd }] : [],
            joinBefore: undefined,
            owner: this.host.renderOwner(),
            row: 0,
          }]))
        }
      }
      return card
    }
    if (message.kind === 'tool' && message.origin === 'tool-not-started') {
      // Host-owned TOOL_NOT_STARTED diagnostic: the assistant REQUESTED
      // the tool but Harness never recorded it started. Never the
      // executed-tool presentation — no `$ command`/diff/read preview, no
      // [ok]/[running] pill, no ToolPresenter or extension renderer. The
      // literal "not started" wording is the primary semantic label; the
      // expanded body is the authoritative DSH recovery guidance.
      const card = new Container()
      const identity = message.name === '' || message.name === 'tool'
        ? 'Tool request not started'
        : `Tool request not started · ${sanitizedPhysicalLine(toolTitle(message.name))}`
      card.addChild(new Text(color.error(truncateToWidth(identity, width, '…')), 0, 0))
      if (expanded && message.result !== '') {
        addContiguousTextRows(card, message.result.split('\n').map(line => color.textDim(sanitizeDisplayText(line))))
      }
      return card
    }
    // Tool card: the Web row-model header (design title + relativized args
    // summary + status pill), with the result body when expanded. The whole
    // header reads dim like every other intermediate step; only the status
    // pill keeps its semantic color (ok/error/running).
    const card = new Container()
    const header = toolCardHeader(message.name, message.args, this.host.workspaceRoot())
    // Display-only projection of the derived header: a tool name or arg that
    // echoes model/Host text can never carry a terminal control into the row.
    const headerTitle = sanitizedPhysicalLine(header.title)
    const headerSummary = sanitizedPhysicalLine(header.summary)
    const action = compactToolPresentation(message.name, message.args, message.result, {
      isError: message.status === 'error',
      ...(message.error === undefined ? {} : { error: message.error }),
    })
    const callPreview = parseCallPreview(message.name, message.args)
    const isPatchEdit = message.name === 'edit' || message.name === 'apply_patch'
    const patchLocationsCount = message.name === 'apply_patch' ? applyPatchLocationsCount(message.args) : 0
    // A settled Edit/Apply patch's structured result is the applied-diff
    // source for both the folded preview and the expanded body. Other cards
    // keep the existing result-presenter path below; running/error cards use
    // call preview.
    const editResultView = isPatchEdit && message.status === 'ok'
      ? this.toolResultView(message)
      : undefined
    const resultViewForEdit = editResultView?.card === 'diff' ? editResultView : undefined
    const patchStoppedMeta = message.name === 'apply_patch'
      && message.status === 'ok'
      && typeof message.meta === 'object'
      && message.meta !== null
      && !Array.isArray(message.meta)
      && (message.meta as Record<string, unknown>).stopped === true
    const patchStopped = message.name === 'apply_patch'
      && message.status === 'ok'
      && ((editResultView?.card === 'diff' && editResultView.title === 'Apply patch (stopped)') || patchStoppedMeta)
    const editDiffs = isPatchEdit
      ? resultViewForEdit !== undefined
        ? resultViewForEdit.diffs
        : message.name === 'apply_patch' && patchStopped
          ? undefined
          : callPreview?.kind === 'diff'
            ? callPreview.diffs
            : undefined
      : undefined
    const diffBody = isPatchEdit
      ? editDiffs
      : callPreview?.kind === 'diff'
        ? callPreview.diffs
        : undefined
    const statsDiffs = isPatchEdit && message.status !== 'error' ? editDiffs : undefined
    const diffStats = statsDiffs === undefined ? undefined : summarizeDiffs(statsDiffs)
    const diffStatsLabel = diffStats === undefined
      ? ''
      : [
          diffStats.added > 0 ? `+${diffStats.added}` : '',
          diffStats.removed > 0 ? `-${diffStats.removed}` : '',
        ].filter(part => part !== '').join(' ')
    const structuredEditDiff = isPatchEdit && message.status === 'ok' && resultViewForEdit?.card === 'diff'
    // Action identities use a dot separator (`Send message · child-1`) while
    // the existing Web-style rows retain their historical space separator.
    const summary = headerSummary === '' ? '' : action !== undefined ? ` · ${headerSummary}` : ` ${headerSummary}`
    // The glyph resolves through the icon registry against the CURRENT
    // style; iconPrefix drops the separator when the style hides the icon
    // (minimal) — the header starts directly with the title.
    const icon = iconPrefix(toolIconSemantic(message.name), this.host.iconStyle())
    const pill = message.status === 'ok'
      ? color.success('[ok]')
      : message.status === 'error'
        ? color.error('[error]')
        : color.textDim('[running]')
    const headIdentity = color.textDim(`${icon}${headerTitle}${summary}`)
    const statusPart = ` ${pill}`
    const statsPart = diffStatsLabel === '' ? '' : `  ${color.textDim(diffStatsLabel)}`
    const head = `${headIdentity}${statusPart}${statsPart}`
    // Header field regions (row 0): the design title is the tool NAME (a
    // direct projection) and the rendered summary is its ARGS. The rendered
    // summary is a PRESENTER projection of the raw args (description-preferred,
    // relativized, …), so it anchors but can never prove a raw args ordinal.
    // The body/result has no provable mapping either: it anchors the card top.
    {
      const toolRegions: SearchSourceRegion[] = []
      const nameStart = visibleWidth(icon)
      const nameEnd = nameStart + visibleWidth(headerTitle)
      if (nameEnd > nameStart) {
        // `header.title` is a DESIGN TITLE (`web_search` → `Search`,
        // unknown → `Tool call`), not the raw name: anchor only.
        toolRegions.push({ sourceKey: transcriptSearchSourceKey({ kind: 'tool-field', field: 'name' }), anchorRow: 0, rowStart: 0, rowEnd: 1, columns: { startCol: nameStart, endCol: nameEnd }, enumerable: false })
      }
      if (headerSummary !== '') {
        const argsStart = nameEnd + visibleWidth(action !== undefined ? ' · ' : ' ')
        const argsEnd = argsStart + visibleWidth(headerSummary)
        toolRegions.push({ sourceKey: transcriptSearchSourceKey({ kind: 'tool-field', field: 'args' }), anchorRow: 0, rowStart: 0, rowEnd: 1, columns: { startCol: argsStart, endCol: argsEnd }, enumerable: false })
      }
      if (toolRegions.length > 0) this.host.searchSourceRegionsByMessage.set(message, toolRegions)
    }
    const visibleStatus = truncateToWidth(statusPart, width, '…')
    const identityBudget = Math.max(0, width - visibleWidth(visibleStatus))
    const visibleIdentity = identityBudget === 0 ? '' : truncateToWidth(headIdentity, identityBudget, '…')
    const headWithoutStats = `${visibleIdentity}${visibleStatus}`
    const statsBudget = Math.max(0, width - visibleWidth(headWithoutStats))
    const singleLineHead = statsPart === '' || statsBudget === 0
      ? headWithoutStats
      : `${headWithoutStats}${truncateToWidth(statsPart, statsBudget, '…')}`
    const expandedHead = isPatchEdit || isLocalShellCard(message) ? singleLineHead : head
    // LOCAL `!`/`!!` shell cards read the master expand switch (plan §5.3),
    // never the unbounded turn marker: collapsed by default so a long log
    // cannot fill the TUI, expanded only while the expand switch is on.
    const localShell = isLocalShellCard(message)
    if (expanded) {
      // Action headers and payloads are live width-aware components; every
      // other host card keeps its existing Text path and cache behavior.
      card.addChild(action === undefined
        ? new Text(expandedHead, 0, 0, undefined, layoutSelectionRowsForText(expandedHead))
        : new CompactTextPreview(head, 1, ''))
      // An explicitly expanded card renders diff bodies in full; the
      // default recent-turn view caps them (kimi parity). The flag is
      // the FULL REVEAL: the per-card override (the fullscreen secondary
      // disclosure) or any REGULAR Focus expanded root — a capped diff in
      // regular mode would have no mouse affordance to open it.
      this.toolBody.renderToolBody(card, message, fullReveal, editResultView, editDiffs, patchLocationsCount, patchStopped)
      if (localShell) {
        const submission = this.host.localShellSubmissionOf(message)
        if (submission !== undefined) {
          const headline = submission.kind === 'uncertain'
            ? 'Session submission uncertain — do not retry automatically'
            : 'Session submission not written'
          card.addChild(new Text(color.textDim(`${headline}\n${sanitizeDisplayText(submission.reason)}`), 0, 0))
        }
      }
    } else {
      if (action !== undefined) {
        // Action cards deliberately keep the stable header separate from the
        // payload. CompactTextPreview wraps/truncates at render time, so this
        // same cached card remains correct after every resize.
        card.addChild(new CompactTextPreview(head, 1, ''))
        if (action.payload !== undefined && action.payload !== '') {
          card.addChild(new CompactTextPreview(color.textDim(sanitizeDisplayText(action.payload)), 2, '  '))
        }
        if (action.result !== undefined && action.result !== '') {
          const actionResult = sanitizeDisplayText(action.result)
          const result = message.status === 'error' ? color.error(actionResult) : color.textDim(actionResult)
          card.addChild(new CompactTextPreview(result, 1, '  '))
        }
        return card
      }
      // Folded cards render 2–3 rows instead of one cramped line: the header
      // row, then the call preview (bash `$ command` / edit-write diff —
      // kimi parity: the command and the change are visible without
      // expanding), then the result preview. Read cards keep the envelope
      // summary (`— N lines`), never a dump of the raw XML. Every row
      // truncates to the terminal width, so a folded block never wraps.
      // LOCAL `!`/`!!` shell cards get their OWN folded layout: the header,
      // the single command row and one settled outcome row. The retained
      // bounded output is reachable through the existing card expansion.
      if (localShell) {
        this.renderLocalShellFolded(card, message, singleLineHead, width)
        return card
      }
      const rows: string[] = []
      const rowPrefixes: Array<{ prefix: number; kind: 'content' | 'layout' | 'legacy' }> = []
      const pushRow = (text: string, prefix = 0, kind: 'content' | 'layout' | 'legacy' = 'content'): void => {
        rows.push(text)
        rowPrefixes.push({ prefix, kind })
      }
      // The header already carries friendly summaries (todo counts, web
      // query/url via SUMMARY_KEYS, skill name via the first string arg),
      // so the folded preview only adds a tool identity when the header
      // summary is empty (e.g. an arg shape the generic derivation cannot
      // read). Web/skill/todo never need it — their headers are friendly.
      const foldedCall = headerSummary === '' ? sanitizedPhysicalLine(foldedCallPreview(message.name, message.args)) : ''
      const timelineReceipt = message.status === 'ok' ? parseTimelineReceipt(message.meta) : undefined
      let resultPreview: string
      if (message.name === 'read') {
        resultPreview = readFoldedPreview(message.result)
      } else if (message.name === 'write') {
        // The write tool's result is an XML confirmation envelope
        // (`<path>…</path> <type>…</type> <content>Updated file</content>`,
        // no content echo). The folded row shows the verb (` — Updated`),
        // never the raw envelope — the same no-XML rule as read cards; a
        // malformed envelope shows no preview at all.
        resultPreview = writeFoldedPreview(message.result)
      } else if (message.name === 'skill') {
        // The skill tool's result is a `<skill_content>` instruction block.
        // The folded row shows the instruction size (` — N lines of
        // instructions`); the header already carries `skill · <name>`.
        resultPreview = skillFoldedPreview(message.result)
      } else if (message.name === 'read_image') {
        // read_image's result is a `<path>/<type>image/<content>` envelope
        // (the companion block is the image payload, never text). The
        // folded row shows the content summary (e.g. ` — PNG image ·
        // 800x600 px`), never the raw envelope.
        resultPreview = imageFoldedPreview(message.result)
      } else if (isVisualToolName(message.name)) {
        // The three visual tools carry machine blocks (the projected
        // `visual-ref-v2:` line, the chart/SVG fact and present_visual's
        // `visual-published-v1:` receipt) beside their human text. The folded
        // preview reads the SAME source-aware projection as the expanded body,
        // so no machine line ever appears in one row of the folded card.
        const human = humanFacingVisualResult({
          toolName: message.name,
          blocks: message.resultBlocks,
          text: message.result,
        })
        resultPreview = human.text === '' ? '' : ` — ${preview(human.text, RESULT_PREVIEW_LINES)}`
      } else if (message.name === 'ask_user_question') {
        // The folded preview never shows the raw `{"answers":[…]}` JSON the
        // tool's render text carries (Web AskQuestionRow parity): the
        // answered-count summary replaces it when parseable. A FAILED call
        // shows no summary at all (its error identity is the verdict), and
        // an unparseable result shows no preview either — the no-JSON
        // contract holds even for malformed text.
        const summary = message.error === undefined ? askAnswersSummary(this.host.questionAnswerText(message)) : undefined
        resultPreview = summary === undefined ? '' : ` — ${summary}`
      } else if (GOAL_TOOL_NAMES.has(message.name)) {
        // Same rule for the goal family: the folded preview summarizes the
        // `{"goal":…}` result (`phase active · revision 3 · 2/6 rounds`,
        // `no goal set`) instead of dumping raw JSON; failed calls and
        // unparseable results show no preview.
        const summary = message.error === undefined ? goalResultSummary(message.result) : undefined
        resultPreview = summary === undefined ? '' : ` — ${summary}`
      } else if (FOLDED_JSON_RESULT_TOOLS.has(message.name)) {
        // Web parity: the folded row never shows the result JSON. The TUI
        // keeps its result-preview row but shows a parsed summary (schedule/
        // cordis: derived phrases) — and NO preview at all when nothing can be
        // derived, never raw JSON.
        // A failed call's summary doubles as its error identity (e.g. a
        // schedule error object's code), so it is NOT suppressed.
        const summary = foldedResultSummaryFor(message.name, message.result)
        resultPreview = summary === undefined || summary === '' ? '' : ` — ${summary}`
      } else if (timelineReceipt !== undefined) {
        resultPreview = timelineFoldedPreview(timelineReceipt, this.host.timelineReceiptDecimals())
      } else if (XML_ENVELOPE_RESULT_TOOLS.has(message.name) && message.result.trimStart().startsWith('<')) {
        // Defensive: every XML-envelope tool above (read/write/skill/
        // read_image) has its own parser branch, so this arm only fires
        // when a NEW envelope tool is added without registering its parser
        // here. Register it in XML_ENVELOPE_RESULT_TOOLS and add the
        // branch — never let an envelope fall through to the raw preview.
        resultPreview = ''
      } else {
        resultPreview = message.result === ''
          ? ''
          : ` — ${preview(message.result, RESULT_PREVIEW_LINES)}`
      }
      if (structuredEditDiff) resultPreview = ''
      if (patchStopped) resultPreview = ' — stopped (partial)'
      // Display-only projection of the folded result preview: captured
      // terminal stdout keeps whitelisted SGR, every other external result is
      // plain text. Never applied to the theme-painted head rows. For captured
      // terminal streams the order is load-bearing:
      //   1. project the FULL result first — a lone CR is a zero-width control
      //      raw but a visible space after the log policy, so previewing raw
      //      text would under-measure the folded row and let CR records widen
      //      it past the single-row budget;
      //   2. fold the SAFE LF records into the preview;
      //   3. re-project the SHORTENED preview so the app-owned reset rides at
      //      its tail (the full-log reset was cut away), then fold any
      //      residual break the policy introduced.
      if (resultPreview !== '') {
        if (TERMINAL_RESULT_TOOLS.has(message.name)) {
          const logged = sanitizeDisplayLog(message.result)
          const folded = logged === '' ? '' : ` — ${preview(logged, RESULT_PREVIEW_LINES)}`
          resultPreview = sanitizeDisplayLog(folded).replace(/[\r\n]+/g, ' ')
        } else {
          resultPreview = sanitizedPhysicalLine(resultPreview)
        }
      }
      const callHead = foldedCall === '' ? '' : foldedCall
      const headWithPreview = `${expandedHead}${callHead}${resultPreview}`
      if (callPreview?.kind === 'bash' && callPreview.command !== '') {
        // The command row owns the result preview's separate line (kimi
        // ShellExecution layout), so the head row carries no result text.
        pushRow(truncateToWidth(`${head}${callHead}`, width, '…'), 0, 'layout')
        const commandLines = sanitizeDisplayText(callPreview.command).split('\n')
        const shown = commandLines.slice(0, FOLDED_COMMAND_LINES)
        const prompt = color.shellMode('$ ')
        const indent = '  '
        const contentWidth = Math.max(1, width - visibleWidth(indent) - visibleWidth(prompt))
        pushRow(`${indent}${prompt}${truncateToWidth(color.textDim(shown[0] ?? ''), contentWidth, '…')}`, visibleWidth(indent) + visibleWidth(prompt))
        for (const line of shown.slice(1)) {
          pushRow(`${indent}${' '.repeat(visibleWidth(prompt))}${truncateToWidth(color.textDim(line), contentWidth, '…')}`, visibleWidth(indent) + visibleWidth(prompt))
        }
        if (commandLines.length > FOLDED_COMMAND_LINES) {
          pushRow(color.textDim(`${indent}… ${commandLines.length - FOLDED_COMMAND_LINES} more command lines (${this.host.expandHint(expandHint)} to expand)`), 2)
        }
        // The result preview gets its own row so the command never shares a
        // line with output (kimi ShellExecution layout).
        if (resultPreview !== '') {
          pushRow(color.textDim(`  ${resultPreview}`), 2)
        }
      } else if (diffBody !== undefined && diffBody.length > 0) {
        pushRow(truncateToWidth(`${headWithPreview}`, width, '…'), 0, 'legacy')
        for (const diffRow of renderDiffViewRows(diffBody, this.host.workspaceRoot(), {
          maxLines: FOLDED_DIFF_LINES,
          expandHint: `${this.host.expandHint(expandHint)} to expand`,
          headerMode: message.name === 'apply_patch'
            ? diffBody.length === 1 && patchLocationsCount <= 1 ? 'none' : 'full'
            : message.name === 'edit'
              ? diffBody.length === 1 ? 'none' : 'stats-only'
              : 'full',
        })) {
          if (diffRow.kind === 'layout') pushRow(`  ${diffRow.line}`, 0, 'layout')
          else pushRow(`  ${diffRow.line}`, 2 + diffRow.prefixWidth)
        }
      } else if (structuredEditDiff) {
        pushRow(truncateToWidth(`${headWithPreview}`, width, '…'), 0, 'legacy')
      } else {
        pushRow(truncateToWidth(headWithPreview, width, '…'), 0, 'legacy')
      }
      const foldedSelectionRows: RowSelectionMeta[] = rows.map((row, index) => {
        const meta = rowPrefixes[index]!
        if (meta.kind === 'layout' || meta.kind === 'legacy') {
          return { kind: meta.kind, spans: [], joinBefore: undefined, owner: this.host.renderOwner(), row: index }
        }
        const width = visibleWidth(row)
        // A folded diff/command source blank paints only its gutter/prefix.
        // It is still a real source line and must contribute a hard newline.
        return width <= meta.prefix
          ? { kind: 'blank', spans: [], joinBefore: undefined, owner: this.host.renderOwner(), row: index }
          : { kind: 'content', spans: [{ startCol: meta.prefix, endCol: width }], joinBefore: undefined, owner: this.host.renderOwner(), row: index }
      })
      card.addChild(new Text(rows.join('\n'), 0, 0, undefined, foldedSelectionRows))
    }
    // PTC nested sub-calls (`tool/ptc-dispatch` events): recursively
    // attached to the parent card, never top-level surface items. The child
    // tree is ALWAYS visible under the parent — the root Code disclosure
    // only controls the run_code program/details, never the sub-calls. The
    // hit rows are recorded at render time (the renderer owns the exact
    // layout) and consumed by the fullscreen click map.
    if (message.subCalls !== undefined && message.subCalls.length > 0) {
      const hits: Array<{ top: number; height: number; subCallId: string }> = []
      const regions: SearchSourceRegion[] = []
      let row = 0
      let total = 0
      for (const child of message.subCalls) {
        const rows = this.toolBody.renderSubCall(card, child, width, 2, hits, regions, row, [child.subCallId ?? ''], expanded, 0)
        row += rows
        total += rows
      }
      this.host.subCallHitsByMessage.set(message, { hits, regions, total })
    }
    return card
  }

  /**
   * M7: present one message through the plugin renderer registry. Returns
   * the compiled component, or undefined (host fallback). The tool branch
   * uses the keyed tool renderer; other kinds use the message chain.
   * @param message - the transcript message.
   * @param boundary - the fold boundary (the snapshot's expanded state).
   */
  renderThroughExtensions(
    message: TranscriptMessage,
    expanded: boolean,
  ): { component: Component; rendererId: string } | undefined {
    const registry = this.host.renderers()
    if (registry === undefined) return undefined
    const snapshot = semanticSnapshotOf(message)
    if (snapshot === undefined) return undefined
    if (snapshot.kind === 'tool' && snapshot.tool !== undefined) {
      // The tool snapshot's expanded state is the SAME effective rule the
      // host renderer uses (the secondary-disclosure rule) — a plugin
      // renderer must never see a recent tool as expanded inside an open
      // Thought when the host keeps it compact (review finding).
      const tool = { ...snapshot.tool, expanded }
      const compiled = new Map<string, Component>()
      const rendered = registry.renderToolOwned(tool, (id, owner, error) => this.host.onRendererError({ id, error, slot: 'tool', owner }), (id, owner, view) => {
        const component = this.compileExtensionViewIsolated(view, id, owner, 'tool')
        if (component === undefined) return false
        compiled.set(id, component)
        return true
      })
      if (rendered === undefined) return undefined
      const component = compiled.get(rendered.rendererId) ?? this.compileExtensionViewIsolated(rendered.view, rendered.rendererId, rendered.owner, 'tool')
      if (component === undefined) return undefined
      // P1-08: a SUCCESSFUL render clears the renderer's failure record.
      this.host.onRendererRecovered({ id: rendered.rendererId, slot: 'tool', owner: rendered.owner })
      return { component, rendererId: rendered.rendererId }
    }
    const compiled = new Map<string, Component>()
    const rendered = registry.renderMessageOwned(snapshot, (id, owner, error) => this.host.onRendererError({ id, error, slot: 'message', owner }), (id, owner, view) => {
      const component = this.compileExtensionViewIsolated(view, id, owner, 'message')
      if (component === undefined) return false
      compiled.set(id, component)
      return true
    })
    if (rendered === undefined) return undefined
    const component = compiled.get(rendered.rendererId) ?? this.compileExtensionViewIsolated(rendered.view, rendered.rendererId, rendered.owner, 'message')
    if (component === undefined) return undefined
    // P1-08: a SUCCESSFUL render clears the renderer's failure record.
    this.host.onRendererRecovered({ id: rendered.rendererId, slot: 'message', owner: rendered.owner })
    return { component, rendererId: rendered.rendererId }
  }

  /**
   * M7 (P1-07): compile a renderer-returned view INSIDE the per-renderer
   * isolation boundary. `RendererRegistry.render*` catches throws from
   * `record.render()`, but the returned view's compilation is a separate
   * hostile surface (a throwing `spans` getter, a broken tree shape) — a
   * compile failure must ABDICATE to the host card (undefined) like a
   * render throw, never escape into the render path. The failure is
   * recorded through the same bounded health sink.
   */
  compileExtensionViewIsolated(view: ExtensionView, rendererId: string, owner: string, slot?: 'message' | 'tool'): Component | undefined {
    try {
      return compileView(view).component
    } catch (error) {
      this.host.onRendererError({ id: rendererId, error, slot, owner })
      return undefined
    }
  }

  /**
   * The expanded card's terminal-command row: `$ cmd` (bash) or `PS> cmd`
   * (pwsh) in the shell prompt token, dimmed (kimi ShellExecution parity —
   * the folded card shows the command; the expanded body must not drop
   * it). Multi-line commands render every line under the prompt. No-op for
   * an empty command.
   * @param card - the card container to fill.
   * @param command - the command text.
   * @param prompt - the shell prompt token (`$ ` or `PS> `).
   */
  addTerminalCommandRow(card: Container, command: string, prompt: string): void {
    if (command === '') return
    const styledPrompt = color.shellMode(prompt)
    const lines = sanitizeDisplayText(command).split('\n')
    const rows: string[] = []
    const prefixes: number[] = []
    for (const [index, line] of lines.entries()) {
      const prefix = index === 0 ? styledPrompt : ' '.repeat(visibleWidth(styledPrompt))
      rows.push(`${prefix}${color.textDim(line)}`)
      prefixes.push(visibleWidth(prefix))
    }
    addContiguousTextRows(card, rows, prefixes)
  }

  /**
   * The folded (collapsed) layout of a LOCAL `!`/`!!` shell card: at most
   * three physical rows — the card head, the `$ command` row, and (settled
   * only) one authoritative outcome row. A running card never paints a fake
   * live output; the retained bounded streams stay in the expanded body.
   * The capture layer is untouched — this is display policy only.
   * @param card - the card container to fill.
   * @param message - the local shell tool message (name 'shell', unbounded
   *   turn — see {@link isLocalShellCard}).
   * @param head - the already-rendered card head line.
   */
  renderLocalShellFolded(
    card: Container,
    message: Extract<TranscriptMessage, { kind: 'tool' }>,
    head: string,
    width: number,
  ): void {
    const running = message.status === 'running'
    const indent = '  '
    const contentWidth = Math.max(1, width - visibleWidth(indent) - 2)
    const rows = [truncateToWidth(head, width, '…')]
    const rowPrefixes = [0]
    // The command row (kimi ShellExecution layout): the local shell card's
    // `args` IS the raw command string (never JSON).
    const prompt = color.shellMode('$ ')
    rows.push(`${indent}${prompt}${truncateToWidth(color.textDim(sanitizedPhysicalLine(message.args)), contentWidth, '…')}`)
    rowPrefixes.push(visibleWidth(indent) + visibleWidth(prompt))
    if (running) {
      card.addChild(new Text(rows.join('\n'), 0, 0, undefined, prefixedSelectionRows(rows, rowPrefixes)))
      return
    }
    const body = sanitizeDisplayLog(message.result)
    const summary = localShellOutcomeSummary(body, message.status)
    const submission = this.host.localShellSubmissionOf(message)
    const fullMarker = submission === undefined
      ? ''
      : submission.kind === 'uncertain' ? 'submission uncertain' : 'not submitted'
    const shortMarker = submission === undefined
      ? ''
      : submission.kind === 'uncertain' ? 'uncertain' : 'not sent'
    const marker = fullMarker !== '' && visibleWidth(fullMarker) + 3 < contentWidth ? fullMarker : shortMarker
    const markerText = marker === '' ? '' : ` · ${marker}`
    const markerWidth = visibleWidth(markerText)
    const hint = this.localShellExpandHint()
    const wantsHint = hint !== '' && summary !== '' && (localShellHasHiddenBody(body, summary) || submission !== undefined)
    const suffixText = wantsHint ? ` (${hint} to expand)` : ''
    const suffixWidth = suffixText === '' ? 0 : visibleWidth(suffixText)
    // The Host outcome, the persistent submission marker and the hint share
    // ONE physical row budget. The marker is a safety fact and never yields;
    // the hint yields first, and the summary gets what remains.
    const showHint = suffixText !== '' && markerWidth + suffixWidth + 8 <= contentWidth
    const summaryBudget = Math.max(1, contentWidth - markerWidth - (showHint ? suffixWidth : 0))
    const suffix = showHint ? color.textDim(suffixText) : ''
    if (summary !== '' || markerText !== '') {
      rows.push(`${indent}${truncateToWidth(color.textDim(summary), summaryBudget, '…')}${markerText === '' ? '' : color.textDim(markerText)}${suffix}`)
      rowPrefixes.push(visibleWidth(indent))
    }
    card.addChild(new Text(rows.join('\n'), 0, 0, undefined, prefixedSelectionRows(rows, rowPrefixes)))
  }

  /** The shell card's operable expand verb for the CURRENT surface; empty
   * when no owner can really open it (fail open, no dead hint). */
  localShellExpandHint(): string {
    if (this.host.isFullscreen()) return this.host.expandHint('click')
    return this.host.keybindings().keyHint('app.transcript.toggleExpand') === '' ? '' : this.host.expandHint('fold')
  }

  toolResultView(
    message: Extract<TranscriptMessage, { kind: 'tool' }>,
  ): ReturnType<ToolPresenter['result']> {
    return this.host.present()?.result(message.name, message.args, {
      content: message.resultBlocks ?? [],
      isError: message.status === 'error',
      ...message.meta === undefined ? {} : { meta: message.meta },
    })
  }

  /**
   * Capture the image occurrences produced while one HOST message component
   * is built. The previous capture buffer is restored in `finally`, so a
   * throwing or nested host build never leaks or clobbers another build's
   * candidate list; the captured list is committed to the host map in the
   * same `finally` (the pre-migration behavior).
   */
  withCapturedImageOccurrences<T>(message: TranscriptMessage, build: () => T): T {
    const previous = this.host.capturedImageOccurrences.get()
    const occurrences: TranscriptImageOccurrence[] = []
    this.host.capturedImageOccurrences.set(occurrences)
    try {
      return build()
    } finally {
      this.host.capturedImageOccurrences.set(previous)
      this.host.messageImageOccurrences.set(message, occurrences)
    }
  }
}
