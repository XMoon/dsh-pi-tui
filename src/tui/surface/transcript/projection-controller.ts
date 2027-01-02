/**
 * Transcript projection controller (Phase 2B): the single owner of the
 * transcript projection state — folded messages, local shell cards, turn
 * activities, component caches, mounted blocks, image/visual occurrence
 * records, the projection render profiler, and the `#8 pendingTailRows` lane.
 * The facade composes it through a narrow host seam.
 * @module @xmoon76/dsh-pi-tui/tui/surface/transcript/projection-controller
 */

import {
  Container,
  Text,
  truncateToWidth,
  type Component,
} from '@xmoon76/pi-tui'
import type { ImageLoader } from '../../../client/media/image/loader.ts'
import type { UserShellPresentationPlacement, UserShellSubmissionState } from '../../../app/submission/user-shell.ts'
import type { DisplayPreset } from '../../../domain/display/preset.ts'
import { isFocusDisplayPreset } from '../../../domain/display/preset.ts'
import type { IconStyle } from '../../../domain/display/icons.ts'
import type { ImageAttachmentRefLike } from '../../../domain/media/types.ts'
import type { RunPhase } from '../../../domain/status/types.ts'
import type { TranscriptWindowState } from '../../../domain/transcript/window.ts'
import type { StreamingToolPreview } from '../../../app/surface/streaming-tool-preparing.ts'
import type { TranscriptInheritedHistoryFacts } from '../../../app/surface/display-seam.ts'
import type { TranscriptMessage, TurnActivity } from '../../../transcript.ts'
import type { PendingTailRow } from '../../../app/surface/pending-presentation.ts'
import { MAX_SETTLED_LOCAL_SHELL_CARDS } from '../../app/transcript-format.ts'
import {
  sameContextClusterShape,
  samePendingTailRow,
  sameStreamingToolPreviews,
  sameTranscriptBlockShape,
  sameWorkSpanShape,
} from '../../app/transcript-values.ts'
import { userDisclosureMountAction } from '../../app/disclosure.ts'
import { fullscreenRowEntry } from '../../app/transcript-hit-geometry.ts'
import {
  compactClusterSignature,
  compactWorkSignature,
  normalTranscriptBlockHeight,
} from '../../app/search-reveal-helpers.ts'
import { isLocalShellCard } from '../../components/transcript/local-shell-card.ts'
import {
  FocusLivePaddingComponent,
  Spacer,
  TranscriptGutterComponent,
  transcriptContentWidth,
} from '../../components/transcript-leaves.ts'
import { prefixedSelectionRows } from '../../components/transcript/selection-provenance.ts'
import { color } from '../../theme/runtime.ts'
import type { WelcomeCard } from '../../components/welcome-card.ts'
import { activityClockOf, resolveWorkLifetimes } from '../../transcript/activity-clock.ts'
import {
  clusterByMemberOf,
  projectTranscriptStructure,
  workByMemberOf,
  type TranscriptWorkSpan,
} from '../../transcript/structure.ts'
import { summarizeWorkSpan } from '../../transcript/work-summary.ts'
import type { ContextCluster } from '../../transcript/context-structure.ts'
import type { FocusTimingStore } from '../../transcript/focus-timing.ts'
import type { ToolPresenter } from '../../transcript/tool-presentation.ts'
import type { CompactActionSource, CompactActionStats } from '../../transcript/process-summary.ts'
import {
  compactActionPresentation,
  compactActionSignature,
  compactActionStatsSignature,
  type CompactActionPresentation,
} from '../../components/transcript/compact-process-preview.ts'
import { CompactWorkComponent } from '../../components/transcript/compact-work.ts'
import { ContextClusterComponent } from '../../components/transcript/context-cluster.ts'
import { FocusActivityComponent } from '../../components/transcript/focus-activity.ts'
import { ImageThumbnail, type ImageThumbnailTheme } from '../../components/media/image-thumbnail.ts'
import {
  SearchHighlightComponent,
  type RenderedSearchScrollRange,
  type RenderedSearchSelection,
  type SearchSourceRegion,
} from '../../components/transcript/search-presentation.ts'
import type { PaintedTargetSegment } from '../../components/transcript/search-viewport.ts'
import { parseTimelineReceipt, timelineActionDisplay } from '../../timeline/receipt-presentation.ts'
import { createTranscriptRenderProfiler } from '../../diagnostics/transcript-render-profile.ts'
import type { ImageGraphics } from '../../graphics/native-image.ts'
import type { ImageProtocolPreference } from '../../graphics/image-protocol-preference.ts'
import type {
  CanonicalTranscriptIndex,
  FullscreenRowEntry,
  LocalShellEntry,
  MessageComponentEntry,
  RenderedTranscriptBlock,
  RenderedViewSearchState,
  TranscriptImageHit,
  TranscriptImageOccurrence,
  TranscriptPresentationDiagnostics,
  TranscriptRebuildReason,
  TranscriptRenderBlock,
  TranscriptSearchPresentation,
  TranscriptSearchPresentationDiagnostics,
  TranscriptSearchPresentationTarget,
  TranscriptVisualHandle,
} from '../../app/types.ts'
import type {
  TranscriptSubCallHits,
  TranscriptVisualBodyRecord,
  TranscriptWorkflowHits,
} from './message-renderer.ts'

/** The effective transcript window descriptor committed by setTranscript. */
export type TranscriptWindowSnapshot = TranscriptWindowState & {
  firstTurn?: number
  lastTurn?: number
  hasOlder?: boolean
  hasNewer?: boolean
}

/** The narrow TuiApp composition seam the projection controller reads/calls. */
export interface TranscriptProjectionHost {
  // ── Stable references / environment ────────────────────────────────────
  terminalColumns(): number
  messagesView(): Container
  welcomeCard(): WelcomeCard
  displayPreset(): DisplayPreset
  isFullscreen(): boolean
  sideSessionId(): string | undefined
  transcriptWindow(): TranscriptWindowSnapshot | undefined
  setTranscriptWindow(window: TranscriptWindowSnapshot | undefined): void
  transcriptWindowHint(): string
  refreshTranscriptWindowHint(): void
  setRawTranscriptMessages(messages: readonly TranscriptMessage[]): void
  inheritedHistoryFacts(): TranscriptInheritedHistoryFacts | undefined
  setInheritedHistoryFacts(facts: TranscriptInheritedHistoryFacts | undefined): void
  lastCommittedInheritedFolded(): boolean
  setLastCommittedInheritedFolded(value: boolean): void
  isInheritedHistoryFoldedActive(): boolean
  inheritedHistoryFolded(): boolean
  computeDisplayedMessages(): readonly TranscriptMessage[]
  streamingToolPreviews(): readonly StreamingToolPreview[]
  setStreamingToolPreviews(previews: readonly StreamingToolPreview[] | undefined): void
  revealPlanReviewCardIfPending(): void
  observeFocusTimingAndClearPauseWindows(): void
  updateWorkflowDisclosure(messages: readonly TranscriptMessage[]): boolean
  applySearchPresentation(presentation: TranscriptSearchPresentation): boolean
  focusProjectionExpandedTurns(): ReadonlySet<number>
  pruneTranscriptContainerDisclosuresToWindow(): void
  reconcileVisualViewerFence(): void
  retireStaleTranscriptOverlays(): void
  bumpTranscriptPublicationEpoch(): void
  bumpSearchQualificationEpoch(): void
  clearSearchExactState(): void
  searchPresentationDiagnostics(): TranscriptSearchPresentationDiagnostics
  transcriptPresentationDiagnostics(): TranscriptPresentationDiagnostics
  renderedViewSearch(): RenderedViewSearchState | undefined
  searchTarget(): TranscriptSearchPresentationTarget | undefined
  messageRows(): ReadonlyArray<FullscreenRowEntry>
  setMessageRows(rows: ReadonlyArray<FullscreenRowEntry>): void
  markFullscreenRowsDirty(): void
  clearFocusLiveHeightState(): void
  resetFullscreenTextSelection(): void
  expandBoundary(): number
  userExpandBoundary(): number

