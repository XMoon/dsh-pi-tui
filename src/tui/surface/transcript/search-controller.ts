/**
 * Transcript search controller: the single owner of the full-history and
 * rendered-view search lifecycle, presentation, reveal resolution, highlight
 * decoration, source proof, and viewport geometry. Migrated out of the TuiApp
 * facade; the facade composes it through a narrow host seam and keeps only
 * thin public delegates.
 * @module @xmoon76/dsh-pi-tui/tui/surface/transcript/search-controller
 */

import {
  AltScreenSearchIndex,
  Text,
  sliceByColumn,
  stripTerminalSequences,
  visibleWidth,
  type AltScreenSearchMatch,
  type AltScreenSearchSegment,
  type Component,
  type OverlayHandle,
  type OverlayOptions,
  type ScrollView,
  type TuiAltScreen,
  type TuiMainScreen,
} from '@xmoon76/pi-tui'
import { isFocusDisplayPreset, type DisplayPreset } from '../../../domain/display/preset.ts'
import type { IconStyle } from '../../../domain/display/icons.ts'
import { rawSourceRangeForNormalizedMatch } from '../../../domain/transcript/search.ts'
import { latestLine } from '../../../domain/transcript/text.ts'
import { assistantVisualPresentation } from '../../../domain/visual/presentation.ts'
import { runSyncDisposalSteps, runSyncDisposalStepsWithPrimary } from '../../../runtime/process/disposal.ts'
import {
  transcriptSearchMatchKey,
  transcriptSearchSourceKey,
  type TranscriptMessage,
  type TurnActivity,
} from '../../../transcript.ts'
import {
  isDeliveredFilesDisclosureCandidate,
  isFoldableMessageDisclosure,
  isUserMessageDisclosureCandidate,
} from '../../app/disclosure.ts'
import { terminalCommand } from '../../app/overlay-input-helpers.ts'
import {
  normalTranscriptBlockHeight,
  paintedSegmentsForSelection,
  projectFullSearchSourceSnippet,
  searchTargetRendersNoOccurrence,
} from '../../app/search-reveal-helpers.ts'
import {
  sameSearchTarget,
  searchSourceLabel,
} from '../../app/search-snippet.ts'
import { expandedThinkingTextComponent } from '../../app/transcript-components.ts'
import type {
  AssistantMarkdownSourceProof,
  CanonicalTranscriptIndex,
  MessageComponentEntry,
  RenderedTranscriptBlock,
  RenderedViewSearchHit,
  RenderedViewSearchState,
  RevealResolution,
  SearchOcclusionCorrection,
  SearchRevealPath,
  TranscriptRenderBlock,
  TranscriptSearchAction,
  TranscriptSearchCloseReason,
  TranscriptSearchOpening,
  TranscriptSearchPresentation,
  TranscriptSearchPresentationDiagnostics,
  TranscriptSearchPresentationTarget,
} from '../../app/types.ts'
import {
  AssistantMarkdownComponent,
} from '../../components/transcript/assistant-markdown-source-proof.ts'
import { isLocalShellCard } from '../../components/transcript/local-shell-card.ts'
import {
  preparePlainTextSourceProbe,
  provePlainTextPaintedSegments,
} from '../../components/transcript/plain-text-source-proof.ts'
import {
  SearchHighlightComponent,
  buildSourceGeometry,
  cardAnchorForRenderedLines,
  searchMatchInsideRegion,
  selectRenderedSearchMatch,
  selectRenderedSearchScrollRange,
  type RenderedSearchScrollRange,
  type RenderedSearchSelection,
  type RenderedSearchSelector,
  type SearchHighlightPaintSelector,
  type SearchSourceRegion,
} from '../../components/transcript/search-presentation.ts'
import {
  chooseSearchViewportTop,
  selectReadableSearchCandidate,
  type PaintedTargetSegment,
  type PhysicalRect,
} from '../../components/transcript/search-viewport.ts'
import {
  DELIVERED_FILES_FOLDED_LIMIT,
  UserBubbleComponent,
} from '../../components/transcript-leaves.ts'
import { iconLead } from '../../icons.ts'
import {
  sameTranscriptContainerOwner,
  type TranscriptContainerOwner,
} from '../../transcript/container-owner.ts'
import { displayPolicyFor } from '../../transcript/display-policy.ts'
import {
  TranscriptSearchComponent,
  type FullSearchSourceNotice,
  type TranscriptSearchCoverage,
  type TranscriptSearchScope,
} from '../../interaction/transcript-search.ts'
import type { KeybindingResolution } from '../../keybindings/types.ts'
import { sanitizeDisplayText } from '../../presentation/terminal-text.ts'
import { color } from '../../theme/runtime.ts'
import {
  focusMaterializedMessages,
  focusProjectionTurnOf,
  projectFocus,
} from '../../transcript/focus-projection.ts'
import {
  transcriptRevealAncestryFor,
  transcriptRevealPathFor,
} from '../../transcript/reveal.ts'

/** The narrow TuiApp composition seam the search controller reads and calls. */
export interface TranscriptSearchHost {
  // ── Surface environment / lifecycle ────────────────────────────────────
  isDisposed(): boolean
  isFullscreen(): boolean
  fullscreenScreen(): TuiAltScreen | undefined
  mainScreen(): TuiMainScreen
  activeScreen(): TuiMainScreen | TuiAltScreen
  fullscreenScroll(): ScrollView | undefined
  fullscreenRowsDirty(): boolean
  fullscreenTransitionDepth(): number
  terminalColumns(): number
  terminalRows(): number
  isTerminalPresentationActive(): boolean
  setFullscreen(
    enabled: boolean,
    options?: { readonly persistPreference?: boolean; readonly onlyWhenIdle?: boolean },
  ): void
  requestRender(force?: boolean): void
  showOverlayOnHost(
    component: Component,
    options: OverlayOptions,
    ownership?: {
      remountable?: boolean
      remount?: (handle: OverlayHandle) => void
    },
  ): OverlayHandle

  // ── Admission / ownership facts ────────────────────────────────────────
  hasVisibleModalOverlay(): boolean
  hasFocusedOverlay(): boolean
  isOnlyVisibleOverlay(overlay: OverlayHandle): boolean
  hasActiveWorkspace(): boolean
  hasActiveQuestions(): boolean
  approvalsHasPending(): boolean
  hasActiveSaveLocation(): boolean
  hasOptionalSeat(): boolean
  isTaskQuickFocused(): boolean
  resolveKeybinding(data: string): KeybindingResolution | undefined
  toggleExpandKeyAvailable(): boolean

  // ── Runtime search callbacks ───────────────────────────────────────────
  notifySearchQuery(query: string): void
  admitSearchOpen(scope: TranscriptSearchScope): boolean | void
  requestSearchScope(scope: TranscriptSearchScope): void
  notifySearchClosed(reason: TranscriptSearchCloseReason): void

  // ── Transcript projection / disclosure reads ───────────────────────────
  displayPreset(): DisplayPreset
  messages(): readonly TranscriptMessage[]
  turnActivities(): ReadonlyMap<number, TurnActivity>
  mountedTranscriptBlocks(): readonly RenderedTranscriptBlock[]
  messageComponents(): Map<TranscriptMessage, MessageComponentEntry>
  transcriptPublicationEpoch(): number
  transcriptWelcomeHeight(): number
  transcriptContentHeight(): number
  transcriptRenderWidth(): number
  iconStyle(): IconStyle
  searchSourceRegionsByMessage(message: TranscriptMessage): readonly SearchSourceRegion[] | undefined
  canonicalStructureIndex(): CanonicalTranscriptIndex
  openWorkOwners(): ReadonlySet<TranscriptMessage>
  focusProjectionExpandedTurns(): ReadonlySet<number>
  focusMaterializedWorkOwners(projectionExpanded: ReadonlySet<number>): ReadonlySet<TranscriptMessage>
  planRevealTarget(): TranscriptMessage | undefined
  expandBoundary(): number
  userExpandBoundary(): number

  // ── Disclosure capabilities / promotion actions ────────────────────────
  transcriptDisclosureActionAvailable(): boolean
  workIsContainerForCurrentPreset(): boolean
  contextClusterDefaultExpanded(): boolean
  messageFoldDisclosureAvailable(): boolean
  thinkingDisclosureAvailable(): boolean
  deliveredFilesMasterOwned(): boolean
  deliveredFilesEntryAvailable(): boolean
  userDisclosureAffordanceAvailable(): boolean
  userMessageCompactsAtCurrentWidth(message: Extract<TranscriptMessage, { kind: 'user' }>): boolean
  isHostUserDisclosure(message: TranscriptMessage): boolean
  expandedContextClusterOwners(): ReadonlySet<TranscriptMessage>
  regularBulkOwnsTurn(turn: number): boolean
  effectiveMessageExpanded(
    message: TranscriptMessage,
    boundary: number,
    userBoundary: number,
    includeTemporaryReveal: boolean,
  ): boolean
  forcesMessageExpandedTemporarily(message: TranscriptMessage): boolean
  forcesSubCallExpandedTemporarily(subCallId: string): boolean
  promoteExpandedOverride(message: TranscriptMessage): boolean
  promoteWorkOwner(owner: TranscriptMessage): boolean
  promoteContextClusterOwner(owner: TranscriptMessage): boolean
  promoteFocusTurn(turn: number): boolean
  promoteSubCalls(subCallIds: readonly string[]): boolean
  promoteWorkflowRun(runId: string): boolean
  promoteWorkflowPhase(runId: string, phaseKey: string): boolean
  bumpWorkflowDisclosureRevision(): void
  ensureMessageComponent(message: TranscriptMessage): void
  clearFocusLiveHeightState(): void
  rebuildMessages(reason: 'search-presentation'): void
  refreshMessageRows(): void
  isInheritedHistoryFoldedActive(): boolean
  clearInheritedHistoryFold(): void
  recordSearchOwnerResolution(): void
}

/**
 * Owns every transcript-search state field and the complete search lifecycle
 * migrated out of the TuiApp facade.
 */
export class TranscriptSearchController {
  private readonly host: TranscriptSearchHost

  /** A temporary Fullscreen used only to make the Regular transcript navigable. */
  private temporarySearchReaderReturnToRegular = false

  /** One-shot authorization consumed by setFullscreen at the call boundary. */
  private temporarySearchReaderTransitionPermit = false

  /** The mounted transcript-search overlay, while one is open. */
  private searchOverlay: OverlayHandle | undefined

  /** The search input component, while one is open (for result/scope projection). */
  private searchComponent: TranscriptSearchComponent | undefined

  private searchOpening: TranscriptSearchOpening | undefined

  private transcriptSearchCoverage: TranscriptSearchCoverage

  /** The temporary search presentation target: while set, its owner turn /
   * card is revealed and the query highlighted — presentation only, never
   * written into any user disclosure map. */
  private searchTarget: TranscriptSearchPresentationTarget | undefined

  /** Current mounted-rendered View query and occurrence selection. */
  private renderedViewSearch: RenderedViewSearchState | undefined

  /** The representative cards of the CURRENT semantic search result set
   * (runner-owned). Only these cards may receive a weak visual highlight; a
   * card that merely renders the query in UI chrome is never decorated. */
  private searchMatchMessages: ReadonlySet<TranscriptMessage> = new Set()

  /** Bumped whenever the search presentation target changes: part of the
   * message-component cache identity so a Workflow search context row / PTC
   * search reveal is rebuilt even when the semantic expansion is unchanged. */
  private searchPresentationRevision = 0

  /** Whether the CURRENT search target may force its reveal (plan §6): an
   * explicit navigation grants it, an explicit user collapse revokes it until
   * the next navigation. Never written into user disclosure maps. */
  private searchRevealGranted = false

  /** The Host-ownership admission latched at grant time for a long-user
   * target: a later plugin unload / registry settle must NOT resurrect a
   * reveal that was not admitted (the "no phantom Host expansion" invariant). */
  private searchRevealHostOwned = false

  /** The long-user expand affordance the surface offered AT GRANT TIME. A
   * regular grant without the key never becomes a fullscreen click reveal
   * later (no surface-change resurrection); a key-based grant stops applying
   * once the key is disabled. */
  private searchRevealAffordance: 'fullscreen' | 'key' | 'none' = 'none'

  /** PTC sub-calls the user explicitly collapsed while the search reveal had
   * them open: they stay collapsed until the next explicit navigation. */
  private readonly searchSuppressedSubCalls = new Set<string>()

  /** The block-relative transcript range of the current search selection
   * (welcome card excluded), recomputed on every rebuild/remeasure. */
  private currentSearchTranscriptRange: RenderedSearchScrollRange | undefined

  /** The CURRENT render epoch's proven target cells in transcript DOCUMENT
   * rows (welcome included). Absent for an anchor-only target: the occlusion
   * solver then uses the conservative full-width target rows instead of
   * guessing columns. Never persisted, never reused across a width/proof
   * epoch. */
  private currentSearchPaintedSegments: readonly PaintedTargetSegment[] | undefined

  /** The CURRENT render epoch's Source-only notice for a Full target without a
   * proven cell. `revision`/`query` bind it to the epoch that produced it. */
  private searchSourceNotice: (FullSearchSourceNotice & { readonly query: string; readonly revision: number }) | undefined

  /** Whether the CURRENT render epoch has any proving channel for the target's
   * semantic source, i.e. an unvisited same-card occurrence could still prove
   * exact. Disposable metadata bound to query/revision/message; it never feeds
   * the corpus or a stored geometry map. */
  private searchExactChannelAvailable: {
    readonly revision: number
    readonly query: string
    readonly message: TranscriptMessage
    readonly available: boolean
  } | undefined