  // ── Projection/render callbacks (owned by the TuiApp presentation seam) ─
  projectedBlocks(projectionExpanded: ReadonlySet<number>): TranscriptRenderBlock[]
  applyWorkPreparing(blocks: TranscriptRenderBlock[], focusExpandedTurns?: ReadonlySet<number>): void
  interleaveLocalShellCards(blocks: TranscriptRenderBlock[]): void
  shouldShowInheritedFoldBanner(): boolean
  renderTranscriptBlocks(
    projectionExpanded: ReadonlySet<number>,
    width: number,
    blocks: readonly TranscriptRenderBlock[],
  ): RenderedTranscriptBlock[]
  renderTranscriptBlock(
    block: TranscriptRenderBlock,
    projectionExpanded: ReadonlySet<number>,
    boundary: number,
    userBoundary: number,
    width: number,
    resolvedComponent?: Component,
  ): RenderedTranscriptBlock
  componentForTranscriptBlock(
    block: TranscriptRenderBlock,
    projectionExpanded: ReadonlySet<number>,
    boundary: number,
    userBoundary: number,
    width: number,
  ): Component
  decorateCurrentOwnerHeader(renderedBlocks: RenderedTranscriptBlock[], width: number): void
  remeasureTranscriptBlocks(blocks: readonly RenderedTranscriptBlock[], width: number): RenderedTranscriptBlock[]
  updateRenderedViewSearchGeometry(
    renderedBlocks: readonly RenderedTranscriptBlock[],
    width: number,
    paddingRows: ReadonlyMap<number, number>,
  ): void
  resolveCurrentSearchGeometry(
    selection: RenderedSearchSelection,
    blockContentRow: number,
  ): { range: RenderedSearchScrollRange; segments: readonly PaintedTargetSegment[] | undefined } | undefined
  setCurrentSearchGeometry(
    range: RenderedSearchScrollRange | undefined,
    segments: readonly PaintedTargetSegment[] | undefined,
  ): void
  renderTranscriptChrome(mount: boolean): number
  transcriptChromeHeight(): number
  setTranscriptContentHeight(height: number): void
  renderTodoPanel(): void
  requestRender(): void

  // ── Viewport / Focus live-height callbacks ─────────────────────────────
  focusLivePaddingFor(
    renderedBlocks: readonly RenderedTranscriptBlock[],
    projectionExpanded: ReadonlySet<number>,
    width: number,
  ): ReadonlyMap<number, number>
  focusLivePaddingEnabled(): boolean
  focusLivePaddingRows(): ReadonlyMap<number, number>

  // ── Disclosure/local-sharing callbacks ─────────────────────────────────
  mutateTranscriptDisclosure(mutate: () => void): void
  rekeyExpandedOverride(previous: TranscriptMessage, next: TranscriptMessage): void
  deleteExpandedOverride(message: TranscriptMessage): void
  occurrenceCollapsed(message: TranscriptMessage, imageIndex: number): boolean
  rekeyIdentityToken(previous: TranscriptMessage, next: TranscriptMessage): void
  forgetIdentityToken(message: TranscriptMessage): void

  // ── Component environment ──────────────────────────────────────────────
  present(): ToolPresenter | undefined
  workspaceRoot(): string | undefined
  timelineReceiptDecimals(): number
  activityPhase(): RunPhase
  focusTiming(): FocusTimingStore
  themeRevision(): number
  iconStyle(): IconStyle
  displaySubjectRunning(): boolean
  workSpanExpanded(span: TranscriptWorkSpan): boolean

  // ── Image/thumbnail environment ────────────────────────────────────────
  imageLoader(): ImageLoader | undefined
  imageTheme(): ImageThumbnailTheme | undefined
  imageScope(): (() => unknown) | undefined
  graphics(): ImageGraphics | undefined
  imageProtocolPreference(): ImageProtocolPreference
  settleThumbnailRender(): void

  // ── Scroll profiling ───────────────────────────────────────────────────
  scrollProfilerEnabled(): boolean
  addScrollFrameRemeasureMs(ms: number): void
}

/**
 * Owns the transcript projection state and the projection/render/update
 * mechanics migrated out of the TuiApp facade.
 */
export class TranscriptProjectionController {
  private readonly host: TranscriptProjectionHost
  private readonly imageScope: (() => unknown) | undefined

  private messagesValue: readonly TranscriptMessage[] = []
  private readonly localMessagesValue: LocalShellEntry[] = []
  private turnActivitiesValue: ReadonlyMap<number, TurnActivity> = new Map()
  private readonly messageComponentsMap = new Map<TranscriptMessage, MessageComponentEntry>()
  private mountedTranscriptBlocksValue: readonly RenderedTranscriptBlock[] = []
  private readonly visualFigureHandlesMap = new Map<TranscriptMessage, Map<string, TranscriptVisualHandle>>()
  private readonly visualAssistantBodiesMap = new Map<TranscriptMessage, TranscriptVisualBodyRecord>()
  private visualSelectionValue: { readonly message: TranscriptMessage; readonly ref: string } | undefined
  private visualEpochValue = 0
  private readonly subCallHitsByMessageMap = new Map<TranscriptMessage, TranscriptSubCallHits>()
  private readonly workflowHitsByMessageMap = new Map<TranscriptMessage, TranscriptWorkflowHits>()
  private readonly searchSourceRegionsByMessageMap = new Map<TranscriptMessage, readonly SearchSourceRegion[]>()
  private readonly messageImageOccurrencesMap = new Map<TranscriptMessage, TranscriptImageOccurrence[]>()
  private capturedImageOccurrencesValue: TranscriptImageOccurrence[] | undefined
  private transcriptWelcomeHeightValue = 0
  private readonly transcriptRenderProfiler = createTranscriptRenderProfiler()
  private readonly focusActivityComponentsMap = new Map<TranscriptMessage, {
    activity: TurnActivity
    component: FocusActivityComponent
    revision: number
    expanded: boolean
    themeRev: number
    iconStyle: IconStyle
    actionSignature: string
    statsSignature: string
    preparingSummary?: string
  }>()
  private readonly workComponentsMap = new Map<TranscriptMessage, {
    component: CompactWorkComponent
    span: TranscriptWorkSpan
    expanded: boolean
    themeRev: number
    iconStyle: IconStyle
    signature: string
  }>()
  private readonly contextClusterComponentsMap = new Map<TranscriptMessage, {
    component: ContextClusterComponent
    cluster: ContextCluster
    expanded: boolean
    themeRev: number
    iconStyle: IconStyle
    signature: string
  }>()
  private readonly thumbnailOccurrenceMap = new WeakMap<ImageThumbnail, TranscriptImageOccurrence>()
  private pendingTailRowsValue: readonly PendingTailRow[] = []
  private canonicalIndexMemo: CanonicalTranscriptIndex | undefined
  private transcriptPresentationCommitted = false

  constructor(host: TranscriptProjectionHost) {
    this.host = host
    // The immutable presentation-scope provider is sampled by the thumbnail
    // constructor (viewer-lifecycle source lock).
    this.imageScope = host.imageScope()
  }

  // ── Read-only state accessors ──────────────────────────────────────────

  get messages(): readonly TranscriptMessage[] {
    return this.messagesValue
  }

  /** Replace the displayed message projection (side-surface / inherited fold
   * subject switch). Storage stays owned here; no caller writes the field. */
  setMessages(messages: readonly TranscriptMessage[]): void {
    this.messagesValue = messages
  }

  get localMessages(): LocalShellEntry[] {
    return this.localMessagesValue
  }

  get turnActivities(): ReadonlyMap<number, TurnActivity> {
    return this.turnActivitiesValue
  }

  get messageComponents(): Map<TranscriptMessage, MessageComponentEntry> {
    return this.messageComponentsMap
  }

  get mountedTranscriptBlocks(): readonly RenderedTranscriptBlock[] {
    return this.mountedTranscriptBlocksValue
  }

  get visualFigureHandles(): Map<TranscriptMessage, Map<string, TranscriptVisualHandle>> {
    return this.visualFigureHandlesMap
  }

  get visualAssistantBodies(): Map<TranscriptMessage, TranscriptVisualBodyRecord> {
    return this.visualAssistantBodiesMap
  }

  get visualSelection(): { readonly message: TranscriptMessage; readonly ref: string } | undefined {
    return this.visualSelectionValue
  }

  get visualEpoch(): number {
    return this.visualEpochValue
  }

  get subCallHitsByMessage(): Map<TranscriptMessage, TranscriptSubCallHits> {
    return this.subCallHitsByMessageMap
  }

  get workflowHitsByMessage(): Map<TranscriptMessage, TranscriptWorkflowHits> {
    return this.workflowHitsByMessageMap
  }

  get searchSourceRegionsByMessage(): Map<TranscriptMessage, readonly SearchSourceRegion[]> {
    return this.searchSourceRegionsByMessageMap
  }

  get messageImageOccurrences(): Map<TranscriptMessage, TranscriptImageOccurrence[]> {
    return this.messageImageOccurrencesMap
  }

  get transcriptWelcomeHeight(): number {
    return this.transcriptWelcomeHeightValue
  }

  capturedImageOccurrences(): TranscriptImageOccurrence[] | undefined {
    return this.capturedImageOccurrencesValue
  }

  setCapturedImageOccurrences(value: TranscriptImageOccurrence[] | undefined): void {
    this.capturedImageOccurrencesValue = value
  }

  thumbnailOccurrenceOf(component: ImageThumbnail): TranscriptImageOccurrence | undefined {
    return this.thumbnailOccurrenceMap.get(component)
  }

  // ── Visual selection mutators ──────────────────────────────────────────

  clearVisualSelection(): void {
    this.visualSelectionValue = undefined
  }

  clearVisualSelectionFor(message: TranscriptMessage): void {
    if (this.visualSelectionValue?.message === message) this.visualSelectionValue = undefined
  }

  selectVisual(message: TranscriptMessage, ref: string): void {
    this.visualSelectionValue = { message, ref }
  }

  isVisualSelected(message: TranscriptMessage, ref: string): boolean {
    const selection = this.visualSelectionValue
    return selection !== undefined && selection.message === message && selection.ref === ref
  }

  // ── #8 pendingTailRows: single writer ──────────────────────────────────

  pendingTailRows(): readonly PendingTailRow[] {
    return this.pendingTailRowsValue
  }

  /** The single write path for the pending tail. Returns whether the rows
   * actually changed (semantic comparison, matching the presentation guard). */
  setPendingTailRows(rows: readonly PendingTailRow[]): boolean {
    const changed = this.pendingTailRowsValue.length !== rows.length
      || this.pendingTailRowsValue.some((row, index) => !samePendingTailRow(row, rows[index]!))
    // The controller owns the backing reference; callers see the read-only
    // getter and receive the change verdict from this single writer.
    this.pendingTailRowsValue = rows
    return changed
  }

  clearPendingTailRows(): void {
    this.pendingTailRowsValue = []
  }

  // ── Local message (Client-local shell card) mutations ────────────────────

  pushLocalMessage(message: TranscriptMessage, placement: UserShellPresentationPlacement): TranscriptMessage {
    const { acceptedOrder, ...snapshot } = placement
    this.host.mutateTranscriptDisclosure(() => {
      this.localMessagesValue.push({ message, placement: snapshot, acceptedOrder })
      this.pruneLocalShellRetention()
    })
    return message
  }

  updateLocalMessage(message: TranscriptMessage, next: TranscriptMessage): TranscriptMessage {
    const index = this.localMessagesValue.findIndex(entry => entry.message === message)
    if (index === -1) return next
    this.host.mutateTranscriptDisclosure(() => {
      const entry = this.localMessagesValue[index]!
      this.host.rekeyExpandedOverride(message, next)
      this.host.rekeyIdentityToken(message, next)
      this.localMessagesValue[index] = { ...entry, message: next }
      this.pruneLocalShellRetention()
    })
    return next
  }

  updateLastLocalMessage(message: TranscriptMessage): void {
    if (this.localMessagesValue.length === 0) return
    this.host.mutateTranscriptDisclosure(() => {
      const index = this.localMessagesValue.length - 1
      const entry = this.localMessagesValue[index]!
      this.host.rekeyIdentityToken(entry.message, message)
      this.host.rekeyExpandedOverride(entry.message, message)
      this.localMessagesValue[index] = { ...entry, message }
      this.pruneLocalShellRetention()
    })
  }

  setLocalShellSubmissionState(message: TranscriptMessage, state: UserShellSubmissionState | undefined): boolean {
    const index = this.localMessagesValue.findIndex(entry => entry.message === message)
    if (index === -1) return false
    this.host.mutateTranscriptDisclosure(() => {
      const entry = this.localMessagesValue[index]!
      this.localMessagesValue[index] = state === undefined
        ? { message: entry.message, placement: entry.placement, acceptedOrder: entry.acceptedOrder }
        : { ...entry, submission: state }
      // The submission sidecar is entry state, not part of the message's
      // semantic snapshot: the width/bake cache cannot see it, so drop THIS
      // card's cached component explicitly.
      const cached = this.messageComponentsMap.get(message)
      if (cached !== undefined) {
        this.messageComponentsMap.delete(message)
        try {
          cached.component.dispose?.()
        } catch {
          // Best effort: a cached component's dispose must not break a paint.
        }
      }
    })
    return true
  }

  removeLocalMessage(message: TranscriptMessage): boolean {
    const index = this.localMessagesValue.findIndex(entry => entry.message === message)
    if (index === -1) return false
    this.host.mutateTranscriptDisclosure(() => {
      this.localMessagesValue.splice(index, 1)
      this.forgetLocalShellPresentation(message)
    })
    return true
  }

  clearLocalMessages(): void {
    if (this.localMessagesValue.length === 0) return
    this.host.mutateTranscriptDisclosure(() => {
      for (const entry of this.localMessagesValue) this.forgetLocalShellPresentation(entry.message)
      this.localMessagesValue.length = 0
    })
  }

  clearSettledLocalMessages(): void {
    const running = this.localMessagesValue.filter(entry => entry.message.kind === 'tool' && entry.message.status === 'running')
    if (running.length === this.localMessagesValue.length) return
    this.host.mutateTranscriptDisclosure(() => {
      for (const entry of this.localMessagesValue) {
        if (!(entry.message.kind === 'tool' && entry.message.status === 'running')) {
          this.forgetLocalShellPresentation(entry.message)
        }
      }
      this.localMessagesValue.splice(0, this.localMessagesValue.length, ...running)
    })
  }

  /** D5 dispose step: drop local cards without rebuilding or forgetting. */
  clearLocalMessagesForDispose(): void {
    this.localMessagesValue.length = 0
  }

  private forgetLocalShellPresentation(message: TranscriptMessage): void {
    this.host.deleteExpandedOverride(message)
    this.host.forgetIdentityToken(message)
    this.subCallHitsByMessageMap.delete(message)
    this.workflowHitsByMessageMap.delete(message)
    this.searchSourceRegionsByMessageMap.delete(message)
  }

  private pruneLocalShellRetention(): void {
    const settled = this.localMessagesValue
      .filter(entry => entry.message.kind === 'tool' && isLocalShellCard(entry.message) && entry.message.status !== 'running')
      .sort((left, right) => left.acceptedOrder - right.acceptedOrder)
    for (const entry of settled.slice(0, Math.max(0, settled.length - MAX_SETTLED_LOCAL_SHELL_CARDS))) {
      const index = this.localMessagesValue.indexOf(entry)
      if (index === -1) continue
      this.localMessagesValue.splice(index, 1)
      this.forgetLocalShellPresentation(entry.message)
    }
  }