  /** Monotonic epoch for NON-search structural state (resize, theme, display
   * preset, disclosure, content remeasure). The navigation projection caches a
   * target's qualification; that cache must expire when the frame that proved
   * it changed, but MUST NOT expire on every ordinary search jump (which only
   * bumps `searchPresentationRevision`). */
  private searchQualificationEpoch = 0

  /** One-shot occlusion correction eligibility, registered by an explicit
   * navigation (or a resize) and consumed by the next painted-frame commit. */
  private pendingSearchOcclusionCorrection: SearchOcclusionCorrection | undefined

  /** One-entry memo for the CURRENT target's snippet: a passive rebuild of the
   * same settled source must not re-project its raw grapheme context. */
  private searchSourceSnippetMemo: {
    readonly revision: number
    readonly query: string
    readonly message: TranscriptMessage
    readonly text: string
    readonly snippet: string | undefined
  } | undefined

  /** Test-only structural counters for the search presentation hot path. */
  private readonly searchPresentationDiagnostics: TranscriptSearchPresentationDiagnostics = {
    rebuilds: 0,
    remeasures: 0,
    renderedMatchLookups: 0,
    renderedMatchResultCacheHits: 0,
    fullRenders: 0,
    transcriptSets: 0,
    plainTextProofs: 0,
    markdownProofs: 0,
    occlusionCorrections: 0,
  }

  /**
   * The bounded resolution of the current search/plan reveal requests. Built
   * once per projection (or once at an explicit action boundary when no current
   * projection exists) from the effective root scope and actual Work headers;
   * every row/container lookup reuses it.
   */
  private revealResolution: RevealResolution | undefined

  /** `focusRootHidesSearchTarget()` memo: the collapsed Focus visibility of one
   * search target for one committed transcript publication. The epoch moves on
   * every `setTranscript()` commit, so an in-place row mutation or a late
   * continuation that reflows a command can never keep a stale verdict. */
  private collapsedFocusHiddenMemo: {
    readonly publication: number
    readonly messages: readonly TranscriptMessage[]
    readonly activities: ReadonlyMap<number, TurnActivity>
    readonly target: TranscriptMessage
    readonly hidden: boolean
  } | undefined

  constructor(host: TranscriptSearchHost, initialCoverage: TranscriptSearchCoverage = 'loaded-history') {
    this.host = host
    this.transcriptSearchCoverage = initialCoverage
  }

  // ── Narrow facade integration / write API ──────────────────────────────

  /** Read-only access for the projection/disclosure host seams. */
  currentSearchTarget(): TranscriptSearchPresentationTarget | undefined {
    return this.searchTarget
  }

  /** Read-only access for the projection host seam. */
  currentRenderedViewSearch(): RenderedViewSearchState | undefined {
    return this.renderedViewSearch
  }

  /** Read-only access for the renderer cache identity. */
  currentSearchPresentationRevision(): number {
    return this.searchPresentationRevision
  }

  /** Shared diagnostics counters (the projection owner increments rebuilds). */
  searchDiagnostics(): TranscriptSearchPresentationDiagnostics {
    return this.searchPresentationDiagnostics
  }

  /** The mounted Search input's current scope, when an overlay is open. */
  searchScope(): TranscriptSearchScope | undefined {
    return this.searchComponent?.getScope()
  }

  /** Whether an admission/mount transaction is still in flight. */
  isOpeningSearch(): boolean {
    return this.searchOpening !== undefined
  }

  /** Whether the mounted Search overlay is the one visible modal overlay. */
  searchOverlayIsOnlyVisibleModal(): boolean {
    const overlay = this.searchOverlay
    return overlay !== undefined && this.host.isOnlyVisibleOverlay(overlay)
  }

  /** Advance the non-search structural epoch (resize/theme/preset/disclosure). */
  bumpQualificationEpoch(): void {
    this.searchQualificationEpoch += 1
  }

  /** Drop exact-proof state before one presentation rebuild recomputes it. */
  clearSearchExactState(): void {
    this.searchSourceNotice = undefined
    this.searchExactChannelAvailable = undefined
  }

  /** Publish the current search range and proven cells for the next paint. */
  setCurrentSearchGeometry(
    range: RenderedSearchScrollRange | undefined,
    segments: readonly PaintedTargetSegment[] | undefined,
  ): void {
    this.currentSearchTranscriptRange = range
    this.currentSearchPaintedSegments = segments
  }

  /** Record one PTC sub-call the user explicitly collapsed during a reveal. */
  suppressSubCall(subCallId: string): void {
    this.searchSuppressedSubCalls.add(subCallId)
  }

  /** Clear the temporary-reader flags used by stop()/dispose() S0/D0. */
  clearTemporarySearchReaderFlags(): void {
    this.temporarySearchReaderReturnToRegular = false
    this.temporarySearchReaderTransitionPermit = false
  }

  /** Consume the one-shot permit authorizing the next fullscreen switch. */
  consumeTemporarySearchReaderTransitionPermit(): boolean {
    const permit = this.temporarySearchReaderTransitionPermit
    this.temporarySearchReaderTransitionPermit = false
    return permit
  }

  /** Drop the disposed overlay/component handle references in D5. */
  clearHandlesForDispose(): void {
    this.searchOverlay = undefined
    this.searchComponent = undefined
  }

  /** Clear the session-scoped search presentation state on a session switch. */
  clearSessionOverrides(): void {
    if (this.searchTarget !== undefined) {
      this.searchTarget = undefined
      this.searchRevealGranted = false
      this.searchRevealHostOwned = false
      this.searchPresentationRevision += 1
      this.clearCurrentSearchTargetGeometry()
      this.pendingSearchOcclusionCorrection = undefined
    }
    this.searchSuppressedSubCalls.clear()
    this.searchMatchMessages = new Set()
  }

  /** Count one real mounted-view render for the performance diagnostics. */
  recordFullRender(): void {
    this.searchPresentationDiagnostics.fullRenders += 1
  }

  /** Read-only test probes replacing direct private-field reads. */
  searchOverlayForTest(): OverlayHandle | undefined {
    return this.searchOverlay
  }

  searchComponentForTest(): TranscriptSearchComponent | undefined {
    return this.searchComponent
  }

  searchSuppressedSubCallsForTest(): ReadonlySet<string> {
    return this.searchSuppressedSubCalls
  }

  /** Decorate one rendered transcript block with the search highlight wrapper
   * when the current target or weak match set actually owns it. */
  decorateBlock(
    block: TranscriptRenderBlock,
    component: Component,
    rendered: readonly string[],
    width: number,
    subCallRegions: ReadonlyArray<SearchSourceRegion> | undefined,
    deliverableRegions: ReadonlyArray<SearchSourceRegion> | undefined,
  ): {
    searchSelection?: RenderedSearchSelection
    searchSelector?: RenderedSearchSelector
    mountedComponent?: Component
  } {
    const presentation = this.blockSearchPresentation(block, component, rendered, width, subCallRegions, deliverableRegions)
    if (presentation.selector === undefined || presentation.selection === undefined) return {}
    return {
      searchSelection: presentation.selection,
      searchSelector: presentation.selector,
      mountedComponent: new SearchHighlightComponent(component, presentation.selector, presentation.selection, width, rendered),
    }
  }

  transcriptSearchActionForInput(data: string): TranscriptSearchAction | undefined {
    const resolution = this.host.resolveKeybinding(data)
    if (resolution?.owner !== 'host') return undefined
    return resolution.action === 'app.transcript.search' || resolution.action === 'app.transcript.search.view'
      ? resolution.action
      : undefined
  }

  private transcriptSearchScreenIsEligible(
    screen: TuiMainScreen | TuiAltScreen,
    searchOverlay?: OverlayHandle,
  ): boolean {
    const overlayAdmission = searchOverlay === undefined
      ? !this.host.hasVisibleModalOverlay() && !this.host.hasFocusedOverlay()
      : this.host.isOnlyVisibleOverlay(searchOverlay)
        && this.host.hasFocusedOverlay()
        && searchOverlay.isFocused()
    return !this.host.isDisposed()
      && this.host.fullscreenTransitionDepth() === 0
      && this.host.isTerminalPresentationActive()
      && this.host.activeScreen() === screen
      && overlayAdmission
      && !this.host.hasActiveWorkspace()
      && !this.host.hasActiveQuestions()
      && !this.host.approvalsHasPending()
      && !this.host.hasActiveSaveLocation()
      && !this.host.hasOptionalSeat()
      && !this.host.isTaskQuickFocused()
  }

  private beginTemporarySearchReaderIfRegular(): TuiAltScreen | undefined {
    if (this.host.isFullscreen()) {
      const current = this.host.fullscreenScreen()
      return current !== undefined && this.transcriptSearchScreenIsEligible(current) ? current : undefined
    }
    if (!this.transcriptSearchScreenIsEligible(this.host.mainScreen())) return undefined

    this.temporarySearchReaderReturnToRegular = true
    this.temporarySearchReaderTransitionPermit = true
    try {
      this.host.setFullscreen(true, { persistPreference: false, onlyWhenIdle: true })
    } finally {
      this.temporarySearchReaderTransitionPermit = false
    }

    const screen = this.host.fullscreenScreen()
    if (screen !== undefined && this.host.activeScreen() === screen) return screen
    this.temporarySearchReaderReturnToRegular = false
    return undefined
  }

  private rollbackTemporarySearchReader(screen: TuiAltScreen): void {
    if (!this.temporarySearchReaderReturnToRegular || this.host.isDisposed()
      || !this.transcriptSearchScreenIsEligible(screen)
      || this.host.fullscreenScreen() !== screen || this.host.activeScreen() !== screen
      || this.host.hasActiveWorkspace()
      || this.searchOverlay !== undefined || this.searchOpening !== undefined) {
      this.temporarySearchReaderReturnToRegular = false
      return
    }
    this.temporarySearchReaderTransitionPermit = true
    try {
      this.host.setFullscreen(false, { persistPreference: false })
    } finally {
      this.temporarySearchReaderTransitionPermit = false
      this.temporarySearchReaderReturnToRegular = false
    }
  }

  private returnTemporarySearchReaderIfCurrent(screen: TuiAltScreen): void {
    if (!this.temporarySearchReaderReturnToRegular) return
    if (this.searchOverlay !== undefined || this.searchOpening !== undefined) return
    if (!this.transcriptSearchScreenIsEligible(screen) || this.host.fullscreenScreen() !== screen) {
      this.temporarySearchReaderReturnToRegular = false
      return
    }
    this.temporarySearchReaderTransitionPermit = true
    try {
      this.host.setFullscreen(false, { persistPreference: false, onlyWhenIdle: true })
    } finally {
      this.temporarySearchReaderTransitionPermit = false
      this.temporarySearchReaderReturnToRegular = false
    }
  }

  /**
   * Open the transcript-search overlay for the configured search action and
   * focus its input. The search itself runs in the host against the folded
   * transcript; this surface only collects the query and reports navigation keys.
   */
  startTranscriptSearch(scope: TranscriptSearchScope = 'full'): void {
    if (this.host.isDisposed()) return
    if (this.searchOverlay !== undefined) {
      if (this.searchComponent?.getScope() !== scope) this.switchOpenTranscriptSearchScope(scope)
      else this.searchOverlay.focus()
      return
    }
    if (this.searchOpening !== undefined) return

    const temporaryReader = !this.host.isFullscreen() || this.temporarySearchReaderReturnToRegular
    const component = new TranscriptSearchComponent({
      onQueryChange: query => this.host.notifySearchQuery(query),
      onScopeRequest: next => this.switchOpenTranscriptSearchScope(next),
      readViewResult: () => this.renderedViewSearchStatus(),
      readTemporaryReader: () => this.isTemporarySearchReader(),
      readCoverage: () => this.transcriptSearchCoverage,
      readSourceNotice: () => this.currentFullSearchNotice(),
      readTerminalRows: () => this.host.terminalRows(),
      initialScope: scope,
    })
    const opening: TranscriptSearchOpening = {
      screen: this.host.fullscreenScreen(),
      component,
      temporaryReader,
      admitted: false,
      openCallbackInFlight: true,
      mountInFlight: false,
      closeRequested: false,
      closeReason: 'dismiss',
      closeNotified: false,
    }
    this.searchOpening = opening
    this.searchComponent = component

    let screen: TuiAltScreen | undefined
    try {
      screen = this.beginTemporarySearchReaderIfRegular()
    } catch (error) {
      opening.openCallbackInFlight = false
      opening.screen = this.host.fullscreenScreen()
      runSyncDisposalStepsWithPrimary('transcript search reader open unwind', error, [
        () => this.finishSearchOpening(opening),
        () => {
          if (this.searchOpening === undefined && this.searchOverlay === undefined && !this.host.isFullscreen()) {
            this.temporarySearchReaderReturnToRegular = false
          }
        },
      ])
    }
    if (screen === undefined) {
      opening.openCallbackInFlight = false
      this.finishSearchOpening(opening)
      return
    }
    opening.screen = screen
    if (opening.closeRequested || !this.transcriptSearchScreenIsEligible(screen)) {
      opening.openCallbackInFlight = false
      opening.closeReason = 'surface-change'
      this.finishSearchOpening(opening)
      return
    }

    let admitted: boolean | void
    try {
      admitted = this.host.admitSearchOpen(scope)
    } catch (error) {
      opening.openCallbackInFlight = false
      opening.admitted = true
      opening.closeRequested = true
      opening.closeReason = 'surface-change'
      runSyncDisposalStepsWithPrimary('transcript search admission unwind', error, [
        () => this.finishSearchOpening(opening),
        () => {
          if (opening.temporaryReader && this.searchOpening === undefined
            && this.searchOverlay === undefined && !this.host.isFullscreen()) {
            this.temporarySearchReaderReturnToRegular = false
          }
        },
      ])
    }
    opening.openCallbackInFlight = false
    opening.admitted = admitted !== false
    if (!opening.admitted) {
      this.finishSearchOpening(opening)
      return
    }
    if (opening.closeRequested || this.searchOpening !== opening
      || !this.transcriptSearchScreenIsEligible(screen)) {
      if (!opening.closeRequested) {
        opening.closeRequested = true
        opening.closeReason = 'surface-change'
      }
      this.finishSearchOpening(opening)
      return
    }

    opening.mountInFlight = true
    let overlay: OverlayHandle
    try {
      overlay = this.host.showOverlayOnHost(component, {
        anchor: 'top-right',
        width: '40%',
        minWidth: 24,
        margin: 1,
        viewportPassthrough: true,
      })
    } catch (error) {
      opening.mountInFlight = false
      opening.closeRequested = true
      opening.closeReason = 'surface-change'
      runSyncDisposalStepsWithPrimary('transcript search open unwind', error, [
        () => this.finishSearchOpening(opening),
      ])
      return
    }
    opening.mountInFlight = false
    if (opening.closeRequested || this.searchOpening !== opening
      || this.host.fullscreenScreen() !== screen || this.host.activeScreen() !== screen) {
      if (!opening.closeRequested) {
        opening.closeRequested = true
        opening.closeReason = 'surface-change'
      }
      this.searchOverlay = overlay
      this.searchComponent = component
      this.closeTranscriptSearch(opening.closeReason)
      return
    }
    this.searchOverlay = overlay
    this.searchComponent = component
    if (opening.closeRequested || this.searchOpening !== opening
      || !this.transcriptSearchScreenIsEligible(screen, overlay)) {
      opening.closeRequested = true
      if (opening.closeReason === 'dismiss') opening.closeReason = 'surface-change'
      this.closeTranscriptSearch(opening.closeReason)
      return
    }
    this.searchOpening = undefined
  }