  // ── Canonical structure index / projection core ────────────────────────

  canonicalStructureIndex(): CanonicalTranscriptIndex {
    const memo = this.canonicalIndexMemo
    if (memo !== undefined && memo.messages === this.messagesValue && memo.turnActivities === this.turnActivitiesValue) return memo
    const structure = projectTranscriptStructure(this.messagesValue)
    const workSpans: TranscriptWorkSpan[] = []
    for (const block of structure) {
      if (block.kind === 'work') workSpans.push(block.span)
    }
    const next: CanonicalTranscriptIndex = {
      messages: this.messagesValue,
      turnActivities: this.turnActivitiesValue,
      structure,
      workSpans,
      workByMember: workByMemberOf(structure),
      clusterByMember: clusterByMemberOf(structure),
      // The Activity LIFETIME scan rides the SAME memoized projection.
      workLifetimes: resolveWorkLifetimes(structure, this.turnActivitiesValue),
    }
    this.canonicalIndexMemo = next
    return next
  }

  setTurnActivities(activities: ReadonlyMap<number, TurnActivity>): void {
    this.host.clearFocusLiveHeightState()
    this.turnActivitiesValue = activities
    // See setTranscript: a newly published activity must be observed at the
    // current phase so the Focus timer keeps its pre-wait active span.
    this.host.observeFocusTimingAndClearPauseWindows()
    this.rebuildMessages('focus-disclosure')
  }

  /**
   * Replace the transcript and commit its structural/content/no-op presentation.
   */
  setTranscript(
    messages: readonly TranscriptMessage[],
    activities?: ReadonlyMap<number, TurnActivity>,
    window?: TranscriptWindowSnapshot,
    streamingToolPreviews?: readonly StreamingToolPreview[],
    searchPresentation?: TranscriptSearchPresentation,
    inheritedHistory?: TranscriptInheritedHistoryFacts,
  ): void {
    this.host.searchPresentationDiagnostics().transcriptSets += 1
    this.host.transcriptPresentationDiagnostics().setCalls += 1
    this.host.bumpTranscriptPublicationEpoch()
    // Delivered files (PR1) / Queue / Worktree controllers: a projection commit
    // follows every display-subject selection; stale browsers retire BEFORE
    // this frame can paint beside the new subject.
    this.host.retireStaleTranscriptOverlays()
    const profileStart = this.transcriptRenderProfiler.begin()
    const previousWindow = this.host.transcriptWindow()
    const previousWindowHint = this.host.transcriptWindowHint()
    const activitiesChanged = activities !== undefined && activities !== this.turnActivitiesValue
    const windowChanged = previousWindow?.mode !== window?.mode
      || previousWindow?.endTurn !== window?.endTurn
      || previousWindow?.firstTurn !== window?.firstTurn
      || previousWindow?.lastTurn !== window?.lastTurn
      || previousWindow?.hasNewer !== window?.hasNewer
    if (activitiesChanged || windowChanged) this.host.clearFocusLiveHeightState()
    // Upstream #9311: a window/corpus replacement must drop the fullscreen
    // selection and its multi-click history.
    if (windowChanged) this.host.resetFullscreenTextSelection()
    const previousInherited = this.host.inheritedHistoryFacts()
    const inheritedChanged = previousInherited === undefined
      ? inheritedHistory !== undefined
      : inheritedHistory === undefined
        || previousInherited.inheritedMessages !== inheritedHistory.inheritedMessages
        || previousInherited.inheritedCount !== inheritedHistory.inheritedCount
        || previousInherited.hasUnloadedOlder !== inheritedHistory.hasUnloadedOlder
        || previousInherited.firstOwnTurn !== inheritedHistory.firstOwnTurn
        || previousInherited.parentTitle !== inheritedHistory.parentTitle
    this.host.setRawTranscriptMessages(messages)
    this.host.setInheritedHistoryFacts(inheritedHistory)
    const nextFoldedActive = this.host.isInheritedHistoryFoldedActive()
    const inheritedFoldedChanged = this.host.lastCommittedInheritedFolded() !== nextFoldedActive
    this.host.setLastCommittedInheritedFolded(nextFoldedActive)
    if (inheritedFoldedChanged) {
      this.host.resetFullscreenTextSelection()
      this.host.clearFocusLiveHeightState()
    }
    this.messagesValue = this.host.computeDisplayedMessages()
    this.host.revealPlanReviewCardIfPending()
    if (activities !== undefined) this.turnActivitiesValue = activities
    this.host.setStreamingToolPreviews(streamingToolPreviews)
    this.host.setTranscriptWindow(window)
    // Observe newly published activity objects at the phase they actually
    // entered; this preserves the pre-wait active span.
    this.host.observeFocusTimingAndClearPauseWindows()
    this.host.refreshTranscriptWindowHint()
    const windowHintChanged = previousWindowHint !== this.host.transcriptWindowHint()
    // Workflow disclosure transitions fold BEFORE the presentation commit.
    const workflowChanged = this.host.updateWorkflowDisclosure(this.messagesValue)
    if (workflowChanged) this.host.clearFocusLiveHeightState()
    // Search presentation is applied before deriving the visible blocks so the
    // commit remains one semantic presentation epoch.
    const searchChanged = searchPresentation !== undefined
      ? this.host.applySearchPresentation(searchPresentation)
      : false
    const projectionExpanded = this.host.focusProjectionExpandedTurns()
    const blocks = this.transcriptBlocks(projectionExpanded)
    // A page/window change is a new disclosure epoch.
    if (windowChanged) this.host.pruneTranscriptContainerDisclosuresToWindow()
    const classifiedAt = this.transcriptRenderProfiler.mark(profileStart)
    const structural = !this.transcriptPresentationCommitted
      || activitiesChanged
      || windowChanged
      || windowHintChanged
      || workflowChanged
      || searchChanged
      || inheritedChanged
      || inheritedFoldedChanged
    if (structural) {
      this.host.transcriptPresentationDiagnostics().structuralCommits += 1
      const reason: TranscriptRebuildReason = searchChanged
        ? 'search-presentation'
        : windowChanged || windowHintChanged
          ? 'window'
          : workflowChanged
            ? 'focus-disclosure'
            : 'transcript-structure'
      this.rebuildMessages(reason, projectionExpanded, blocks)
      this.transcriptRenderProfiler.finish(profileStart, classifiedAt, 'structural', {
        reason,
        visible: blocks.length,
        rows: this.host.messageRows().length,
      })
      this.host.reconcileVisualViewerFence()
      return
    }

    const result = this.refreshTranscriptContent(blocks, projectionExpanded, this.transcriptRenderWidth())
    if (result.kind === 'structural') {
      this.host.transcriptPresentationDiagnostics().structuralFallbacks += 1
      this.host.transcriptPresentationDiagnostics().structuralCommits += 1
      this.host.transcriptPresentationDiagnostics().dirtyBlocks += result.dirtyBlocks
      this.host.transcriptPresentationDiagnostics().mountReplacements += result.mountReplacements
      this.rebuildMessages('transcript-structure', projectionExpanded, blocks)
      this.transcriptRenderProfiler.finish(profileStart, classifiedAt, 'structural', {
        reason: 'transcript-structure',
        dirty: result.dirtyBlocks,
        visible: blocks.length,
        rows: this.host.messageRows().length,
      })
      this.host.reconcileVisualViewerFence()
      return
    }
    if (result.kind === 'content') {
      this.host.transcriptPresentationDiagnostics().contentCommits += 1
      this.host.transcriptPresentationDiagnostics().dirtyBlocks += result.dirtyBlocks
      this.host.transcriptPresentationDiagnostics().mountReplacements += result.mountReplacements
      this.host.transcriptPresentationDiagnostics().rowMapRefreshes += 1
      this.host.requestRender()
      this.transcriptRenderProfiler.finish(profileStart, classifiedAt, 'content', {
        dirty: result.dirtyBlocks,
        visible: blocks.length,
        rows: this.host.messageRows().length,
      })
      this.host.reconcileVisualViewerFence()
      return
    }
    this.host.transcriptPresentationDiagnostics().noopCommits += 1
    this.transcriptRenderProfiler.finish(profileStart, classifiedAt, 'noop', {
      visible: blocks.length,
      rows: this.host.messageRows().length,
    })
    this.host.reconcileVisualViewerFence()
  }

  /** Build the rendered transcript blocks in visual order. */
  transcriptBlocks(projectionExpanded: ReadonlySet<number>): TranscriptRenderBlock[] {
    const blocks: TranscriptRenderBlock[] = [...this.host.projectedBlocks(projectionExpanded)]
    const preset = this.host.displayPreset()
    if (preset === 'compact') {
      this.host.applyWorkPreparing(blocks)
    } else if (!isFocusDisplayPreset(preset)) {
      if (this.host.streamingToolPreviews().length > 0) {
        blocks.push({ kind: 'streaming-tool-previews', previews: this.host.streamingToolPreviews() })
      }
    } else {
      // Expanded Focus materializes canonical Work containers, so its live call
      // uses the SAME Work-aware ownership as Compact (plan §23).
      this.host.applyWorkPreparing(blocks, projectionExpanded)
    }
    this.host.interleaveLocalShellCards(blocks)
    if (this.host.shouldShowInheritedFoldBanner()) {
      const facts = this.host.inheritedHistoryFacts()!
      blocks.unshift({
        kind: 'inherited-history-fold',
        sideSessionId: this.host.sideSessionId()!,
        folded: this.host.inheritedHistoryFolded(),
        inheritedCount: facts.inheritedCount,
        hasUnloadedOlder: facts.hasUnloadedOlder,
        ...(facts.parentTitle === undefined ? {} : { parentTitle: facts.parentTitle }),
      })
    }
    // The ONE ordered ephemeral pending tail sits at the LIVE conversation
    // tail, after durable content and local cards.
    for (const item of this.pendingTailRowsValue) {
      blocks.push({ kind: 'pending-tail', item })
    }
    return blocks
  }

  /** The transcript content width for the CURRENT terminal. */
  transcriptRenderWidth(): number {
    return transcriptContentWidth(this.host.terminalColumns())
  }

  /** The presenter bridge for one collapsed Action source. */
  compactActionPresentationFor(action: CompactActionSource | undefined): CompactActionPresentation | undefined {
    if (action === undefined) return undefined
    const presentation = compactActionPresentation(action, {
      presenter: this.host.present(),
      cwd: this.host.workspaceRoot(),
    })
    if (action.kind !== 'tool' || action.message.status !== 'ok') return presentation
    const receipt = parseTimelineReceipt(action.message.meta)
    return receipt === undefined
      ? presentation
      : { ...presentation, display: timelineActionDisplay(receipt, this.host.timelineReceiptDecimals()) }
  }

  /** Get (or rebuild) the FocusActivityComponent for one turn. */
  focusActivityComponentFor(
    owner: TranscriptMessage,
    activity: TurnActivity,
    expanded: boolean,
    action: CompactActionPresentation | undefined,
    actionStats: CompactActionStats,
    preparingSummary: string | undefined,
  ): FocusActivityComponent {
    const actionSignature = compactActionSignature(action)
    const statsSignature = compactActionStatsSignature(actionStats)
    const entry = this.focusActivityComponentsMap.get(owner)
    if (entry !== undefined && entry.activity === activity
      && entry.revision === activity.revision
      && entry.expanded === expanded && entry.themeRev === this.host.themeRevision()
      && entry.iconStyle === this.host.iconStyle()
      && entry.actionSignature === actionSignature
      && entry.statsSignature === statsSignature
      && entry.preparingSummary === preparingSummary) {
      return entry.component
    }
    const component = new FocusActivityComponent({
      activity,
      expanded,
      // The phase is a LIVE provider over the authoritative unified status.
      phase: () => this.host.activityPhase(),
      ...(action === undefined ? {} : { action }),
      actionStats,
      iconStyle: this.host.iconStyle(),
      preparingSummary,
      timing: this.host.focusTiming(),
    })
    this.focusActivityComponentsMap.set(owner, {
      activity,
      component,
      revision: activity.revision,
      expanded,
      themeRev: this.host.themeRevision(),
      iconStyle: this.host.iconStyle(),
      actionSignature,
      statsSignature,
      preparingSummary,
    })
    return component
  }

  /** The owning turn's boundary epoch for the Work cache signature. */
  private workTurnEpoch(turn: number): string {
    const activity = this.turnActivitiesValue.get(turn)
    if (activity === undefined) return ''
    return `${activity.completed ? '1' : '0'}\u0000${activity.endedAt ?? ''}`
  }

  /** Get (or rebuild) the CompactWorkComponent for one span. */
  compactWorkComponentFor(span: TranscriptWorkSpan, blockPreparingSummary: string | undefined): CompactWorkComponent {
    const expanded = this.host.workSpanExpanded(span)
    const summary = summarizeWorkSpan(span)
    const action = this.compactActionPresentationFor(summary.action)
    // An EXPANDED span renders the standalone Preparing preview block instead
    // of the Action slot, so the block's summary never reaches its card.
    const preparingSummary = expanded ? undefined : blockPreparingSummary
    const latestWorkSpan = this.canonicalStructureIndex().workSpans.at(-1)
    const windowHasNewer = this.host.transcriptWindow()?.hasNewer === true
    const isTrueLatestWork = !windowHasNewer && latestWorkSpan?.owner === span.owner
    // The Activity's LIFETIME (structure + the owning turn's boundary facts)
    // finalized with the CURRENT display subject.
    const lifetime = this.canonicalStructureIndex().workLifetimes.get(span.owner)
    const clock = lifetime === undefined
      ? undefined
      : activityClockOf(lifetime, () => this.host.transcriptWindow()?.hasNewer !== true, () => this.host.displaySubjectRunning())
    const showPreview =
      this.host.displayPreset() !== 'compact'
      || blockPreparingSummary !== undefined
      || clock?.isLive() === true
      || isTrueLatestWork
    const signature = compactWorkSignature(
      summary,
      action,
      preparingSummary,
      showPreview,
      clock,
      this.workTurnEpoch(span.turn),
    )
    const entry = this.workComponentsMap.get(span.owner)
    if (entry !== undefined && sameWorkSpanShape(entry.span, span)
      && entry.expanded === expanded && entry.themeRev === this.host.themeRevision()
      && entry.iconStyle === this.host.iconStyle() && entry.signature === signature) {
      return entry.component
    }
    const component = new CompactWorkComponent({
      span,
      expanded,
      summary,
      ...(action === undefined ? {} : { action }),
      ...(preparingSummary === undefined ? {} : { preparingSummary }),
      showPreview,
      iconStyle: this.host.iconStyle(),
      ...(clock === undefined ? {} : { clock }),
    })
    this.workComponentsMap.set(span.owner, {
      component,
      span,
      expanded,
      themeRev: this.host.themeRevision(),
      iconStyle: this.host.iconStyle(),
      signature,
    })
    return component
  }