  switchOpenTranscriptSearchScope(scope: TranscriptSearchScope): void {
    if (this.searchOverlay === undefined || this.searchComponent === undefined) return
    if (this.searchComponent.getScope() === scope) return
    this.host.requestSearchScope(scope)
  }

  private finishSearchOpening(opening: TranscriptSearchOpening): void {
    if (opening.openCallbackInFlight || opening.mountInFlight) return
    if (this.searchOpening === opening) this.searchOpening = undefined
    if (this.searchComponent === opening.component && this.searchOverlay === undefined) {
      this.searchComponent = undefined
    }
    if (!opening.admitted) {
      if (opening.temporaryReader && opening.screen !== undefined) {
        this.rollbackTemporarySearchReader(opening.screen)
      }
      return
    }
    if (!opening.closeRequested || opening.closeNotified) return
    opening.closeNotified = true
    runSyncDisposalSteps('transcript search opening close', [
      () => this.host.notifySearchClosed(opening.closeReason),
      () => {
        if (!opening.temporaryReader || opening.screen === undefined) return
        if (opening.closeReason === 'surface-change') this.rollbackTemporarySearchReader(opening.screen)
        else this.returnTemporarySearchReaderIfCurrent(opening.screen)
      },
    ])
  }

  /** Close the managed Search overlay and report one lifecycle reason. */
  closeTranscriptSearch(reason: TranscriptSearchCloseReason = 'dismiss'): boolean {
    const closedFullscreen = this.host.fullscreenScreen()?.clearSearch() ?? false
    const opening = this.searchOpening
    const overlay = this.searchOverlay
    if (overlay === undefined) {
      if (opening === undefined) return closedFullscreen
      opening.closeRequested = true
      opening.closeReason = reason
      this.finishSearchOpening(opening)
      return true
    }

    const screen = this.host.fullscreenScreen()
    const temporaryReader = this.temporarySearchReaderReturnToRegular
    const readerOwner = opening?.screen ?? screen
    // Retire the old logical owner BEFORE hide() can synchronously run focus hooks.
    this.searchOverlay = undefined
    this.searchComponent = undefined
    this.pendingSearchOcclusionCorrection = undefined
    this.clearCurrentSearchTargetGeometry()
    if (opening !== undefined) {
      opening.closeRequested = true
      opening.closeReason = reason
      opening.closeNotified = true
      if (this.searchOpening === opening) this.searchOpening = undefined
    }
    let closeCurrentSearch = false
    runSyncDisposalSteps('transcript search close', [
      () => overlay.hide(),
      () => {
        closeCurrentSearch = this.searchOverlay === undefined && this.searchOpening?.admitted !== true
        if (closeCurrentSearch) this.host.notifySearchClosed(reason)
      },
      () => {
        if (!closeCurrentSearch || !temporaryReader || readerOwner === undefined) return
        this.returnTemporarySearchReaderIfCurrent(readerOwner)
      },
    ])
    return true
  }

  /** Publish the current match position for the overlay header (1-based, total). */
  setSearchResult(index: number, count: number): void {
    this.searchComponent?.setResult(index, count)
    this.searchComponent?.invalidate()
  }

  setSearchScope(scope: TranscriptSearchScope): void {
    this.searchComponent?.setScope(scope)
    this.host.requestRender()
  }

  setTranscriptSearchCoverage(coverage: TranscriptSearchCoverage): void {
    if (this.transcriptSearchCoverage === coverage) return
    this.transcriptSearchCoverage = coverage
    this.searchComponent?.invalidate()
    this.host.requestRender()
  }

  isTemporarySearchReader(): boolean {
    return this.temporarySearchReaderReturnToRegular
  }

  transcriptSearchCoverageForTest(): TranscriptSearchCoverage {
    return this.transcriptSearchCoverage
  }

  /** Whether the transcript search is open. */
  isSearching(): boolean {
    return this.searchOverlay !== undefined
  }

  /** Only flips the flag for the immediately following repaintTarget; never
   * rebuilds messages or rewrites lastCommittedInheritedFolded here. */
  revealInheritedHistoryForSearch(): boolean {
    if (!this.host.isInheritedHistoryFoldedActive()) return false
    this.host.clearInheritedHistoryFold()
    return true
  }

  /** Set the transient rendered-window query. Full search remains a separate
   * semantic owner and must be retired before this test/V2 seam is activated. */
  setRenderedViewSearchQuery(query: string): { currentIndex: number; count: number } {
    if (query.trim() === '') {
      this.clearRenderedViewSearch()
      return { currentIndex: -1, count: 0 }
    }
    if (!this.host.isFullscreen() || this.host.fullscreenScroll() === undefined) {
      throw new Error('rendered View search requires the mounted fullscreen transcript')
    }
    if (this.searchTarget !== undefined || this.searchMatchMessages.size > 0) {
      throw new Error('rendered View search cannot overlap Full search presentation')
    }
    const width = this.host.transcriptRenderWidth()
    const current = this.renderedViewSearch
    if (current?.query === query && current.width === width) {
      return { currentIndex: current.currentIndex, count: current.hits.length }
    }
    this.renderedViewSearch = {
      query,
      hits: [],
      blocks: [],
      currentIndex: -1,
      width,
    }
    this.host.rebuildMessages('search-presentation')
    const next = this.renderedViewSearch!
    this.scrollToSearchTarget()
    this.host.requestRender()
    return { currentIndex: next.currentIndex, count: next.hits.length }
  }

  /** Move the rendered occurrence cursor without rescanning or rebuilding. */
  stepRenderedViewSearch(direction: 1 | -1): { currentIndex: number; count: number } {
    const state = this.renderedViewSearch
    if (state === undefined) return { currentIndex: -1, count: 0 }
    if (this.host.fullscreenScroll() === undefined) {
      throw new Error('rendered View search lost its fullscreen transcript')
    }
    if (this.host.fullscreenRowsDirty()) this.host.refreshMessageRows()
    const current = this.renderedViewSearch!
    const count = current.hits.length
    if (count === 0) return { currentIndex: -1, count: 0 }
    const currentIndex = current.currentIndex < 0
      ? direction > 0 ? 0 : count - 1
      : (current.currentIndex + direction + count) % count
    const previousHit = current.hits[current.currentIndex]
    const nextHit = current.hits[currentIndex]!
    this.renderedViewSearch = { ...current, currentIndex }
    const blockIndices = new Set<number>()
    if (previousHit !== undefined) blockIndices.add(previousHit.blockIndex)
    blockIndices.add(nextHit.blockIndex)
    for (const blockIndex of blockIndices) {
      this.applyRenderedViewSearchSelection(this.host.mountedTranscriptBlocks()[blockIndex]!, blockIndex, current.width)
    }
    this.currentSearchTranscriptRange = {
      startRow: nextHit.firstTranscriptRow,
      endRow: nextHit.lastTranscriptRow,
    }
    // The selected rendered occurrence's OWN segments are the current epoch's
    // painted cells; a hit without segments keeps the conservative anchor.
    const nextEntry = this.host.mountedTranscriptBlocks()[nextHit.blockIndex]
    const nextSelection = nextEntry?.searchSelection
    const selectionStart = nextSelection?.scrollRange?.startRow
    this.currentSearchPaintedSegments = nextSelection === undefined || selectionStart === undefined
      ? undefined
      : paintedSegmentsForSelection(nextSelection, nextHit.firstTranscriptRow - selectionStart)
        ?.map(segment => ({ ...segment, documentRow: this.host.transcriptWelcomeHeight() + segment.documentRow }))
    this.scrollToSearchTarget()
    this.host.requestRender()
    return { currentIndex, count }
  }

  /** Clear only View decoration; never promotes or mutates Full disclosure. */
  clearRenderedViewSearch(options: { rebuild?: boolean } = {}): void {
    if (this.renderedViewSearch === undefined) return
    this.renderedViewSearch = undefined
    this.clearCurrentSearchTargetGeometry()
    for (const entry of this.host.mountedTranscriptBlocks()) {
      if (entry.mountedComponent instanceof SearchHighlightComponent) entry.mountedComponent.clear()
      entry.searchSelection = undefined
      entry.searchSelector = undefined
      entry.renderedViewMatches = undefined
      entry.renderedViewIndex = undefined
    }
    if (options.rebuild !== false) this.host.rebuildMessages('search-presentation')
  }

  /** Read the active rendered-window projection without exposing its hits. */
  renderedViewSearchStatus(): { currentIndex: number; count: number } | undefined {
    const state = this.renderedViewSearch
    return state === undefined ? undefined : { currentIndex: state.currentIndex, count: state.hits.length }
  }

  /** Set (or clear) the TEMPORARY search presentation target (plan §6). The
   * target drives effective reveal (Focus Thought, secondary cards, Thinking,
   * long user, PTC ancestors, Workflow run/phase, the Workflow hidden-member
   * context row) and the rendered occurrence highlight. Search navigation stays
   * presentation-only; an ordinary dismiss may promote the CURRENT effective
   * reveal through the close transaction into an existing user owner. */
  setTranscriptSearchTarget(target: TranscriptSearchPresentationTarget | undefined): void {
    this.setTranscriptSearchPresentation({ matchMessages: this.searchMatchMessages, target, grantReveal: true })
  }

  /** Commit the representative set and the current target ATOMICALLY (perf plan
   * S2 §5.1): a query change / Next / Prev reaches the message tree as ONE
   * rebuild. Returns whether anything actually changed. */
  setTranscriptSearchPresentation(presentation: TranscriptSearchPresentation): boolean {
    if (!this.applySearchPresentation(presentation)) return false
    this.host.rebuildMessages('search-presentation')
    return true
  }

  /** Finish one transcript-search close transaction. An ordinary dismiss may
   * promote only the CURRENT effective search reveal into an existing durable
   * disclosure owner; the presentation is then cleared in the same rebuild. */
  finishTranscriptSearchPresentation(
    matchMessages: ReadonlySet<TranscriptMessage>,
    options: { preserveCurrentReveal?: boolean; rebuild?: boolean } = {},
  ): boolean {
    if (options.preserveCurrentReveal === true) this.promoteCurrentSearchReveal()
    this.searchSuppressedSubCalls.clear()
    if (!this.applySearchPresentation({ matchMessages, target: undefined, grantReveal: false })) return false
    if (options.rebuild !== false) this.host.rebuildMessages('search-presentation')
    return true
  }