  /** Get (or rebuild) the ContextClusterComponent for one cluster. */
  contextClusterComponentFor(cluster: ContextCluster, expanded: boolean): ContextClusterComponent {
    const signature = compactClusterSignature(cluster)
    const entry = this.contextClusterComponentsMap.get(cluster.owner)
    if (entry !== undefined && sameContextClusterShape(entry.cluster, cluster)
      && entry.expanded === expanded && entry.themeRev === this.host.themeRevision()
      && entry.iconStyle === this.host.iconStyle() && entry.signature === signature) {
      return entry.component
    }
    const component = new ContextClusterComponent({ cluster, expanded, iconStyle: this.host.iconStyle() })
    this.contextClusterComponentsMap.set(cluster.owner, {
      component,
      cluster,
      expanded,
      themeRev: this.host.themeRevision(),
      iconStyle: this.host.iconStyle(),
      signature,
    })
    return component
  }

  /** Refresh aligned transcript blocks without clearing the mounted tree. */
  private refreshTranscriptContent(
    blocks: readonly TranscriptRenderBlock[],
    projectionExpanded: ReadonlySet<number>,
    width: number,
  ): { kind: 'content' | 'noop' | 'structural'; dirtyBlocks: number; mountReplacements: number } {
    const mounted = this.mountedTranscriptBlocksValue
    if (mounted.length !== blocks.length) return { kind: 'structural', dirtyBlocks: 0, mountReplacements: 0 }
    for (let index = 0; index < blocks.length; index += 1) {
      if (!sameTranscriptBlockShape(mounted[index]!.block, blocks[index]!)) {
        return { kind: 'structural', dirtyBlocks: 0, mountReplacements: 0 }
      }
    }

    const boundary = this.host.expandBoundary()
    const userBoundary = this.host.userExpandBoundary()
    const previousPadding = new Map(this.host.focusLivePaddingRows())
    const refreshed: RenderedTranscriptBlock[] = []
    let dirtyBlocks = 0
    let mountReplacements = 0
    for (let index = 0; index < blocks.length; index += 1) {
      const previous = mounted[index]!
      const block = blocks[index]!
      let component: Component
      if (block.kind === 'message' && previous.block.kind === 'message'
        && block.message.kind === 'summary' && previous.block.message.kind === 'summary'
        && block.message.text === previous.block.message.text) {
        // `window()` creates a fresh summary object for equivalent projections;
        // keep the already-mounted summary component instead of growing a
        // cache entry for an object whose semantic presentation is unchanged.
        component = previous.component
      } else if (block.kind === 'streaming-tool-previews' && previous.block.kind === 'streaming-tool-previews'
        && sameStreamingToolPreviews(block.previews, previous.block.previews)) {
        component = previous.component
      } else if (block.kind === 'pending-tail' && previous.block.kind === 'pending-tail'
        && samePendingTailRow(block.item, previous.block.item)) {
        component = previous.component
      } else if (block.kind === 'inherited-history-fold' && previous.block.kind === 'inherited-history-fold') {
        component = previous.component
      } else {
        component = this.host.componentForTranscriptBlock(block, projectionExpanded, boundary, userBoundary, width)
      }

      const componentVersion = block.kind === 'message'
        ? this.messageComponentsMap.get(block.message)?.contentVersion
        : undefined
      if (component === previous.component && componentVersion === previous.componentVersion) {
        refreshed.push({ ...previous, block })
        continue
      }
      // Search highlight wrappers carry geometry tied to the old rendered
      // text. Until an in-place wrapper update is proven safe, one structural
      // rebuild is the correctness-preserving fallback.
      if (this.host.searchTarget() !== undefined || this.host.renderedViewSearch() !== undefined) {
        return { kind: 'structural', dirtyBlocks, mountReplacements }
      }
      const next = this.host.renderTranscriptBlock(block, projectionExpanded, boundary, userBoundary, width, component)
      const oldZero = previous.rendered.length === 0 && !previous.truncatedMarker
      const nextZero = next.rendered.length === 0 && !next.truncatedMarker
      if (oldZero !== nextZero
        || previous.truncatedMarker !== next.truncatedMarker
        || userDisclosureMountAction(previous.userDisclosureHits) !== userDisclosureMountAction(next.userDisclosureHits)) {
        return { kind: 'structural', dirtyBlocks, mountReplacements }
      }
      if (nextZero) {
        refreshed.push({ ...next, mount: undefined })
      } else {
        const mount = previous.mount
        if (mount === undefined) return { kind: 'structural', dirtyBlocks, mountReplacements }
        const nextMounted = next.mountedComponent ?? next.component
        const previousMounted = previous.mountedComponent ?? previous.component
        if (nextMounted !== previousMounted) {
          mount.replace(nextMounted)
          mountReplacements += 1
        }
        refreshed.push({ ...next, mount })
      }
      dirtyBlocks += 1
    }

    if (dirtyBlocks === 0) {
      // Equivalent fresh projections still advance the published block batch.
      this.mountedTranscriptBlocksValue = refreshed
      return { kind: 'noop', dirtyBlocks: 0, mountReplacements: 0 }
    }
    this.mountedTranscriptBlocksValue = refreshed
    this.updateTranscriptGeometry(refreshed, projectionExpanded, width, false)
    const focusPadding = this.host.focusLivePaddingRows()
    for (const [index, rows] of focusPadding) {
      if ((previousPadding.has(index)) !== (rows > 0)) {
        return { kind: 'structural', dirtyBlocks, mountReplacements }
      }
    }
    for (const index of previousPadding.keys()) {
      if (!focusPadding.has(index)) {
        return { kind: 'structural', dirtyBlocks, mountReplacements }
      }
    }
    return { kind: 'content', dirtyBlocks, mountReplacements }
  }

  /** Rebuild the message component tree from the current transcript state. */
  rebuildMessages(
    reason: TranscriptRebuildReason = 'other',
    projectionExpanded = this.host.focusProjectionExpandedTurns(),
    blocks: readonly TranscriptRenderBlock[] = this.transcriptBlocks(projectionExpanded),
  ): void {
    if (reason !== 'search-presentation') this.host.bumpSearchQualificationEpoch()
    this.host.searchPresentationDiagnostics().rebuilds += 1
    // The rebuild re-derives the current target's cells and Source-only state
    // below; an older epoch's notice must not survive a pass that finds no
    // current block.
    this.host.clearSearchExactState()
    // Every rebuild path prunes the cache to the live set first.
    this.pruneMessageComponents(projectionExpanded, blocks)
    const messagesView = this.host.messagesView()
    messagesView.clear()
    messagesView.addChild(this.host.welcomeCard())
    const width = this.transcriptRenderWidth()
    const renderedBlocks = this.host.renderTranscriptBlocks(projectionExpanded, width, blocks)
    // Publish the batch that this rebuild is about to mount.
    this.mountedTranscriptBlocksValue = renderedBlocks
    this.updateTranscriptGeometry(renderedBlocks, projectionExpanded, width, true)
    this.transcriptPresentationCommitted = true
    this.host.renderTodoPanel()
    this.host.requestRender()
  }

  /** Re-measure the message row map from the cached components. */
  refreshMessageRows(): void {
    this.host.searchPresentationDiagnostics().remeasures += 1
    const width = this.transcriptRenderWidth()
    // Measurement-only: the derived projection set is read once, and the
    // MOUNTED batch is remeasured in place.
    const projectionExpanded = this.host.focusProjectionExpandedTurns()
    // This pass re-derives the current target's cells and Source-only state.
    this.host.clearSearchExactState()
    const remeasureStart = this.host.scrollProfilerEnabled() ? performance.now() : 0
    const renderedBlocks = this.host.remeasureTranscriptBlocks(this.mountedTranscriptBlocksValue, width)
    this.host.decorateCurrentOwnerHeader(renderedBlocks, width)
    if (this.host.scrollProfilerEnabled()) this.host.addScrollFrameRemeasureMs(performance.now() - remeasureStart)
    // Keep the MOUNTED highlight wrapper on the SAME geometry epoch as this
    // row map / scroll anchor.
    if (this.host.renderedViewSearch() === undefined) {
      for (const entry of renderedBlocks) {
        const mounted = entry.mountedComponent
        if (!(mounted instanceof SearchHighlightComponent)) continue
        if (entry.searchSelector !== undefined && entry.searchSelection !== undefined) {
          mounted.updateSelector(entry.searchSelector, entry.searchSelection, width, entry.rendered)
        } else {
          // The block is no longer part of the presentation: a measurement-only
          // remeasure keeps the mounted wrapper, so explicitly stop decorating.
          mounted.clear()
        }
      }
    }
    // Publish the remeasured metadata too.
    this.mountedTranscriptBlocksValue = renderedBlocks
    const paddingRows = this.host.focusLivePaddingFor(renderedBlocks, projectionExpanded, width)
    this.host.setCurrentSearchGeometry(undefined, undefined)
    this.host.updateRenderedViewSearchGeometry(renderedBlocks, width, paddingRows)
    const rows: FullscreenRowEntry[] = []
    let transcriptRow = 0
    let pendingSelection: { selection: RenderedSearchSelection; blockContentRow: number } | undefined
    for (let index = 0; index < renderedBlocks.length; index += 1) {
      const entry = renderedBlocks[index]!
      const height = normalTranscriptBlockHeight(entry, index, renderedBlocks.length)
      if (entry.searchSelection?.scrollRange !== undefined) {
        pendingSelection = { selection: entry.searchSelection, blockContentRow: transcriptRow }
      }
      rows.push(fullscreenRowEntry(entry, height, height > 0 && index < renderedBlocks.length - 1))
      const padding = paddingRows.get(index) ?? 0
      if (padding > 0) rows.push({ height: padding, attachments: [], visuals: [], deliverables: [], actionCards: [], hasTrailingSpacer: false })
      transcriptRow += height + padding
    }
    this.transcriptWelcomeHeightValue = this.host.welcomeCard().render(this.host.terminalColumns()).length
    const searchGeometry = pendingSelection === undefined
      ? undefined
      : this.host.resolveCurrentSearchGeometry(pendingSelection.selection, pendingSelection.blockContentRow)
    this.host.setCurrentSearchGeometry(
      searchGeometry?.range,
      searchGeometry?.segments?.map(segment => ({
        ...segment,
        documentRow: this.transcriptWelcomeHeightValue + segment.documentRow,
      })),
    )
    this.host.setTranscriptContentHeight(
      this.transcriptWelcomeHeightValue + transcriptRow + this.host.transcriptChromeHeight(),
    )
    this.host.setMessageRows(rows)
    this.host.markFullscreenRowsDirty()
  }

  /** Publish row geometry from one already-rendered block batch. */
  private updateTranscriptGeometry(
    renderedBlocks: readonly RenderedTranscriptBlock[],
    projectionExpanded: ReadonlySet<number>,
    width: number,
    mount: boolean,
  ): void {
    const paddingRows = this.host.focusLivePaddingFor(renderedBlocks, projectionExpanded, width)
    this.host.setCurrentSearchGeometry(undefined, undefined)
    this.host.updateRenderedViewSearchGeometry(renderedBlocks, width, paddingRows)
    const rows: FullscreenRowEntry[] = []
    let transcriptRow = 0
    let pendingSelection: { selection: RenderedSearchSelection; blockContentRow: number } | undefined
    renderedBlocks.forEach((entry, index) => {
      const height = normalTranscriptBlockHeight(entry, index, renderedBlocks.length)
      if (entry.searchSelection?.scrollRange !== undefined) {
        pendingSelection = { selection: entry.searchSelection, blockContentRow: transcriptRow }
      }
      if (height === 0) {
        rows.push(fullscreenRowEntry(entry, 0, false))
      } else {
        if (mount) {
          const gutter = new TranscriptGutterComponent(entry.mountedComponent ?? entry.component)
          entry.mount = gutter
          this.host.messagesView().addChild(gutter)
          if (entry.truncatedMarker) {
            const marker = truncateToWidth(color.textMuted('  (output may be truncated)'), width, '…')
            this.host.messagesView().addChild(new TranscriptGutterComponent(
              new Text(marker, 0, 0, undefined, prefixedSelectionRows([marker], [2])),
            ))
          }
          if (index < renderedBlocks.length - 1) {
            this.host.messagesView().addChild(new Spacer())
          }
        }
        rows.push(fullscreenRowEntry(entry, height, index < renderedBlocks.length - 1))
      }
      const padding = paddingRows.get(index) ?? 0
      if (padding > 0) {
        if (mount) {
          this.host.messagesView().addChild(new FocusLivePaddingComponent(
            () => this.host.focusLivePaddingRows().get(index) ?? 0,
            () => this.host.focusLivePaddingEnabled(),
          ))
        }
        rows.push({ height: padding, attachments: [], visuals: [], deliverables: [], actionCards: [], hasTrailingSpacer: false })
      }
      transcriptRow += height + padding
    })
    const chromeHeight = this.host.renderTranscriptChrome(mount)
    this.transcriptWelcomeHeightValue = this.host.welcomeCard().render(this.host.terminalColumns()).length
    const searchGeometry = pendingSelection === undefined
      ? undefined
      : this.host.resolveCurrentSearchGeometry(pendingSelection.selection, pendingSelection.blockContentRow)
    this.host.setCurrentSearchGeometry(
      searchGeometry?.range,
      searchGeometry?.segments?.map(segment => ({
        ...segment,
        documentRow: this.transcriptWelcomeHeightValue + segment.documentRow,
      })),
    )
    this.host.setTranscriptContentHeight(this.transcriptWelcomeHeightValue + transcriptRow + chromeHeight)
    this.host.setMessageRows(rows)
    this.host.markFullscreenRowsDirty()
    // The image candidate map describes the CURRENT window only.
    this.pruneImageOccurrencesToBatch(renderedBlocks)
  }

  /** Bound the per-message image candidate map to the mounted batch. */
  private pruneImageOccurrencesToBatch(batch: readonly RenderedTranscriptBlock[]): void {
    const live = new Set<TranscriptMessage>()
    for (const entry of batch) {
      if (entry.block.kind === 'message') live.add(entry.block.message)
    }
    for (const message of this.messageImageOccurrencesMap.keys()) {
      if (!live.has(message)) this.messageImageOccurrencesMap.delete(message)
    }
    for (const message of this.visualFigureHandlesMap.keys()) {
      if (!live.has(message)) this.visualFigureHandlesMap.delete(message)
    }
    for (const message of this.visualAssistantBodiesMap.keys()) {
      if (!live.has(message)) this.visualAssistantBodiesMap.delete(message)
    }
    if (this.visualSelectionValue !== undefined && !live.has(this.visualSelectionValue.message)) {
      this.visualSelectionValue = undefined
    }
  }