  /** Promote the CURRENT effective search reveal into the existing disclosure
   * owners. Search navigation remains presentation-only until this boundary;
   * this method never creates a second search-pinned state. */
  private promoteCurrentSearchReveal(): boolean {
    const target = this.searchTarget
    if (!this.searchRevealGranted || target === undefined) return false

    const message = target.message
    let changed = false
    const messageReveal = this.host.forcesMessageExpandedTemporarily(message)
    // Long-user disclosure has a real Host owner on either surface when the
    // navigation-time ownership/affordance latch admitted the reveal.
    if (isUserMessageDisclosureCandidate(message) && messageReveal
      && this.host.promoteExpandedOverride(message)) {
      changed = true
    }
    // Foldable message cards have a durable per-card owner on EITHER surface
    // after F6: fullscreen through the click affordance, regular through the
    // shared Ctrl+O master (which normalizes these overrides on collapse).
    // Surfaced context uses this local owner without becoming Thought-owned.
    if (isFoldableMessageDisclosure(message) && messageReveal
      && this.host.promoteExpandedOverride(message)) {
      changed = true
    }
    // A delivered-files tail has the same durable owner ONLY where the current
    // surface's Ctrl+O actually owns it (regular / fullscreen Full).
    if (isDeliveredFilesDisclosureCandidate(message) && messageReveal
      && this.host.deliveredFilesMasterOwned()
      && this.host.promoteExpandedOverride(message)) {
      changed = true
    }

    // A revealed Work span / ambient cluster becomes the SAME kind of
    // user-controllable owner the Focus root and the foldable cards get.
    const revealPath = this.searchRevealOwnerFor(message)
    for (const owner of revealPath ?? []) {
      if (owner.kind === 'work' && this.host.promoteWorkOwner(owner.owner)) {
        changed = true
      }
      if (owner.kind === 'context-cluster' && this.host.promoteContextClusterOwner(owner.owner)) {
        changed = true
      }
    }

    // A real Focus Thought root is represented by the current turn's activity
    // in the current transcript projection.
    const turn = this.searchTargetTurn()
    if (isFocusDisplayPreset(this.host.displayPreset()) && turn !== undefined
      && this.host.messages().includes(message) && this.host.turnActivities().has(turn)
      && this.focusRootHidesSearchTarget(message)
      && this.host.promoteFocusTurn(turn)) {
      changed = true
    }

    if (this.host.isFullscreen() && target.match.source.kind === 'subcall-field') {
      const subCallIds: string[] = []
      for (const subCallId of target.match.source.subCallIds) {
        if (!this.host.forcesSubCallExpandedTemporarily(subCallId)) continue
        subCallIds.push(subCallId)
      }
      if (this.host.promoteSubCalls(subCallIds)) changed = true
    }

    if (message.kind === 'workflow') {
      let workflowChanged = false
      if (this.host.promoteWorkflowRun(message.runId)) workflowChanged = true
      const phaseKey = this.searchTargetPhaseKey()
      if (phaseKey !== undefined && this.host.promoteWorkflowPhase(message.runId, phaseKey)) {
        workflowChanged = true
      }
      if (workflowChanged) {
        this.host.bumpWorkflowDisclosureRevision()
        changed = true
      }
    }

    if (changed) this.host.clearFocusLiveHeightState()
    return changed
  }

  /** Apply a search presentation to the live state WITHOUT rebuilding. The
   * projection-commit path calls this before the single `setTranscript()`
   * rebuild, so the target/reveal is in effect when the render blocks are
   * built. Returns whether anything changed. */
  applySearchPresentation(presentation: TranscriptSearchPresentation): boolean {
    // Every Full-owner commit, including the passive `setTranscript()` path,
    // retires a mounted View projection before its semantic state is applied.
    const retiredViewSearch = this.renderedViewSearch !== undefined
    if (retiredViewSearch) this.clearRenderedViewSearch({ rebuild: false })
    let changed = false
    if (this.searchMatchMessages !== presentation.matchMessages) {
      this.searchMatchMessages = presentation.matchMessages
      changed = true
    }
    const next = presentation.target
    // Compare SEMANTICALLY, never by object reference: the runner builds a
    // fresh target object per repaint, and reference inequality would re-grant
    // the reveal (undoing a user collapse) on every passive projection.
    const sameTarget = sameSearchTarget(this.searchTarget, next)
    // An EXPLICIT navigation (grantReveal) ALWAYS re-grants and re-opens every
    // PTC sub-call the user collapsed while the previous target held them open
    // — even when it wraps to the SAME match (a single-result Next/Prev), which
    // `sameTarget` alone would treat as a no-op. A passive rebind never does.
    const navigation = presentation.grantReveal === true && next !== undefined
    if (!sameTarget || navigation) {
      this.searchTarget = next
      if (next === undefined) {
        this.searchRevealGranted = false
        this.searchRevealHostOwned = false
        this.searchRevealAffordance = 'none'
      } else if (presentation.grantReveal === true) {
        // Every explicit navigation (re-)grants the temporary reveal. A long
        // user reveal latches HOST ownership and the surface affordance here so
        // a later plugin unload / surface swap cannot resurrect an expansion
        // that was not admitted at navigation time.
        this.searchRevealGranted = true
        // The runner sets the target BEFORE the anchored window is repainted, so
        // a long-user hit may not have a cached component yet. Seed it first so
        // the Host-ownership decision is real rather than a false "not owned".
        if (isUserMessageDisclosureCandidate(next.message) && this.host.messageComponents().get(next.message) === undefined) {
          this.host.ensureMessageComponent(next.message)
        }
        this.searchRevealHostOwned = !isUserMessageDisclosureCandidate(next.message)
          || this.host.isHostUserDisclosure(next.message)
        this.searchRevealAffordance = !this.host.userDisclosureAffordanceAvailable()
          ? 'none'
          : this.host.isFullscreen() ? 'fullscreen' : 'key'
        // A new navigation re-opens every PTC sub-call the previous target's
        // reveal had covered.
        this.searchSuppressedSubCalls.clear()
      }
      // A passive rebind (grantReveal !== true) with a replaced card object
      // keeps the existing grant/reveal flags — a user collapse stays revoked.
      changed = true
    }
    if (!changed) return retiredViewSearch
    this.searchPresentationRevision += 1
    this.host.clearFocusLiveHeightState()
    return true
  }

  /** Publish the current semantic-match representatives (deduped by card, the
   * runner owns this). Weak highlights are limited to this set; passing the
   * same reference is a no-op. */
  setSearchMatchMessages(messages: ReadonlySet<TranscriptMessage>): void {
    this.setTranscriptSearchPresentation({ matchMessages: messages, target: this.searchTarget, grantReveal: false })
  }

  /** Rebind the CURRENT search target to the freshly projected card object for
   * the SAME match (a live group reflow replaces the representative object).
   * The runner calls this after every passive repaint while search is active,
   * so object identity is never the long-lived authority. Presentation-only:
   * it does NOT re-grant the reveal, so a user collapse stays collapsed. */
  rebindTranscriptSearchTarget(message: TranscriptMessage | undefined): void {
    const target = this.searchTarget
    if (target === undefined) return
    if (message === undefined) {
      this.setTranscriptSearchTarget(undefined)
      return
    }
    if (target.message === message) return
    this.setTranscriptSearchPresentation({
      matchMessages: this.searchMatchMessages,
      target: { query: target.query, match: target.match, message },
      grantReveal: false,
    })
  }

  /** Test-only presentation work counters (perf plan S1 §4.1). */
  searchPresentationDiagnosticsForTest(): TranscriptSearchPresentationDiagnostics {
    return { ...this.searchPresentationDiagnostics }
  }

  /** Reset the test-only presentation work counters. */
  resetSearchPresentationDiagnosticsForTest(): void {
    this.searchPresentationDiagnostics.rebuilds = 0
    this.searchPresentationDiagnostics.remeasures = 0
    this.searchPresentationDiagnostics.renderedMatchLookups = 0
    this.searchPresentationDiagnostics.renderedMatchResultCacheHits = 0
    this.searchPresentationDiagnostics.fullRenders = 0
    this.searchPresentationDiagnostics.transcriptSets = 0
    this.searchPresentationDiagnostics.plainTextProofs = 0
    this.searchPresentationDiagnostics.markdownProofs = 0
    this.searchPresentationDiagnostics.occlusionCorrections = 0
  }