  /** Drop cached message components that left the live transcript and prune
   * the per-message hit maps with them. */
  private pruneMessageComponents(
    projectionExpanded: ReadonlySet<number>,
    blocks: readonly TranscriptRenderBlock[] = this.host.projectedBlocks(projectionExpanded),
  ): void {
    // The FocusActivityComponent cache is pruned to the LIVE projected blocks
    // INDEPENDENTLY of the message cache.
    if (this.focusActivityComponentsMap.size > 0) {
      const liveActivityOwners = new Set<TranscriptMessage>()
      for (const block of blocks) {
        if (block.kind === 'activity') liveActivityOwners.add(block.owner)
      }
      for (const owner of this.focusActivityComponentsMap.keys()) {
        if (!liveActivityOwners.has(owner)) this.focusActivityComponentsMap.delete(owner)
      }
    }
    // The Compact Work / Context-cluster component caches follow the same
    // live-projection contract as the Focus activity cache.
    if (this.workComponentsMap.size > 0 || this.contextClusterComponentsMap.size > 0) {
      const liveWork = new Set<TranscriptMessage>()
      const liveClusters = new Set<TranscriptMessage>()
      for (const block of blocks) {
        if (block.kind === 'work') liveWork.add(block.span.owner)
        if (block.kind === 'context-cluster') liveClusters.add(block.cluster.owner)
      }
      for (const owner of this.workComponentsMap.keys()) {
        if (!liveWork.has(owner)) this.workComponentsMap.delete(owner)
      }
      for (const owner of this.contextClusterComponentsMap.keys()) {
        if (!liveClusters.has(owner)) this.contextClusterComponentsMap.delete(owner)
      }
    }
    if (this.messageComponentsMap.size === 0) return
    const live = new Set<TranscriptMessage>(this.messagesValue)
    for (const block of blocks) {
      if (block.kind !== 'message') continue
      if (this.localMessagesValue.some(entry => entry.message === block.message)) live.add(block.message)
    }
    for (const [message, entry] of this.messageComponentsMap) {
      if (live.has(message)) continue
      this.messageComponentsMap.delete(message)
      // The PTC sub-call hit map holds the same message objects: prune it with
      // the component so a long session never retains the sub-call trees.
      this.subCallHitsByMessageMap.delete(message)
      this.workflowHitsByMessageMap.delete(message)
      this.searchSourceRegionsByMessageMap.delete(message)
      const component = entry.component as { dispose?: () => void } | undefined
      if (component?.dispose !== undefined) {
        try {
          component.dispose()
        } catch {
          // Best effort: a cached component's dispose must not break a paint.
        }
      }
    }
  }

  // ── Image / visual occurrence methods ───────────────────────────────────

  /**
   * The image occurrence hit regions inside one HOST-rendered message
   * component (Image UX PR2): message-relative info/body rows and the info
   * row's right-edge control columns for EVERY mounted image thumbnail.
   */
  attachmentHitsOf(
    component: Component,
    width: number,
    message: TranscriptMessage,
  ): ReadonlyArray<TranscriptImageHit> {
    const hits: TranscriptImageHit[] = []
    this.collectImageHits(component, width, message, 0, hits)
    return hits
  }

  /** Walk one Host-rendered component subtree, appending the image hits and
   * returning the component's painted height (so the caller's row counter
   * stays aligned with the real layout). Only `Container` children are
   * descended into — the exact wrapper shape the host renderers build. */
  private collectImageHits(
    component: Component,
    width: number,
    message: TranscriptMessage,
    rowOffset: number,
    hits: TranscriptImageHit[],
  ): number {
    if (component instanceof ImageThumbnail) {
      const height = component.render(width).length
      const occurrence = this.thumbnailOccurrenceMap.get(component)
      if (occurrence !== undefined && occurrence.message === message) {
        const control = component.collapseControlRange(width)
        // The info row is ALWAYS the thumbnail's first rendered row. The body
        // rows below it are a viewer target ONLY when that render painted REAL
        // PIXELS: a protocol-unsupported raster format paints the fork's text
        // fallback, which stays informational and clickable nowhere.
        const body = component.paintedImageBody(width)
        const bodyStart = rowOffset + 1 + (body?.cropTopRows ?? 0)
        hits.push({
          occurrence,
          infoRow: rowOffset,
          bodyStart,
          bodyEnd: body === undefined ? bodyStart : bodyStart + body.rows,
          bodyEndCol: body?.endCol ?? 0,
          controlStartCol: control?.startCol ?? 0,
          controlEndCol: control?.endCol ?? 0,
        })
      }
      return height
    }
    if (component instanceof Container) {
      let row = rowOffset
      for (const child of component.children) {
        row += this.collectImageHits(child, width, message, row, hits)
      }
      return row - rowOffset
    }
    return component.render(width).length
  }

  /**
   * Build one transcript thumbnail carrying the IMMUTABLE scope of the
   * presentation currently being rendered. The scope is sampled ONCE here and
   * the component keeps it for life.
   */
  imageThumbnail(
    ref: ImageAttachmentRefLike,
    message: TranscriptMessage,
    imageIndex: number,
    collapsedRef?: () => boolean,
  ): ImageThumbnail {
    // Callers gate on the loader/theme; the assertions mirror the call sites.
    const thumbnail = new ImageThumbnail(
      ref,
      this.host.imageLoader()!,
      this.host.imageTheme()!,
      () => this.host.settleThumbnailRender(),
      collapsedRef,
      this.imageScope?.(),
      // The `[-]`/`[+]` control is a FULLSCREEN info-row affordance only.
      () => this.host.isFullscreen(),
      this.host.graphics(),
      this.host.imageProtocolPreference(),
    )
    const source = thumbnail.viewerSource
    const occurrence: TranscriptImageOccurrence = {
      message,
      imageIndex,
      ref: source.ref,
      scope: source.scope,
      thumbnail,
    }
    this.thumbnailOccurrenceMap.set(thumbnail, occurrence)
    this.capturedImageOccurrencesValue?.push(occurrence)
    return thumbnail
  }

  /** Record one METADATA-ONLY image occurrence (Image UX PR2). */
  recordImageOccurrence(
    message: TranscriptMessage,
    imageIndex: number,
    ref: ImageAttachmentRefLike,
  ): void {
    this.capturedImageOccurrencesValue?.push({
      message,
      imageIndex,
      ref,
      scope: this.imageScope?.(),
    })
  }

  /** The live collapse flag for ONE image-block occurrence. */
  occurrenceCollapsedRef(message: TranscriptMessage, imageIndex: number): () => boolean {
    return () => this.host.occurrenceCollapsed(message, imageIndex)
  }

  /** Dispose every cached message component, then clear the caches. */
  disposeMessageComponents(): void {
    for (const entry of this.messageComponentsMap.values()) {
      const component = entry.component as { dispose?: () => void } | undefined
      if (component?.dispose !== undefined) {
        try {
          component.dispose()
        } catch {
          // Best effort: a cached component's dispose must not break teardown.
        }
      }
    }
    this.messageComponentsMap.clear()
    // The candidate snapshot describes the disposed projection: drop it with
    // the components whose image occurrences it references.
    this.messageImageOccurrencesMap.clear()
    // PR2.5: the figure handles/bodies and the transient selection describe
    // the disposed projection too. The epoch bump makes an A→B→A subject
    // change expire every OLD handle even when the folder hands back the SAME
    // message/publication objects on the return.
    this.visualEpochValue += 1
    this.visualFigureHandlesMap.clear()
    this.visualAssistantBodiesMap.clear()
    this.visualSelectionValue = undefined
  }

  /** The image occurrences of the CURRENT mounted transcript batch. */
  mountedImageOccurrences(): TranscriptImageOccurrence[] {
    const occurrences: TranscriptImageOccurrence[] = []
    for (const block of this.mountedTranscriptBlocksValue) {
      if (block.block.kind !== 'message') continue
      const rendered = this.messageImageOccurrencesMap.get(block.block.message)
      if (rendered !== undefined) occurrences.push(...rendered)
    }
    return occurrences
  }

  /** One occurrence of the CURRENT mounted batch, matched by its identity. */
  mountedImageOccurrence(
    message: TranscriptMessage,
    imageIndex: number,
  ): TranscriptImageOccurrence | undefined {
    const mounted = this.mountedTranscriptBlocksValue.some(block =>
      block.block.kind === 'message' && block.block.message === message)
    if (!mounted) return undefined
    return this.messageImageOccurrencesMap.get(message)?.find(occurrence => occurrence.imageIndex === imageIndex)
  }

  /** Clear the session-scoped projection caches at the TuiApp session switch
   * boundary (message components are disposed by the caller's D5-equivalent
   * disposeMessageComponents pass). */
  clearSessionOverrides(): void {
    this.searchSourceRegionsByMessageMap.clear()
    this.subCallHitsByMessageMap.clear()
    this.workflowHitsByMessageMap.clear()
    this.workComponentsMap.clear()
    this.contextClusterComponentsMap.clear()
    this.transcriptPresentationCommitted = false
  }
}