  /** The live search presentation identity (perf plan S5 §8.1 harness): the
   * current target's stable match key, the resolved card object and the reveal
   * grant. Test-only. */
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
    const target = this.searchTarget
    if (target === undefined) return undefined
    return {
      query: target.query,
      matchId: target.match.id,
      matchTurn: target.match.turn,
      occurrence: target.match.occurrence,
      sourceOccurrence: target.match.sourceOccurrence,
      sourceKey: transcriptSearchSourceKey(target.match.source),
      message: target.message,
      revealGranted: this.searchRevealGranted,
    }
  }

  /** The published weak-match representative cards. Test-only. */
  searchMatchMessagesForTest(): ReadonlySet<TranscriptMessage> {
    return this.searchMatchMessages
  }

  /** Revoke the temporary search reveal (an explicit user collapse): the
   * semantic match/highlight stay current, but the target no longer forces
   * its card open until the next explicit navigation. */
  suppressSearchReveal(): void {
    if (!this.searchRevealGranted) return
    this.searchRevealGranted = false
    this.searchPresentationRevision += 1
  }

  /** Message-only convenience over {@link setTranscriptSearchTarget} for a
   * caller that resolved a card without an occurrence identity (the search
   * overlay always uses the full target). */
  revealSearchMatch(message: TranscriptMessage & { turn: number }): void {
    // A turn-less control/standalone card has no semantic turn to anchor a
    // weak-match reveal; callers with a real Fold search match pass its
    // placement-anchored occurrence identity instead.
    this.setTranscriptSearchTarget({
      query: '',
      match: {
        id: -1,
        turn: message.turn,
        occurrence: 0,
        source: { kind: 'message' },
        sourceOccurrence: 0,
      },
      message,
    })
  }

  /** The current search target's owner turn, but ONLY when collapsed Focus
   * actually HIDES that row (Focus temporary reveal). Gated on the grant: after
   * an explicit collapse the target must not force the Focus root open either.
   *
   * This is the reveal-NECESSITY authority: it resolves the collapsed Focus
   * projection itself (the same visibility rules the renderer uses), so a user
   * prompt, the final assistant, a committed answer, a compaction card, a
   * surfaced interaction, an UNQUALIFIED mid-turn notice (a post-Thought
   * visible row) or a fail-open delivered tail that is already on screen never
   * opens — or promotes — a Thought root. A proven Working `tool-jobs` Notice
   * is hidden and resolves through the Work/Thought ancestry instead. */
  searchTargetTurn(): number | undefined {
    if (!this.searchRevealGranted) return undefined
    if (!isFocusDisplayPreset(this.host.displayPreset())) return undefined
    const message = this.searchTarget?.message
    if (message === undefined) return undefined
    const turn = focusProjectionTurnOf(message)
    if (turn === undefined) return undefined
    if (!this.focusRootHidesSearchTarget(message)) return undefined
    return turn
  }

  /** Whether the COLLAPSED Focus projection hides one row (so the search target
   * needs the Focus-root reveal). Computed from the real `projectFocus`
   * collapsed output — never from "the row has a turn" — and memoized per
   * committed publication/activity/target. An UNQUALIFIED mid-turn notice, a
   * bridged command and a fail-open (disjoint) region row are already visible,
   * so they never need the root reveal; a proven Working `tool-jobs` Notice is
   * hidden with the Work/Thought and does. */
  focusRootHidesSearchTarget(message: TranscriptMessage): boolean {
    // Fast fail before projecting: a turn-less row cannot be hidden by a root.
    if (focusProjectionTurnOf(message) === undefined) return false
    const memo = this.collapsedFocusHiddenMemo
    if (memo !== undefined && memo.publication === this.host.transcriptPublicationEpoch()
      && memo.messages === this.host.messages() && memo.activities === this.host.turnActivities()
      && memo.target === message) return memo.hidden
    const blocks = projectFocus(
      this.host.messages(),
      this.host.turnActivities(),
      new Set(),
      true,
    )
    const visible = blocks.some(block => block.kind === 'message' && block.message === message)
    // A row hidden while collapsed is recoverable only if the ACTUAL expanded
    // projection can materialize it. A suppressed pending/final (or a raw
    // fail-open Work member) must stay source-only: opening the root would not
    // reveal it, so it mints no temporary reveal and no dismiss promotion.
    const recoverable = !visible && focusMaterializedMessages(this.host.messages(), this.host.turnActivities()).has(message)
    this.collapsedFocusHiddenMemo = {
      publication: this.host.transcriptPublicationEpoch(),
      messages: this.host.messages(),
      activities: this.host.turnActivities(),
      target: message,
      hidden: recoverable,
    }
    return recoverable
  }

  /** Whether the CURRENT SEARCH navigation forces this card open (its own
   * request only; the plan lease is a different request). */
  searchForcesMessageExpanded(message: TranscriptMessage): boolean {
    if (!this.searchRevealGranted || this.searchTarget?.message !== message) return false
    if (isUserMessageDisclosureCandidate(message)) {
      if (!this.searchRevealHostOwned) return false
      // The affordance latched at grant time must still be available. The
      // capability gates every kind (a surface that presents the fold in full has
      // no long-user disclosure at all), and the LATCHED KIND still decides the
      // rest: a key-based grant stops applying once the key is disabled and never
      // becomes a fullscreen click reveal later.
      const affordanceAvailable = this.userRevealAffordanceAvailable()
      if (!affordanceAvailable || !this.host.userMessageCompactsAtCurrentWidth(message)) return false
      // A prompt the master already expanded is visible; revealing it again
      // would only mint a redundant durable override on dismiss (plan §35).
      return !this.messageExpandedIgnoringSearch(message)
    }
    return this.searchNeedsMessageDisclosureReveal(message)
  }

  /** Whether the CURRENT granted match is ACTUALLY hidden by this message's own
   * disclosure, so a temporary reveal is necessary. A card the surface presents
   * in full (no operable owner), a card already expanded without the search, a
   * delivered file inside the folded limit, and a non-foldable row are all
   * already visible — search must neither expand them nor mint an owner on
   * dismiss (plan §35). */
  private searchNeedsMessageDisclosureReveal(message: TranscriptMessage): boolean {
    if (isDeliveredFilesDisclosureCandidate(message)) {
      if (!this.host.deliveredFilesMasterOwned() && !this.host.deliveredFilesEntryAvailable()) return false
      const source = this.searchTarget?.match.source
      // Only the hidden tail (index beyond the folded limit) needs a reveal; a
      // hit in the already-visible files or the assistant body does not.
      if (source?.kind !== 'assistant-deliverable') return false
      if (source.index < DELIVERED_FILES_FOLDED_LIMIT) return false
      // A tail the master already expanded needs no temporary reveal, and
      // promoting it on dismiss would mint a redundant durable override.
      return !this.messageExpandedIgnoringSearch(message)
    }
    // Thinking is Alt+T-owned, never the Ctrl+O master: its reveal necessity
    // must not depend on `messageFoldDisclosureAvailable()`. A surface without
    // an operable Thinking owner fails open, so nothing is hidden to reveal.
    if (message.kind === 'thinking') {
      return this.host.thinkingDisclosureAvailable() && !this.messageExpandedIgnoringSearch(message)
    }
    if (!isFoldableMessageDisclosure(message)) return false
    if (!this.host.messageFoldDisclosureAvailable()) return false
    return !this.messageExpandedIgnoringSearch(message)
  }

  /** The effective expansion of one foldable message with the GRANTED search
   * reveal ignored — the "is anything actually hidden?" probe. */
  private messageExpandedIgnoringSearch(message: TranscriptMessage): boolean {
    return this.host.effectiveMessageExpanded(message, this.host.expandBoundary(), this.host.userExpandBoundary(), true)
  }

  /** Whether the CURRENT SEARCH target's PTC path contains this sub-call
   * (the search request's own force; the plan inspection never reads or writes
   * this request's suppression record). */
  searchForcesSubCall(subCallId: string): boolean {
    if (!this.searchRevealGranted) return false
    if (this.searchSuppressedSubCalls.has(subCallId)) return false
    const source = this.searchTarget?.match.source
    return source?.kind === 'subcall-field' && source.subCallIds.includes(subCallId)
  }

  /** Whether the current search target is inside this Workflow run (temporary
   * reveal; never written into the run's `userOpen`). */
  searchForcesWorkflowRunOpen(runId: string): boolean {
    if (!this.searchRevealGranted) return false
    const target = this.searchTarget
    if (target === undefined || target.message.kind !== 'workflow') return false
    if (target.message.runId !== runId) return false
    const kind = target.match.source.kind
    return kind === 'workflow-run' || kind === 'workflow-phase' || kind === 'workflow-member'
  }

  /** Whether the current search target is inside this Workflow phase. */
  searchForcesWorkflowPhaseOpen(runId: string, phaseKey: string): boolean {
    if (!this.searchRevealGranted) return false
    const target = this.searchTarget
    if (target === undefined || target.message.kind !== 'workflow') return false
    if (target.message.runId !== runId) return false
    const source = target.match.source
    if (source.kind === 'workflow-phase') return source.phaseKey === phaseKey
    if (source.kind === 'workflow-member') return source.phaseKey === phaseKey
    return false
  }

  /** The phase key the current search target lives in, when its source names
   * a Workflow phase or member. */
  searchTargetPhaseKey(): string | undefined {
    const source = this.searchTarget?.match.source
    if (source?.kind === 'workflow-phase') return source.phaseKey
    if (source?.kind === 'workflow-member') return source.phaseKey
    return undefined
  }

  /** The Workflow member the current search target locates inside this card
   * (the search-only context row owner), when the source names one. */
  searchContextMember(message: Extract<TranscriptMessage, { kind: 'workflow' }>): { phaseKey: string; seq: number } | undefined {
    if (!this.searchRevealGranted) return undefined
    const target = this.searchTarget
    if (target === undefined || target.message !== message) return undefined
    const source = target.match.source
    return source.kind === 'workflow-member' ? { phaseKey: source.phaseKey, seq: source.seq } : undefined
  }

  /** The currently GRANTED search target message: undefined once an explicit
   * collapse revoked the temporary reveal (the semantic target itself stays
   * current). Every Compact forced-expansion decision reads THIS, never the
   * raw `searchTarget`, so a revoked reveal cannot keep a span open. */
  searchRevealedMessage(): TranscriptMessage | undefined {
    return this.searchRevealGranted ? this.searchTarget?.message : undefined
  }

  /**
   * Resolve BOTH current temporary requests once from the effective root scope
   * and actual materialized Work headers. The result is bounded by the two
   * supported leases, never by rows/Work spans.
   */
  buildRevealResolution(
    projectionExpanded: ReadonlySet<number>,
    materializedWorkOwners?: ReadonlySet<TranscriptMessage>,
  ): RevealResolution {
    const policy = displayPolicyFor(this.host.displayPreset())
    const disclosureAvailable = this.host.transcriptDisclosureActionAvailable()
    const workIsContainer = this.host.workIsContainerForCurrentPreset()
    const actualWorkOwners = policy.focusBehavior && workIsContainer
      ? materializedWorkOwners ?? this.host.focusMaterializedWorkOwners(projectionExpanded)
      : undefined
    const searchTarget = this.searchRevealedMessage()
    const planTarget = this.host.planRevealTarget()
    const searchPath = searchTarget === undefined
      ? undefined
      : this.revealPathForTarget(searchTarget, workIsContainer, actualWorkOwners)
    const planPath = planTarget === undefined
      ? undefined
      : this.revealPathForTarget(planTarget, workIsContainer, actualWorkOwners)
    const union: TranscriptContainerOwner[] = []
    const addOwners = (path: SearchRevealPath | undefined): void => {
      for (const owner of path ?? []) {
        if (union.some(existing => sameTranscriptContainerOwner(existing, owner))) continue
        union.push(owner)
      }
    }
    addOwners(planPath)
    addOwners(searchPath)
    const resolution: RevealResolution = {
      messages: this.host.messages(),
      publication: this.host.transcriptPublicationEpoch(),
      preset: this.host.displayPreset(),
      fullscreen: this.host.isFullscreen(),
      disclosureAvailable,
      openWorkOwners: this.host.openWorkOwners(),
      searchTarget,
      planTarget,
      materializedWorkOwners: actualWorkOwners,
      searchPath,
      planPath,
      unionPath: union.length === 0 ? undefined : union,
    }
    this.revealResolution = resolution
    return resolution
  }

  private revealPathForTarget(
    message: TranscriptMessage,
    workIsContainer: boolean,
    materializedWorkOwners: ReadonlySet<TranscriptMessage> | undefined,
  ): SearchRevealPath | undefined {
    this.host.recordSearchOwnerResolution()
    const ancestry = transcriptRevealAncestryFor(message, {
      workByMember: this.host.canonicalStructureIndex().workByMember,
      clusterByMember: this.host.canonicalStructureIndex().clusterByMember,
      workIsContainer,
      clusterIsContainer: !this.host.contextClusterDefaultExpanded(),
      ...(materializedWorkOwners === undefined ? {} : { workOwnersMaterialized: materializedWorkOwners }),
    })
    return transcriptRevealPathFor(ancestry, {
      workOpen: span => this.host.openWorkOwners().has(span.owner),
      // The cluster's live openness: a manual disclosure, the regular bulk
      // master's recent-turn expansion (never the temporary reveal itself —
      // resolving it would recurse).
      clusterOpen: cluster => this.host.expandedContextClusterOwners().has(cluster.owner)
        || this.host.regularBulkOwnsTurn(cluster.turn),
    })
  }

  /** The current two-request resolution. The projection publishes it once; an
   * explicit action with no current resolution builds it once and reuses that
   * result for every lookup in the action. */
  currentRevealResolution(): RevealResolution {
    const searchTarget = this.searchRevealedMessage()
    const planTarget = this.host.planRevealTarget()
    const current = this.revealResolution
    if (current !== undefined
      && current.messages === this.host.messages()
      && current.publication === this.host.transcriptPublicationEpoch()
      && current.preset === this.host.displayPreset()
      && current.fullscreen === (this.host.isFullscreen())
      && current.disclosureAvailable === this.host.transcriptDisclosureActionAvailable()
      && current.openWorkOwners === this.host.openWorkOwners()
      && current.searchTarget === searchTarget
      && current.planTarget === planTarget) {
      return current
    }
    const resolution = this.buildRevealResolution(this.host.focusProjectionExpandedTurns())
    this.revealResolution = resolution
    return resolution
  }

  /**
   * The user-controllable disclosure containers that currently HIDE one
   * transcript row. The search reveal and the dismissal promotion both read
   * THIS single resolution, so they can never disagree about who owns the row.
   */
  private searchRevealOwnerFor(message: TranscriptMessage): SearchRevealPath | undefined {
    const resolution = this.currentRevealResolution()
    if (message === resolution.searchTarget) return resolution.searchPath
    return this.revealPathForTarget(
      message,
      this.host.workIsContainerForCurrentPreset(),
      resolution.materializedWorkOwners,
    )
  }

  /** The CURRENT search navigation's own reveal path. */
  private searchRevealPathOwners(): SearchRevealPath | undefined {
    return this.currentRevealResolution().searchPath
  }

  /** Whether ONE request's path hides a row inside this Work span / cluster. */
  searchRevealsWork(owner: TranscriptMessage): boolean {
    return this.searchRevealPathOwners()?.some(node => node.kind === 'work' && node.owner === owner) === true
  }

  searchRevealsCluster(owner: TranscriptMessage): boolean {
    return this.searchRevealPathOwners()?.some(node => node.kind === 'context-cluster' && node.owner === owner) === true
  }

  /** The current Full target may be hidden inside a folded Work/Context card:
   * decorate that card's REAL materialized header as the card anchor, and never
   * a hidden member row. When the target's own message row is materialized the
   * message-level selection already owns the highlight. */
  decorateCurrentOwnerHeader(renderedBlocks: RenderedTranscriptBlock[], width: number): void {
    const target = this.searchTarget
    if (target === undefined || target.query === '') return
    const materialized = renderedBlocks.some(entry =>
      entry.block.kind === 'message' && entry.block.message === target.message)
    if (materialized) return
    // A Work span's members INCLUDE its nested snapshot-context cluster, so a
    // raw first-match pick would paint the OUTER Activity header even while the
    // inner collapsed cluster is the real hiding owner. Prefer the deepest
    // materialized container (the same outer→inner ancestry the reveal uses);
    // ties keep the later render order.
    let ownerIndex = -1
    let ownerDepth = -1
    renderedBlocks.forEach((entry, index) => {
      const owns = entry.block.kind === 'work' && entry.block.span.members.includes(target.message)
        || entry.block.kind === 'context-cluster' && entry.block.cluster.members.includes(target.message)
      if (!owns) return
      const depth = entry.containerPath?.length ?? 0
      if (depth >= ownerDepth) {
        ownerIndex = index
        ownerDepth = depth
      }
    })
    if (ownerIndex < 0) return
    // A target change / disclosure change must never leave the previous owner's
    // anchor painted on a different header.
    for (let index = 0; index < renderedBlocks.length; index += 1) {
      if (index === ownerIndex) continue
      const entry = renderedBlocks[index]!
      if (entry.block.kind === 'message') continue
      if (entry.searchSelection === undefined && entry.searchSelector === undefined) continue
      entry.searchSelection = undefined
      entry.searchSelector = undefined
      if (entry.mountedComponent instanceof SearchHighlightComponent) entry.mountedComponent.clear()
    }
    const owner = renderedBlocks[ownerIndex]!
    const anchor = cardAnchorForRenderedLines(owner.rendered)
    // The target row itself is hidden by the container's own disclosure: this
    // is the honest `unproven` state until an explicit reveal materializes it.
    this.recordSearchSourceNotice(target, 'unproven')
    const selector: RenderedSearchSelector = { query: target.query, sourceOccurrence: 0 }
    const selection: RenderedSearchSelection = {
      matches: [],
      selectedIndex: -1,
      selectedRow: anchor?.row,
      exact: false,
      ...(anchor === undefined
        ? {}
        : { cardAnchor: anchor, scrollRange: { startRow: anchor.row, endRow: anchor.row } }),
      sourceDisposition: 'unproven',
    }
    const mounted = owner.mountedComponent
    if (mounted instanceof SearchHighlightComponent) {
      mounted.updateSelector(selector, selection, width, owner.rendered)
    } else {
      const wrapper = new SearchHighlightComponent(owner.component, selector, selection, width, owner.rendered)
      owner.mountedComponent = wrapper
    }
    owner.searchSelector = selector
    owner.searchSelection = selection
  }

  /** Resolve rendered matches through the cache owned by the live message
   * component entry. `componentForMessage()` has already established this
   * entry before the normal search-presentation pass reaches this helper. */
  private renderedSearchMatchesFor(
    message: TranscriptMessage,
    rendered: readonly string[],
    query: string,
  ): readonly AltScreenSearchMatch[] {
    const entry = this.host.messageComponents().get(message)
    if (entry === undefined) throw new Error('rendered search requires a live message component entry')
    const index = entry.renderedSearchIndex ??= new AltScreenSearchIndex()
    const result = index.search(rendered, query)
    this.searchPresentationDiagnostics.renderedMatchLookups += 1
    if (!result.changed) this.searchPresentationDiagnostics.renderedMatchResultCacheHits += 1
    return result.matches
  }

  /** Search one mounted block, reusing the live message cache only when its
   * component identity still belongs to that exact message object. */
  private renderedViewMatchesFor(
    entry: RenderedTranscriptBlock,
    query: string,
  ): readonly AltScreenSearchMatch[] {
    if (entry.rendered.length === 0) return []
    if (entry.block.kind === 'inherited-history-fold') return []
    if (entry.block.kind === 'message') {
      const messageEntry = this.host.messageComponents().get(entry.block.message)
      if (messageEntry?.component === entry.component) {
        return this.renderedSearchMatchesFor(entry.block.message, entry.rendered, query)
      }
    }
    const index = entry.renderedViewIndex ??= new AltScreenSearchIndex()
    const result = index.search(entry.rendered, query)
    this.searchPresentationDiagnostics.renderedMatchLookups += 1
    if (!result.changed) this.searchPresentationDiagnostics.renderedMatchResultCacheHits += 1
    return result.matches
  }

  /** Rebuild the ephemeral View hits from one measured mounted batch. */
  updateRenderedViewSearchGeometry(
    renderedBlocks: readonly RenderedTranscriptBlock[],
    width: number,
    paddingRows: ReadonlyMap<number, number>,
  ): void {
    const previous = this.renderedViewSearch
    if (previous === undefined) return
    const scroll = this.host.fullscreenScroll()
    if (!this.host.isFullscreen() || scroll === undefined) {
      throw new Error('rendered View search requires the mounted fullscreen transcript')
    }

    const hits: RenderedViewSearchHit[] = []
    let transcriptRow = 0
    for (let blockIndex = 0; blockIndex < renderedBlocks.length; blockIndex += 1) {
      const entry = renderedBlocks[blockIndex]!
      const matches = this.renderedViewMatchesFor(entry, previous.query)
      entry.renderedViewMatches = matches
      const height = normalTranscriptBlockHeight(entry, blockIndex, renderedBlocks.length)
      if (height > 0) {
        for (let localMatchIndex = 0; localMatchIndex < matches.length; localMatchIndex += 1) {
          const match = matches[localMatchIndex]!
          const first = match.segments[0]
          const last = match.segments.at(-1)
          if (first === undefined || last === undefined) continue
          // Keep the fork match-key format without adding a private import from
          // the protected package; the matcher remains the geometry authority.
          hits.push({
            component: entry.component,
            blockIndex,
            localMatchIndex,
            matchKey: `${first.row}:${first.startCol}:${last.row}:${last.endCol}`,
            firstTranscriptRow: transcriptRow + first.row,
            lastTranscriptRow: transcriptRow + last.row,
          })
        }
      }
      transcriptRow += height + (paddingRows.get(blockIndex) ?? 0)
    }

    const sameSource = previous.width === width
      && previous.blocks.length === renderedBlocks.length
      && previous.blocks.every((snapshot, index) => {
        const entry = renderedBlocks[index]!
        return snapshot.component === entry.component
          && snapshot.lines.length === entry.rendered.length
          && snapshot.lines.every((line, row) => line === entry.rendered[row])
      })
    const sameHits = sameSource
      && previous.hits.length === hits.length
      && previous.hits.every((hit, index) => {
        const next = hits[index]!
        return hit.component === next.component
          && hit.blockIndex === next.blockIndex
          && hit.localMatchIndex === next.localMatchIndex
          && hit.matchKey === next.matchKey
          && hit.firstTranscriptRow === next.firstTranscriptRow
          && hit.lastTranscriptRow === next.lastTranscriptRow
      })
    let currentIndex = sameHits ? previous.currentIndex : -1
    if (hits.length > 0 && currentIndex < 0) {
      const viewportTop = scroll.scrollTop - this.host.transcriptWelcomeHeight()
      const afterTop = hits.findIndex(hit => hit.firstTranscriptRow >= viewportTop)
      currentIndex = afterTop < 0 ? 0 : afterTop
    }
    const nextState = {
      query: previous.query,
      hits,
      blocks: renderedBlocks.map(entry => ({ component: entry.component, lines: entry.rendered })),
      currentIndex,
      width,
    }
    this.renderedViewSearch = nextState
    this.currentSearchTranscriptRange = currentIndex < 0
      ? undefined
      : {
          startRow: hits[currentIndex]!.firstTranscriptRow,
          endRow: hits[currentIndex]!.lastTranscriptRow,
        }
    for (let blockIndex = 0; blockIndex < renderedBlocks.length; blockIndex += 1) {
      this.applyRenderedViewSearchSelection(renderedBlocks[blockIndex]!, blockIndex, width)
    }
  }

  private applyRenderedViewSearchSelection(
    entry: RenderedTranscriptBlock,
    blockIndex: number,
    width: number,
  ): void {
    const state = this.renderedViewSearch
    if (state === undefined) return
    const matches = entry.renderedViewMatches ?? []
    if (matches.length === 0) {
      if (entry.mountedComponent instanceof SearchHighlightComponent) entry.mountedComponent.clear()
      entry.searchSelection = undefined
      entry.searchSelector = undefined
      return
    }
    const hit = state.hits[state.currentIndex]
    const selectedIndex = hit?.blockIndex === blockIndex ? hit.localMatchIndex : -1
    const selectedMatch = selectedIndex < 0 ? undefined : matches[selectedIndex]
    const first = selectedMatch?.segments[0]
    const last = selectedMatch?.segments.at(-1)
    const selector: SearchHighlightPaintSelector = { query: state.query }
    const selection: RenderedSearchSelection = {
      matches,
      selectedIndex,
      selectedRow: undefined,
      exact: false,
      ...(first === undefined || last === undefined
        ? {}
        : { scrollRange: { startRow: first.row, endRow: last.row } }),
    }
    const mounted = entry.mountedComponent
    if (mounted instanceof SearchHighlightComponent) {
      mounted.updateSelector(selector, selection, width, entry.rendered)
    } else {
      const wrapper = new SearchHighlightComponent(entry.component, selector, selection, width, entry.rendered)
      entry.mount?.replace(wrapper)
      entry.mountedComponent = wrapper
    }
    entry.searchSelector = selector
    entry.searchSelection = selection
  }

  /** Publish (or clear) the CURRENT render epoch's Source-only notice. The
   * notice is presentation metadata for one epoch: it never feeds matching,
   * span proof or a cache key, and the query/revision guard makes a stale pass
   * unable to speak for a newer target. */
  private recordSearchSourceNotice(
    target: TranscriptSearchPresentationTarget,
    disposition: 'not-painted' | 'unproven' | undefined,
  ): void {
    if (disposition === undefined) {
      this.searchSourceNotice = undefined
      return
    }
    const snippet = this.fullSearchSourceSnippet(target)
    this.searchSourceNotice = {
      kind: disposition,
      sourceLabel: searchSourceLabel(target.match.source, target.message),
      ...(snippet === undefined ? {} : { snippet }),
      query: target.query,
      revision: this.searchPresentationRevision,
    }
  }

  /**
   * The Source-only notice for the CURRENT Full target, or `undefined`.
   *
   * Reads only current state: another scope, an exact cell proof, no current
   * target, a missing/hidden/superseded Search overlay, or a notice from an
   * older presentation epoch all return `undefined` instead of a stale fact.
   */
  currentFullSearchNotice(): FullSearchSourceNotice | undefined {
    const target = this.searchTarget
    const overlay = this.searchOverlay
    if (target === undefined || overlay === undefined || overlay.isHidden()) return undefined
    if (this.searchComponent?.getScope() !== 'full') return undefined
    if (!this.host.isOnlyVisibleOverlay(overlay)) return undefined
    const notice = this.searchSourceNotice
    if (notice === undefined) return undefined
    if (notice.query !== target.query || notice.revision !== this.searchPresentationRevision) return undefined
    return {
      kind: notice.kind,
      sourceLabel: notice.sourceLabel,
      ...(notice.snippet === undefined ? {} : { snippet: notice.snippet }),
    }
  }

  /** The current frame's non-search structural epoch. Runtime clears its
   * disposable qualification cache when this moves; ordinary search commits do
   * not move it. */
  searchQualificationEpochForRuntime(): number {
    return this.searchQualificationEpoch
  }

  currentFullNavigationQualification(): {
    readonly semanticMatchKey: string
    readonly representativeId: number
    readonly currentnessEpoch: number
    readonly verdict: 'exact' | 'auxiliary' | 'card'
    readonly groupScope: 'occurrence' | 'source-run' | 'whole-card'
  } | undefined {
    const target = this.searchTarget
    const overlay = this.searchOverlay
    if (target === undefined || overlay === undefined || overlay.isHidden()) return undefined
    if (this.searchComponent?.getScope() !== 'full' || !this.host.isOnlyVisibleOverlay(overlay)) return undefined
    const key = transcriptSearchMatchKey(target.match)
    const entry = this.host.mountedTranscriptBlocks().find(candidate =>
      candidate.block.kind === 'message' && candidate.block.message === target.message)
    const selection = entry?.searchSelection
    if (selection?.exact === true) {
      return {
        semanticMatchKey: key,
        representativeId: target.match.id,
        currentnessEpoch: this.searchPresentationRevision,
        verdict: 'exact',
        groupScope: 'occurrence',
      }
    }
    if (selection === undefined) {
      const owner = this.host.mountedTranscriptBlocks().find(candidate =>
        candidate.block.kind === 'work' && candidate.block.span.members.includes(target.message)
        || candidate.block.kind === 'context-cluster' && candidate.block.cluster.members.includes(target.message),
      )
      if (owner === undefined && entry === undefined) return undefined
    }
    const sourceNotice = this.currentFullSearchNotice()
    const visibleMatches = selection?.matches.length ?? 0
    // A not-painted card with NO rendered occurrence proves every raw hit on
    // this representative unlocatable at this frame: one card target. With
    // visible homonyms the card may still hold exact-capable occurrences, so
    // only the unresolved source run may merge.
    if (sourceNotice?.kind === 'not-painted') {
      return {
        semanticMatchKey: key,
        representativeId: target.match.id,
        currentnessEpoch: this.searchPresentationRevision,
        verdict: 'card',
        groupScope: visibleMatches === 0 ? 'whole-card' : 'source-run',
      }
    }
    const channel = this.searchExactChannelAvailable
    const exactChannel = channel !== undefined
      && channel.revision === this.searchPresentationRevision
      && channel.query === target.query
      && channel.message === target.message
      && channel.available
    const auxiliary = visibleMatches > 0
    // A card WITH a proving channel may hide exact-capable unvisited occurrences:
    // merge only this unresolved source run. Without any proving channel the
    // whole card is unlocatable and its hits collapse into one card target.
    return {
      semanticMatchKey: key,
      representativeId: target.match.id,
      currentnessEpoch: this.searchPresentationRevision,
      verdict: auxiliary ? 'auxiliary' : 'card',
      groupScope: auxiliary && exactChannel ? 'source-run' : 'whole-card',
    }
  }

  /** The optional Source-only context: ONLY a Host-owned single-text User
   * message or an EXPANDED Host Thinking body may contribute one. Every
   * Assistant Markdown (including a hidden href), Tool/Command/Workflow,
   * Plugin, Visual and Delivered source is label-only, and a collapsed or
   * mixed-content body has no raw span to project.
   */
  private fullSearchSourceSnippet(target: TranscriptSearchPresentationTarget): string | undefined {
    const source = target.match.source
    if (source.kind !== 'message') return undefined
    const message = target.message
    if (message.kind !== 'user' && message.kind !== 'thinking') return undefined
    const entry = this.host.messageComponents().get(message)
    if (entry === undefined || entry.rendererId !== undefined) return undefined
    // A COLLAPSED Host Thinking card paints only its compact preview: its raw
    // body is hidden transcript text, so it is never a snippet source. The
    // search reveal expands a Thinking target; only an explicit user collapse
    // reaches this state, and then the notice stays label-only.
    if (message.kind === 'thinking' && entry.expanded !== true) return undefined
    if (message.kind === 'user' && message.content?.some(part => part.type !== 'text') === true) return undefined
    const memo = this.searchSourceSnippetMemo
    if (memo !== undefined && memo.revision === this.searchPresentationRevision
      && memo.query === target.query && memo.message === message && memo.text === message.text) {
      return memo.snippet
    }
    const snippet = projectFullSearchSourceSnippet(target, message)
    this.searchSourceSnippetMemo = {
      revision: this.searchPresentationRevision,
      query: target.query,
      message,
      text: message.text,
      snippet,
    }
    return snippet
  }

  /** The rendered search presentation of ONE block while a search is active.
   * The current target builds PROVEN source geometry from the renderer-declared
   * regions; every other VISIBLE message block that is a semantic match card is
   * decorated WEAKLY (approximate visual hint, never semantic identity). */
  blockSearchPresentation(
    block: TranscriptRenderBlock,
    component: Component,
    rendered: readonly string[],
    renderWidth: number,
    subCallRegions: ReadonlyArray<SearchSourceRegion> | undefined,
    deliverableRegions: ReadonlyArray<SearchSourceRegion> | undefined,
  ): { selector?: RenderedSearchSelector; selection?: RenderedSearchSelection; current: boolean } {
    const target = this.searchTarget
    if (target === undefined || target.query === '' || block.kind !== 'message') return { current: false }
    const current = block.message === target.message
    // Non-current cards must be SEMANTIC match representatives: a card that
    // merely renders the query in UI chrome is never highlighted.
    if (!current && !this.searchMatchMessages.has(block.message)) return { current: false }
    const messageEntry = this.host.messageComponents().get(block.message)
    let hostThinkingBodyRange: { anchorRow: number; rowStart: number; rowEnd: number } | undefined
    if (block.message.kind === 'thinking' && messageEntry !== undefined && messageEntry.rendererId === undefined) {
      const displayText = sanitizeDisplayText(block.message.text)
      const hasBody = messageEntry.expanded ? displayText !== '' : latestLine(displayText) !== ''
      const titleRows = messageEntry.expanded
        ? new Text(color.textDim(`${iconLead('thinking', this.host.iconStyle())}Thinking`), 0, 0).render(renderWidth).length
        : 1
      hostThinkingBodyRange = hasBody
        ? {
            anchorRow: titleRows,
            rowStart: titleRows,
            rowEnd: messageEntry.expanded ? rendered.length : Math.min(rendered.length, 2),
          }
        : { anchorRow: 0, rowStart: rendered.length, rowEnd: rendered.length }
    }
    const renderedMatches = this.renderedSearchMatchesFor(block.message, rendered, target.query)
    const bodyRange = hostThinkingBodyRange
    const matches = bodyRange === undefined
      ? renderedMatches
      : renderedMatches.filter(match => match.segments.every(segment =>
          segment.row >= bodyRange.rowStart && segment.row < bodyRange.rowEnd))
    if (!current && matches.length === 0) return { current: false }
    if (current
      && matches.length === 0
      // Only a message-corpus target can be a consumed marker. A deliverable
      // path/description hit has no rendered occurrence when its folded tail is
      // collapsed but is a fully legitimate anchor target; never suppress it.
      && target.match.source.kind === 'message'
      && searchTargetRendersNoOccurrence(block.message, target.query)) {
      // The source text IS consumed by the card's own Visual rendering: this is
      // the ONE non-Assistant NOT_PAINTED evidence, and the notice must reach it
      // even though the block owns no semantic occurrence. Only the REAL card
      // anchor may be decorated; no visual row or homonym is invented.
      this.recordSearchSourceNotice(target, 'not-painted')
      this.searchExactChannelAvailable = {
        revision: this.searchPresentationRevision,
        query: target.query,
        message: block.message,
        available: false,
      }
      const anchor = cardAnchorForRenderedLines(rendered)
      const anchorSelector: RenderedSearchSelector = {
        query: target.query,
        sourceOccurrence: target.match.sourceOccurrence,
      }
      const anchorSelection: RenderedSearchSelection = {
        matches: [],
        selectedIndex: -1,
        selectedRow: anchor?.row,
        exact: false,
        ...(anchor === undefined
          ? {}
          : { cardAnchor: anchor, scrollRange: { startRow: anchor.row, endRow: anchor.row } }),
        sourceDisposition: 'not-painted',
      }
      return { selector: anchorSelector, selection: anchorSelection, current }
    }
    if (current) {
      const regions = this.searchSourceRegionsFor(
        block.message,
        rendered,
        subCallRegions,
        deliverableRegions,
        hostThinkingBodyRange,
      )
      const geometry = buildSourceGeometry(matches, rendered, regions, transcriptSearchSourceKey(target.match.source), target.query)
      // Host plain text (a pure-text User bubble or an EXPANDED Host Thinking
      // body) can prove this one source occurrence against the cells it really
      // painted. A collapsed compact bubble, a plugin renderer, mixed content
      // and a body-less Thinking card stay on the PR-A source anchor.
      const plainTextProofHost = messageEntry !== undefined
        && messageEntry.rendererId === undefined
        && (block.message.kind === 'user'
          ? block.message.content?.some(part => part.type !== 'text') !== true
            && messageEntry.component instanceof UserBubbleComponent
            && messageEntry.component.compactMarkerRow() === undefined
          : block.message.kind === 'thinking'
            && messageEntry.expanded === true
            && hostThinkingBodyRange !== undefined
            && hostThinkingBodyRange.rowStart < hostThinkingBodyRange.rowEnd
            && messageEntry.component instanceof Text)
      // A single Host-native Assistant Markdown card can prove its own painted
      // source cells through the SAME live renderer. The final component
      // identity decides ownership: a plugin renderer, a composite card
      // (multi-block / open-opaque / visual / delivered / interrupted) or a
      // stale cached instance keeps the honest source anchor and is never
      // scanned for a homonym inside one of its private children.
      const assistantProofHost = block.message.kind === 'assistant'
        && messageEntry !== undefined
        && messageEntry.rendererId === undefined
        && messageEntry.component === component
        && component instanceof AssistantMarkdownComponent
        && block.message.content === undefined
        && block.message.displayBlocks === undefined
        && block.message.interrupted !== true
        && (block.message.deliverables?.length ?? 0) === 0
        && (assistantVisualPresentation(block.message)?.publications.length ?? 0) === 0
      const selector: RenderedSearchSelector = {
        query: target.query,
        sourceOccurrence: target.match.sourceOccurrence,
        ...(target.match.normalizedSourceRange === undefined ? {} : { normalizedSourceRange: target.match.normalizedSourceRange }),
        ...(hostThinkingBodyRange === undefined && !plainTextProofHost ? {} : { suppressMatchesOnStaleGeometry: true }),
        ...(geometry === undefined ? {} : { geometry }),
      }
      let painted: readonly AltScreenSearchSegment[] | undefined
      let disposition: 'not-painted' | 'unproven' | undefined
      if (plainTextProofHost && messageEntry !== undefined
        && (block.message.kind === 'user' || block.message.kind === 'thinking')
        && target.match.source.kind === 'message' && target.match.normalizedSourceRange !== undefined) {
        const proof = preparePlainTextSourceProbe(
          block.message.text,
          target.match.normalizedSourceRange,
          target.query.trim().toLowerCase(),
        )
        if (proof !== undefined) {
          this.searchPresentationDiagnostics.plainTextProofs += 1
          if (block.message.kind === 'user' && messageEntry.component instanceof UserBubbleComponent) {
            painted = provePlainTextPaintedSegments(
              rendered,
              messageEntry.component.renderSourceProbe(proof.taggedDisplayText, renderWidth),
              proof.expectedVisibleMatch,
            )
          } else if (block.message.kind === 'thinking') {
            painted = provePlainTextPaintedSegments(
              rendered,
              expandedThinkingTextComponent(proof.taggedDisplayText, this.host.iconStyle()).render(renderWidth),
              proof.expectedVisibleMatch,
            )
          }
        }
      } else if (assistantProofHost && block.message.kind === 'assistant'
        && component instanceof AssistantMarkdownComponent
        && target.match.source.kind === 'message' && target.match.normalizedSourceRange !== undefined) {
        const proof = this.proveAssistantMarkdownSourceCells(
          block.message.text,
          target.match.normalizedSourceRange,
          target.query,
          component,
          rendered,
          renderWidth,
        )
        if (proof.kind === 'proven') painted = proof.segments
        else disposition = proof.kind
      }
      // Everything the current renderer cannot prove (tool/command/workflow/
      // plugin/composite/collapsed bodies, an ineligible source kind) is
      // honestly `unproven`, never "no visible cell".
      disposition ??= painted === undefined ? 'unproven' : undefined
      let selection = selectRenderedSearchMatch(matches, selector)
      if (painted !== undefined) {
        selection = {
          ...selection,
          exact: true,
          selectedIndex: -1,
          exactPaintedSegments: painted,
          selectedRow: painted[0]!.row,
        }
      }
      // The Source-only notice belongs to the FINAL selection, not to one proof
      // channel: a direct-field region (Workflow run/phase/member, Tool,
      // Command, deliverable) can be exact through `buildSourceGeometry()` even
      // though the dedicated User/Thinking/Assistant channel produced nothing.
      // Record it only when the committed selection is genuinely non-exact.
      this.recordSearchSourceNotice(target, selection.exact ? undefined : disposition)
      const targetSourceKey = transcriptSearchSourceKey(target.match.source)
      // A proving channel is CARD-WIDE: the card may hold an exact-capable
      // occurrence from a DIFFERENT source (an inline phase status beside a
      // hidden summary-phase status), so whole-card merging is only safe when no
      // source on this card can ever prove a cell at this size.
      const provingRegion = regions.some(region => {
        if (region.enumerable === false || region.sourceText === undefined) return false
        const regionGeometry = buildSourceGeometry(matches, rendered, [region], region.sourceKey, target.query)
        return (regionGeometry?.occurrences.length ?? 0) > 0
      })
      const proofHostAvailable = target.match.source.kind === 'message'
        && target.match.normalizedSourceRange !== undefined
        && (block.message.kind === 'user' || block.message.kind === 'thinking' ? plainTextProofHost : assistantProofHost)
      this.searchExactChannelAvailable = {
        revision: this.searchPresentationRevision,
        query: target.query,
        message: block.message,
        available: painted !== undefined || provingRegion || proofHostAvailable,
      }
      const scrollRange = selectRenderedSearchScrollRange(matches, selection, selector, regions)
      const cardAnchor = selection.exact ? undefined : cardAnchorForRenderedLines(rendered)
      const scopedMatches = targetSourceKey === 'message'
        // A message target's scroll hint must stay inside its own body: a
        // delivered-files tail, PTC sub-call or other declared field region is a
        // DIFFERENT semantic source and must never become the candidate pool.
        ? matches.filter(match => !regions.some(region =>
            region.sourceKey !== 'message' && searchMatchInsideRegion(match, region)))
        : matches.filter(match => regions.some(region =>
            region.sourceKey === targetSourceKey && searchMatchInsideRegion(match, region)))
      const auxiliaryMatches = disposition === 'not-painted' ? [] : scopedMatches
      // A card with no authorized region for this source (e.g. a Tool result
      // body) still has REAL visible words: a POSITION-ONLY body region is the
      // authorized scroll hint, never header or status-count chrome. The
      // not-painted path never borrows a homonym this way.
      // Never fall back to the whole-card match set: for a message target that
      // would re-admit a delivered tail / sub-call word the scoped pool above
      // deliberately excluded. An empty scoped pool means no scroll hint.
      const scrollCandidates = auxiliaryMatches
      // The base range is the first eligible body candidate; geometry later
      // prefers a candidate already visible and unoccluded. This is a viewport
      // hint only, never source proof.
      const scrollCandidate = scrollCandidates[0]
      const visibleWordRange = selection.exact || scrollCandidate === undefined
        ? undefined
        : (() => {
            const first = scrollCandidate.segments[0]
            const last = scrollCandidate.segments.at(-1)
            return first === undefined || last === undefined
              ? undefined
              : { startRow: first.row, endRow: last.row }
          })()
      const candidateSegments = selection.exact || scrollCandidates.length === 0
        ? undefined
        : scrollCandidates.flatMap(match => match.segments)
      const targetRange = visibleWordRange ?? scrollRange ?? (cardAnchor === undefined
        ? undefined
        : { startRow: cardAnchor.row, endRow: cardAnchor.row })
      const committedSelection: RenderedSearchSelection = {
        ...selection,
        ...(candidateSegments === undefined ? {} : { candidateSegments }),
        ...(selection.exact
          ? {}
          : { selectedRow: targetRange?.startRow ?? selection.selectedRow }),
        ...(targetRange === undefined ? {} : { scrollRange: targetRange }),
        ...(cardAnchor === undefined ? {} : { cardAnchor }),
      }
      return {
        selector,
        selection: selection.exact || disposition === undefined
          ? committedSelection
          : { ...committedSelection, sourceDisposition: disposition },
        current,
      }
    }
    const selector: RenderedSearchSelector = {
      query: target.query,
      sourceOccurrence: 0,
      weakOnly: true,
      ...(hostThinkingBodyRange === undefined ? {} : { suppressMatchesOnStaleGeometry: true }),
    }
    return { selector, selection: selectRenderedSearchMatch(matches, selector), current }
  }

  /**
   * Prove ONE current Assistant Markdown semantic range against the cells the
   * CURRENT Host card really painted. A failed proof is classified, not
   * discarded: `not-painted` is F1's own evidence that the source has no
   * visible cell, every other rejection is `unproven`.
   *
   * The semantic source range is normalized/lowercase; the card paints
   * `sanitizeDisplayText(message.text)`. The projection is accepted only when
   * the raw range survives lowercasing, the query still describes THIS range,
   * and the per-part sanitized projection is additive over the whole source
   * (so a control sequence or sanitized-away codepoint is never guessed onto a
   * visible homonym). The F1 proof then answers for the card's own Markdown,
   * and its card-relative segments are re-read from the current `rendered`
   * rows: only cells that reproduce exactly `safeHit` in order are accepted.
   */
  private proveAssistantMarkdownSourceCells(
    messageText: string,
    normalizedSourceRange: { readonly start: number; readonly end: number },
    query: string,
    component: AssistantMarkdownComponent,
    rendered: readonly string[],
    renderWidth: number,
  ): AssistantMarkdownSourceProof {
    const normalizedQuery = query.trim().toLowerCase()
    if (normalizedQuery === '') return { kind: 'unproven' }
    const rawRange = rawSourceRangeForNormalizedMatch(messageText, normalizedSourceRange)
    if (rawRange === undefined) return { kind: 'unproven' }
    // The range must still describe the CURRENT query over the CURRENT source:
    // an offset from an older query is not evidence for this one.
    if (messageText.toLowerCase().slice(normalizedSourceRange.start, normalizedSourceRange.end) !== normalizedQuery) {
      return { kind: 'unproven' }
    }
    const rawBefore = messageText.slice(0, rawRange.start)
    const rawHit = messageText.slice(rawRange.start, rawRange.end)
    const rawAfter = messageText.slice(rawRange.end)
    const safeBefore = sanitizeDisplayText(rawBefore)
    const safeHit = sanitizeDisplayText(rawHit)
    const safeAfter = sanitizeDisplayText(rawAfter)
    // A per-part projection that does not reassemble the whole painted source
    // (raw control sequences, CRLF/Tab state, removed escape spans) is not a
    // local range in the sanitized component source.
    if (safeHit === '' || safeBefore + safeHit + safeAfter !== sanitizeDisplayText(messageText)) {
      return { kind: 'unproven' }
    }
    this.searchPresentationDiagnostics.markdownProofs += 1
    const proof = component.proveSourceSpan(
      { start: safeBefore.length, end: safeBefore.length + safeHit.length },
      renderWidth,
    )
    // NOT_PAINTED (a hidden link destination / markup delimiter) is real
    // evidence that the source HAS no visible cell; UNPROVEN (reflow, rewritten
    // glyph, ambiguous token origin) is only an absent position proof. Both
    // keep the source anchor.
    if (proof.kind === 'NOT_PAINTED') return { kind: 'not-painted' }
    if (proof.kind !== 'PROVEN') return { kind: 'unproven' }
    // The proof speaks for the render epoch it measured; the mounted rows are
    // that same epoch. Every segment must sit inside a real row, stay ordered
    // and reproduce the projected source text from the ACTUAL cells. The
    // component's bullet/indent offset means a segment can never begin in the
    // bullet band, and a wrongly shifted one would not recover `safeHit`.
    let previousRow = -1
    let previousEndCol = -1
    const collected: string[] = []
    for (const segment of proof.segments) {
      const line = rendered[segment.row]
      if (line === undefined) return { kind: 'unproven' }
      const lineWidth = visibleWidth(line)
      if (segment.row < previousRow) return { kind: 'unproven' }
      if (segment.row === previousRow && segment.startCol < previousEndCol) return { kind: 'unproven' }
      if (segment.startCol < 0 || segment.endCol <= segment.startCol || segment.endCol > lineWidth) return { kind: 'unproven' }
      collected.push(stripTerminalSequences(sliceByColumn(line, segment.startCol, segment.endCol - segment.startCol, true)))
      previousRow = segment.row
      previousEndCol = segment.endCol
    }
    if (collected.join('') !== safeHit) return { kind: 'unproven' }
    return { kind: 'proven', segments: proof.segments }
  }

  /** The proven source regions of one rendered card: renderer-recorded absolute
   * regions, offset-adjusted PTC sub-call regions, deliverable field regions,
   * and (for message-kind cards) the whole card as the `message` source region. */
  private searchSourceRegionsFor(
    message: TranscriptMessage,
    renderedLines: readonly string[],
    subCallRegions: ReadonlyArray<SearchSourceRegion> | undefined,
    deliverableRegions: ReadonlyArray<SearchSourceRegion> | undefined,
    thinkingBodyRange: { anchorRow: number; rowStart: number; rowEnd: number } | undefined,
  ): SearchSourceRegion[] {
    const renderedLength = renderedLines.length
    const regions: SearchSourceRegion[] = []
    if (subCallRegions !== undefined) regions.push(...subCallRegions)
    const cardRegions = this.host.searchSourceRegionsByMessage(message)
    if (cardRegions !== undefined) regions.push(...cardRegions)
    if (deliverableRegions !== undefined) regions.push(...deliverableRegions)
    // Message-kind cards include UI chrome or transformed content, so their
    // message source stays position-only. Host Thinking starts below its title
    // when a body row is present; plugin-owned and body-less cards anchor at top.
    if (message.kind !== 'tool' && message.kind !== 'workflow') {
      if (message.kind === 'thinking' && thinkingBodyRange !== undefined) {
        regions.push({ sourceKey: 'message', ...thinkingBodyRange, enumerable: false })
      } else {
        regions.push({ sourceKey: 'message', anchorRow: 0, rowStart: 0, rowEnd: renderedLength, enumerable: false })
      }
    }
    // A Tool card's result BODY has no exact channel, but it is still a real
    // visible surface: a position-only body region (row 0 is the header) lets
    // the viewport preference land on a body word without claiming proof or
    // borrowing header/status chrome.
    if (message.kind === 'tool' && renderedLength > 1) {
      // The shell command row is CALL presentation, not the result body: a
      // terminal/local-shell card paints `$ command` (or `PS> command`) at row 1,
      // so its result body starts at row 2. This is a position-only hint, never
      // an exact channel; the structural predicate avoids mistaking a result
      // line that merely STARTS with `$ ` for the call row.
      const commandRow = isLocalShellCard(message) || terminalCommand(message.name, message.args) !== ''
      const rowStart = commandRow ? 2 : 1
      // PTC sub-call rows belong to their own cards/sources, not to the root
      // result body: clamp the position-only hint before the first sub-call.
      const subCallStart = subCallRegions?.reduce((min, region) => Math.min(min, region.rowStart), Number.POSITIVE_INFINITY)
        ?? Number.POSITIVE_INFINITY
      const rowEnd = Math.min(renderedLength, subCallStart)
      if (rowEnd > rowStart) {
        regions.push({
          sourceKey: transcriptSearchSourceKey({ kind: 'tool-field', field: 'result' }),
          anchorRow: 0,
          rowStart,
          rowEnd,
          enumerable: false,
        })
      }
    }
    return regions
  }

  /** Resolve the CURRENT target's search range against the live viewport. An
   * auxiliary target carries every eligible visible candidate; prefer one the
   * user can already see and that the Search overlay does not cover, then fall
   * back to distance from the viewport centre. Exact/card-anchor targets keep
   * their proven or anchor geometry unchanged. */
  resolveCurrentSearchGeometry(
    selection: RenderedSearchSelection,
    blockContentRow: number,
  ): { range: RenderedSearchScrollRange; segments: readonly PaintedTargetSegment[] | undefined } | undefined {
    const fallback = selection.scrollRange
    const candidates = selection.candidateSegments ?? []
    if (fallback === undefined && candidates.length === 0) return undefined
    let chosen: AltScreenSearchSegment | undefined = candidates[0]
    const scroll = this.host.fullscreenScroll()
    const overlay = this.searchOverlayRect()
    const viewport = scroll === undefined ? undefined : this.host.fullscreenScreen()?.getPaintedBox(scroll)
    if (candidates.length > 0 && scroll !== undefined && viewport !== undefined) {
      const welcome = this.host.transcriptWelcomeHeight()
      const picked = selectReadableSearchCandidate({
        viewport,
        ...(overlay === undefined ? {} : { overlay }),
        scrollTop: scroll.scrollTop,
        candidates: candidates.map(segment => ({
          documentRow: welcome + blockContentRow + segment.row,
          startCol: segment.startCol,
          endCol: segment.endCol,
        })),
      })
      if (picked !== undefined) {
        chosen = {
          row: picked.documentRow - welcome - blockContentRow,
          startCol: picked.startCol,
          endCol: picked.endCol,
        }
      }
    }
    const startRow = blockContentRow + (chosen?.row ?? fallback!.startRow)
    const endRow = blockContentRow + (chosen?.row ?? fallback!.endRow)
    const segments = chosen === undefined
      ? paintedSegmentsForSelection(selection, blockContentRow)
      : [{ documentRow: blockContentRow + chosen.row, startCol: chosen.startCol, endCol: chosen.endCol }]
    return { range: { startRow, endRow }, segments }
  }

  /** Retire the current-epoch search target geometry (range, proven cells and
   * Source-only notice) as ONE fact: every seam that loses the target must use
   * this so a stale cell/notice can never scroll or paint for a newer state. */
  private clearCurrentSearchTargetGeometry(): void {
    this.currentSearchTranscriptRange = undefined
    this.currentSearchPaintedSegments = undefined
    this.searchSourceNotice = undefined
    this.searchExactChannelAvailable = undefined
    this.searchSourceSnippetMemo = undefined
  }

  /** The real overlay rectangle in the SAME 0-based screen units as
   * `TuiAltScreen.getPaintedBox`. Undefined while the box is hidden or was
   * never painted. */
  private searchOverlayRect(): PhysicalRect | undefined {
    const overlay = this.searchOverlay
    if (overlay === undefined || overlay.isHidden()) return undefined
    const bounds = overlay.getBounds()
    if (bounds === undefined || bounds.width <= 0 || bounds.height <= 0) return undefined
    return { x: bounds.col, y: bounds.row, width: bounds.width, height: bounds.height }
  }

  /** Reveal the fullscreen transcript viewport on the current search range.
   * Reuses the geometry the last rebuild/remeasure already measured (an
   * ordinary search jump must NOT re-render the whole mounted view). When the
   * Search overlay and the ScrollView have both really painted, the jump is
   * solved against those TWO rectangles so a target behind the box is moved out
   * from under it; otherwise the historical "already visible or one third down"
   * placement stays in force. Regular mode has no app-owned ScrollView — its
   * materialized window is the contract. */
  scrollToSearchTarget(): void {
    const scroll = this.host.fullscreenScroll()
    const searchRange = this.currentSearchTranscriptRange
    if (scroll === undefined || searchRange === undefined) return
    const viewportHeight = scroll.viewportHeight
    scroll.updateLayout(this.host.transcriptContentHeight(), viewportHeight, () => this.host.requestRender())
    if (viewportHeight <= 0) return

    const before = scroll.scrollTop
    const welcomeHeight = this.host.transcriptWelcomeHeight()
    const viewport = this.host.fullscreenScreen()?.getPaintedBox(scroll)
    const overlay = this.searchOverlayRect()
    if (viewport !== undefined && overlay !== undefined) {
      const choice = chooseSearchViewportTop({
        viewport,
        overlay,
        currentScrollTop: before,
        maxScrollTop: Math.max(0, this.host.transcriptContentHeight() - viewportHeight),
        targetRows: { start: welcomeHeight + searchRange.startRow, end: welcomeHeight + searchRange.endRow },
        segments: this.currentSearchPaintedSegments ?? [],
      })
      if (choice.scrollTop !== before) scroll.scrollTo(choice.scrollTop, { disableFollow: true })
    } else {
      const targetStart = welcomeHeight + searchRange.startRow
      const targetEnd = welcomeHeight + searchRange.endRow
      const visibleBottom = before + viewportHeight - 1
      if (!(targetStart >= before && targetEnd <= visibleBottom)) {
        scroll.scrollTo(Math.max(0, targetStart - Math.floor(viewportHeight / 3)), { disableFollow: true })
      }
    }
    // The box that painted this jump may have been a frame old (the Source-only
    // notice can change the box height), so one correction is allowed on the
    // next REAL frame; it re-solves with those boxes and never recurses.
    this.registerSearchOcclusionCorrection()
  }

  /** Record the ONE post-paint correction allowed for the current navigation.
   * Only an explicit navigation (or a resize) reaches here; a passive
   * projection/stream/scroll repaint never does. */
  registerSearchOcclusionCorrection(): void {
    if (this.currentSearchTranscriptRange === undefined) return
    const overlay = this.searchOverlay
    const screen = this.host.fullscreenScreen()
    const component = this.searchComponent
    if (overlay === undefined || screen === undefined || component === undefined) return
    const scope = component.getScope()
    const query = scope === 'full' ? this.searchTarget?.query : this.renderedViewSearch?.query
    if (query === undefined) return
    this.pendingSearchOcclusionCorrection = {
      screen,
      overlay,
      scope,
      query,
      presentationRevision: this.searchPresentationRevision,
      viewIndex: this.renderedViewSearch?.currentIndex ?? -1,
      columns: this.host.terminalColumns(),
      termRows: this.host.terminalRows(),
    }
  }

  /** Consume the pending correction against the frame that just painted: only
   * the same screen/overlay/scope/query/selection epoch may move the viewport,
   * and at most once. A mismatch only retires the eligibility. */
  applyPendingSearchOcclusionCorrection(): boolean {
    const pending = this.pendingSearchOcclusionCorrection
    if (pending === undefined) return false
    this.pendingSearchOcclusionCorrection = undefined
    if (this.host.fullscreenScreen() !== pending.screen
      || this.searchOverlay !== pending.overlay
      || this.searchComponent?.getScope() !== pending.scope
      || pending.overlay.isHidden()
      || this.host.terminalColumns() !== pending.columns
      || this.host.terminalRows() !== pending.termRows
      || !this.host.isOnlyVisibleOverlay(pending.overlay)
      || this.searchPresentationRevision !== pending.presentationRevision
      || (this.renderedViewSearch?.currentIndex ?? -1) !== pending.viewIndex) return false
    const query = pending.scope === 'full' ? this.searchTarget?.query : this.renderedViewSearch?.query
    if (query !== pending.query) return false
    const scroll = this.host.fullscreenScroll()
    const searchRange = this.currentSearchTranscriptRange
    const viewport = scroll === undefined ? undefined : pending.screen.getPaintedBox(scroll)
    const overlay = this.searchOverlayRect()
    if (scroll === undefined || searchRange === undefined || viewport === undefined || overlay === undefined) return false
    if (scroll.viewportHeight <= 0) return false
    const before = scroll.scrollTop
    const welcomeHeight = this.host.transcriptWelcomeHeight()
    const choice = chooseSearchViewportTop({
      viewport,
      overlay,
      currentScrollTop: before,
      maxScrollTop: Math.max(0, this.host.transcriptContentHeight() - scroll.viewportHeight),
      targetRows: { start: welcomeHeight + searchRange.startRow, end: welcomeHeight + searchRange.endRow },
      segments: this.currentSearchPaintedSegments ?? [],
    })
    if (choice.scrollTop === before) return false
    this.searchPresentationDiagnostics.occlusionCorrections += 1
    scroll.scrollTo(choice.scrollTop, { disableFollow: true })
    return true
  }

  /** Whether the passthrough transcript-search overlay ACTUALLY covers one
   *  screen cell in its last rendered frame. The search box is the ONE modal
   *  that lets background pointer gestures through, so a fullscreen `‹ back`
   *  click must obey its real hit instead of piercing a box drawn over the
   *  navigation cells (viewer UX plan §6.2). */
  searchOverlayCoversCell(x: number, y: number): boolean {
    const overlay = this.searchOverlay
    if (overlay === undefined || overlay.isHidden()) return false
    const bounds = overlay.getBounds()
    if (bounds === undefined || bounds.width <= 0 || bounds.height <= 0) return false
    return y >= bounds.row && y < bounds.row + bounds.height
      && x >= bounds.col && x < bounds.col + bounds.width
  }

  /**
   * Whether the CURRENT search reveal's latched affordance is still usable.
   * Separate from {@link userDisclosureAffordanceAvailable} because the grant
   * kind matters: a `key` grant must not silently become a fullscreen click
   * reveal after the key is disabled.
   */
  private userRevealAffordanceAvailable(): boolean {
    if (!this.host.messageFoldDisclosureAvailable()) return false
    if (this.searchRevealAffordance === 'fullscreen') {
      return this.host.isFullscreen() || this.host.toggleExpandKeyAvailable()
    }
    if (this.searchRevealAffordance === 'key') {
      return this.host.toggleExpandKeyAvailable()
    }
    return false
  }
}
