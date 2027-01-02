/**
 * Transcript viewport anchoring and live Focus-height bookkeeping migrated out
 * of the TuiApp facade (Phase 2B). The controller owns the fullscreen Focus
 * height floors and all viewport passes that re-measure the mounted batch and
 * restore a semantic row identity; it reads the TuiApp composition state
 * through a narrow host seam.
 * @module @xmoon76/dsh-pi-tui/tui/surface/transcript/viewport-anchor
 */

import type { ScrollView } from '@xmoon76/pi-tui'
import { isFocusDisplayPreset, type DisplayPreset } from '../../../domain/display/preset.ts'
import type { TranscriptMessage, TurnActivity } from '../../../transcript.ts'
import type { TranscriptWindowState } from '../../../domain/transcript/window.ts'
import type { TranscriptInheritedHistoryFacts } from '../../../app/surface/display-seam.ts'
import { FOCUS_ANCHOR_TOP_PADDING } from '../../app/transcript-format.ts'
import { focusLiveTurnOf, normalTranscriptBlockHeight, viewportAnchorIdentity } from '../../app/search-reveal-helpers.ts'
import type { TranscriptContainerOwner } from '../../transcript/container-owner.ts'
import type {
  FocusLiveHeightState,
  FullscreenRowEntry,
  RenderedTranscriptBlock,
  TranscriptViewportAnchor,
  TranscriptViewportAnchorEdge,
  TranscriptViewportAnchorPoint,
} from '../../app/types.ts'

/** The narrow composition seam the TuiApp facade supplies to the viewport
 * controller. Projection row updates and fullscreen scroll ownership remain
 * in TuiApp; the controller owns only the viewport math and Focus live-height
 * floors. */
export interface TranscriptViewportAnchorHost {
  fullscreenScroll(): ScrollView | undefined
  terminalColumns(): number
  welcomeHeight(): number
  refreshMessageRows(): void
  renderedTranscriptContentHeight(width: number): number
  requestRender(): void
  messageRows(): ReadonlyArray<FullscreenRowEntry>
  focusExpandedTurns(): ReadonlySet<number>
  searchTargetTurn(): number | undefined
  planInspectionTurn(): number | undefined
  displayPreset(): DisplayPreset
  isFullscreen(): boolean
  transcriptWindow(): (TranscriptWindowState & {
    firstTurn?: number
    lastTurn?: number
    hasOlder?: boolean
    hasNewer?: boolean
  }) | undefined
  rawTranscriptMessages(): readonly TranscriptMessage[]
  inheritedHistoryFacts(): TranscriptInheritedHistoryFacts | undefined
  isInheritedHistoryFoldedActive(): boolean
}

/**
 * Viewport anchor and Focus live-height controller for the transcript surface.
 */
export class TranscriptViewportAnchorController {
  private readonly host: TranscriptViewportAnchorHost
  private readonly focusLiveHeightStates = new Map<number, FocusLiveHeightState>()
  private readonly focusLivePaddingRows = new Map<number, number>()

  constructor(host: TranscriptViewportAnchorHost) {
    this.host = host
  }

  /** Whether the current render still owns a fullscreen Focus presentation
   * epoch. Leaving history keeps the existing floor active; explicit lifecycle
   * and structural boundaries release it. */
  focusLivePaddingEnabled(): boolean {
    const enabled = isFocusDisplayPreset(this.host.displayPreset())
      && this.host.isFullscreen()
      && this.host.fullscreenScroll() !== undefined
    if (!enabled) this.clearFocusLiveHeightState()
    return enabled
  }

  /** The inert padding rows currently published for the mounted Focus turns. */
  focusLivePaddingRowsMap(): ReadonlyMap<number, number> {
    return this.focusLivePaddingRows
  }

  /** The currently measured padding for one projected block index. */
  focusLivePaddingForBlock(index: number): number {
    return this.focusLivePaddingRows.get(index) ?? 0
  }

  /** Drop presentation floors and their measured padding. */
  clearFocusLiveHeightState(): void {
    this.focusLiveHeightStates.clear()
    this.focusLivePaddingRows.clear()
  }

  /** Measure the current normal turn spans and update their running high-water
   * floors. Padding is kept in separate inert row entries after the existing
   * turn-boundary Spacer, so semantic block heights and click ownership stay
   * unchanged. */
  focusLivePaddingFor(
    renderedBlocks: readonly RenderedTranscriptBlock[],
    projectionExpanded: ReadonlySet<number>,
    width: number,
  ): ReadonlyMap<number, number> {
    this.focusLivePaddingRows.clear()
    const scroll = this.host.fullscreenScroll()
    if (!this.focusLivePaddingEnabled() || scroll === undefined) return this.focusLivePaddingRows

    const heights = renderedBlocks.map((entry, index) => normalTranscriptBlockHeight(entry, index, renderedBlocks.length))
    const groups = new Map<number, { activity?: TurnActivity; indices: number[] }>()
    for (let index = 0; index < renderedBlocks.length; index += 1) {
      const turn = focusLiveTurnOf(renderedBlocks[index]!.block)
      if (turn === undefined) continue
      let group = groups.get(turn)
      if (group === undefined) {
        group = { indices: [] }
        groups.set(turn, group)
      }
      group.indices.push(index)
      const block = renderedBlocks[index]!.block
      if (block.kind === 'activity') group.activity = block.activity
    }

    for (const turn of this.focusLiveHeightStates.keys()) {
      if (!groups.has(turn)) this.focusLiveHeightStates.delete(turn)
    }
    for (const [turn, group] of groups) {
      const activity = group.activity
      if (activity === undefined || activity.completed) {
        this.focusLiveHeightStates.delete(turn)
        continue
      }
      const normalHeight = group.indices.reduce((sum, index) => sum + heights[index]!, 0)
      const expanded = projectionExpanded.has(turn)
      const previous = this.focusLiveHeightStates.get(turn)
      const incompatible = previous !== undefined
        && (previous.activity !== activity || previous.expanded !== expanded || previous.width !== width)
      if (incompatible) {
        // A structural presentation change releases the old floor; the
        // current running geometry becomes the new epoch baseline.
        this.focusLiveHeightStates.delete(turn)
      }
      let state = this.focusLiveHeightStates.get(turn)
      if (state === undefined) {
        // A running Focus turn always establishes a baseline in the active
        // fullscreen presentation, including while the user browses history.
        // The baseline adds no padding until later live growth is observed.
        state = { activity, expanded, width, height: normalHeight }
        this.focusLiveHeightStates.set(turn, state)
      } else if (normalHeight > state.height) {
        state.height = normalHeight
      }
      const padding = state.height - normalHeight
      if (padding <= 0) continue
      for (let index = group.indices.length - 1; index >= 0; index -= 1) {
        const blockIndex = group.indices[index]!
        if (heights[blockIndex]! > 0) {
          this.focusLivePaddingRows.set(blockIndex, padding)
          break
        }
      }
    }
    return this.focusLivePaddingRows
  }

  /** Whether the beginning of the current window is visible on the regular
   * surface (a local-shell placement guard). */
  beginningAnchorVisibleInCurrentWindow(): boolean {
    if (this.host.transcriptWindow()?.hasOlder !== true) return true
    if (this.host.isInheritedHistoryFoldedActive()
      && this.host.rawTranscriptMessages().some(message =>
        message.kind !== 'summary' && this.host.inheritedHistoryFacts()!.inheritedMessages.has(message))) {
      return true
    }
    return false
  }

  /** The topmost EXPANDED Focus root whose Thought block intersects the
   * fullscreen viewport — Collapse All's anchor candidate (plan §19: keep
   * context near a visible Thought; no visible root → the viewport stays
   * put and only clamps). */
  topmostVisibleExpandedFocusTurn(): number | undefined {
    const scroll = this.host.fullscreenScroll()
    if (scroll === undefined) return undefined
    const welcomeHeight = this.host.welcomeHeight()
    const top = scroll.scrollTop - welcomeHeight
    const bottom = top + scroll.viewportHeight
    const searchTurn = this.host.searchTargetTurn()
    const planTurn = this.host.planInspectionTurn()
    const expandedTurns = this.host.focusExpandedTurns()
    let row = 0
    for (const entry of this.host.messageRows()) {
      if (entry.activity !== undefined && (expandedTurns.has(entry.activity.turn)
        || entry.activity.turn === searchTurn
        || entry.activity.turn === planTurn)) {
        if (row < bottom && row + entry.height > top) return entry.activity.turn
      }
      row += entry.height
    }
    return undefined
  }

  /** The fullscreen FOLLOW-END viewport pass (plan 2026-08-25 §13): re-measure
   * the row map, feed the layout the NEW projected content height (a stale
   * height would clamp the scroll), then scroll to the end and keep
   * following — the view for LIVE output only. Callers decide the intent;
   * the method never assumes "expand ⇒ follow". */
  applyFullscreenFollowEndViewport(): void {
    const scroll = this.host.fullscreenScroll()
    if (scroll === undefined) return
    this.host.refreshMessageRows()
    const width = this.host.terminalColumns()
    const contentHeight = this.host.renderedTranscriptContentHeight(width)
    const viewportHeight = scroll.viewportHeight
    scroll.updateLayout(contentHeight, viewportHeight, () => this.host.requestRender())
    scroll.scrollToEnd()
  }

  /** The fullscreen PRESERVE viewport pass (plan 2026-08-25 §11): re-measure,
   * update the layout, then RESTORE the pre-mutation scrollTop (normal
   * clamp against the new content height) with follow-end disabled — the
   * historical-browsing default. Never scrolls to the end and never anchors
   * a header; `scrollTo(…, { disableFollow: true })` is the SAME primitive
   * the collapse anchor and manual scrolling already use, so no vendored
   * ScrollView change is needed (plan §22). */
  applyFullscreenPreserveViewport(previousScrollTop: number): void {
    const scroll = this.host.fullscreenScroll()
    if (scroll === undefined) return
    this.host.refreshMessageRows()
    const width = this.host.terminalColumns()
    const contentHeight = this.host.renderedTranscriptContentHeight(width)
    const viewportHeight = scroll.viewportHeight
    scroll.updateLayout(contentHeight, viewportHeight, () => this.host.requestRender())
    scroll.scrollTo(previousScrollTop, { disableFollow: true })
  }

  /** The fullscreen ANCHOR viewport pass (plan §8.7/§18): re-measure,
   * update the layout, then anchor the given turn's Thought header
   * `FOCUS_ANCHOR_TOP_PADDING` rows below the viewport top (one row of
   * previous context stays visible) with follow-end disabled — the same
   * behavior for header clicks, blank-row clicks and Ctrl+O Collapse All.
   * `turn === undefined` keeps the current position (the layout is still
   * updated and clamped against the shrunken content). Named for WHAT it
   * does (anchor a Thought turn), not the collapse direction (plan
   * 2026-08-25 §13). */
  applyFullscreenFocusTurnAnchor(turn: number | undefined): void {
    const scroll = this.host.fullscreenScroll()
    if (scroll === undefined) return
    this.host.refreshMessageRows()
    const width = this.host.terminalColumns()
    const contentHeight = this.host.renderedTranscriptContentHeight(width)
    const viewportHeight = scroll.viewportHeight
    scroll.updateLayout(contentHeight, viewportHeight, () => this.host.requestRender())
    if (turn === undefined) return
    const transcriptRow = this.focusTurnTranscriptRow(turn)
    if (transcriptRow === undefined) return
    const welcomeHeight = this.host.welcomeHeight()
    scroll.scrollTo(
      welcomeHeight + transcriptRow - FOCUS_ANCHOR_TOP_PADDING,
      { disableFollow: true },
    )
  }

  /** Anchor one Work/cluster header `FOCUS_ANCHOR_TOP_PADDING` rows below the
   * viewport top with follow-end disabled, after re-measuring the shrunken
   * content. `undefined` keeps the current position (the layout is still
   * clamped) — never a raw scrollTop delta (plan §37/R22). */
  applyFullscreenContainerAnchor(owner: TranscriptContainerOwner): void {
    const scroll = this.host.fullscreenScroll()
    if (scroll === undefined) return
    this.host.refreshMessageRows()
    const width = this.host.terminalColumns()
    const contentHeight = this.host.renderedTranscriptContentHeight(width)
    const viewportHeight = scroll.viewportHeight
    scroll.updateLayout(contentHeight, viewportHeight, () => this.host.requestRender())
    const row = this.transcriptContainerRow(owner)
    if (row === undefined) return
    const welcomeHeight = this.host.welcomeHeight()
    scroll.scrollTo(welcomeHeight + row - FOCUS_ANCHOR_TOP_PADDING, { disableFollow: true })
  }

  /** Capture the rendered top and bottom transcript rows before replacing a
   * virtual window. The row identity plus intra-row offset lets the caller
   * preserve a real visual position even when neighboring messages have very
   * different wrapped heights. Compact Work / Context-cluster rows are
   * identified by their stable owner message, so toggling the disclosure that
   * owns the anchored row never loses the semantic position. */
  captureTranscriptViewportAnchor(): TranscriptViewportAnchor | undefined {
    const scroll = this.host.fullscreenScroll()
    if (scroll === undefined || scroll.viewportHeight <= 0) return undefined
    this.host.refreshMessageRows()
    const welcomeHeight = this.host.welcomeHeight()
    const pointAt = (fromTop: boolean): TranscriptViewportAnchorPoint | undefined => {
      const occurrences = new Map<string, number>()
      const viewportTop = scroll.scrollTop
      const viewportBottom = viewportTop + scroll.viewportHeight - 1
      let rowTop = welcomeHeight
      let candidate: TranscriptViewportAnchorPoint | undefined
      for (const entry of this.host.messageRows()) {
        const identity = viewportAnchorIdentity(entry)
        const { rowKind, turn } = identity
        const occurrence = identity.occurrenceKey === undefined ? 0 : (occurrences.get(identity.occurrenceKey) ?? 0)
        if (identity.occurrenceKey !== undefined) occurrences.set(identity.occurrenceKey, occurrence + 1)
        const visible = entry.height > 0
          && rowTop + entry.height > viewportTop
          && rowTop <= viewportBottom
        if (visible && (turn !== undefined || entry.pendingKey !== undefined)) {
          const line = fromTop
            ? Math.max(viewportTop, rowTop)
            : Math.min(viewportBottom, rowTop + entry.height - 1)
          const point: TranscriptViewportAnchorPoint = {
            rowKind,
            ...(turn === undefined ? {} : { turn }),
            occurrence,
            ...(entry.message === undefined ? {} : { message: entry.message }),
            ...(entry.activity === undefined ? {} : { activity: entry.activity }),
            ...(entry.pendingKey === undefined ? {} : { pendingKey: entry.pendingKey }),
            ...(entry.workOwner === undefined ? {} : { workOwner: entry.workOwner }),
            ...(entry.clusterOwner === undefined ? {} : { clusterOwner: entry.clusterOwner }),
            rowOffset: line - rowTop,
            viewportOffset: line - viewportTop,
          }
          if (fromTop) return point
          candidate = point
        }
        rowTop += entry.height
      }
      return candidate
    }
    return {
      scrollTop: scroll.scrollTop,
      top: pointAt(true),
      bottom: pointAt(false),
    }
  }

  /** Restore a previously captured visual position after the transcript
   * projection changes. Paging toward older turns keeps the old top edge;
   * paging toward newer turns keeps the old bottom edge. If the preferred
   * overlap row is absent, the opposite edge or the old scrollTop is used. */
  restoreTranscriptViewportAnchor(
    anchor: TranscriptViewportAnchor,
    edge: TranscriptViewportAnchorEdge = 'top',
  ): boolean {
    const scroll = this.host.fullscreenScroll()
    if (scroll === undefined) return false
    this.host.refreshMessageRows()
    const width = this.host.terminalColumns()
    const contentHeight = this.host.renderedTranscriptContentHeight(width)
    const viewportHeight = scroll.viewportHeight
    scroll.updateLayout(contentHeight, viewportHeight, () => this.host.requestRender())
    const welcomeHeight = this.host.welcomeHeight()
    type LocatedRow = { top: number; height: number }
    const rowFor = (point: TranscriptViewportAnchorPoint): LocatedRow | undefined => {
      const occurrences = new Map<string, number>()
      let rowTop = welcomeHeight
      for (const entry of this.host.messageRows()) {
        const identity = viewportAnchorIdentity(entry)
        const { rowKind, turn } = identity
        const occurrence = identity.occurrenceKey === undefined ? 0 : (occurrences.get(identity.occurrenceKey) ?? 0)
        if (identity.occurrenceKey !== undefined) occurrences.set(identity.occurrenceKey, occurrence + 1)
        if (entry.height <= 0) {
          rowTop += entry.height
          continue
        }
        const located = { top: rowTop, height: entry.height }
        if (point.rowKind === 'pending-user') {
          if (entry.pendingKey !== undefined && entry.pendingKey === point.pendingKey) return located
          rowTop += entry.height
          continue
        }
        let exact = false
        if (point.rowKind === rowKind) {
          if (point.message !== undefined) exact = entry.message === point.message
          else if (point.activity !== undefined) exact = entry.activity === point.activity
          else if (point.workOwner !== undefined) exact = entry.workOwner === point.workOwner
          else if (point.clusterOwner !== undefined) exact = entry.clusterOwner === point.clusterOwner
        }
        if (exact) return located
        if (turn === point.turn && rowKind === point.rowKind && occurrence === point.occurrence) return located
        rowTop += entry.height
      }
      return undefined
    }
    const points = edge === 'top' ? [anchor.top, anchor.bottom] : [anchor.bottom, anchor.top]
    let sawPendingPoint = false
    for (const point of points) {
      if (point === undefined) continue
      if (point.rowKind === 'pending-user') sawPendingPoint = true
      const row = rowFor(point)
      if (row === undefined) continue
      const rowOffset = Math.max(0, Math.min(row.height - 1, point.rowOffset))
      scroll.scrollTo(row.top + rowOffset - point.viewportOffset, { disableFollow: true })
      return true
    }
    // A pending-user anchor is SEMANTIC-ONLY: the ephemeral row has no durable
    // identity to fall back to, so an unresolved pending point never copies the
    // pre-mutation absolute scrollTop over the live position (plan §35.8). The
    // layout update above already clamped the current position; leave it there.
    if (sawPendingPoint) return false
    scroll.scrollTo(anchor.scrollTop, { disableFollow: true })
    return false
  }

  /** The projected transcript row (in `messageRows` coordinates, welcome
   * card excluded) where a turn's Thought header starts. Returns undefined
   * when the turn is not currently projected (e.g. Focus off, or the turn
   * was windowed away). */
  private focusTurnTranscriptRow(turn: number): number | undefined {
    let row = 0
    for (const entry of this.host.messageRows()) {
      if (entry.activity?.turn === turn) return row
      row += entry.height
    }
    return undefined
  }

  /** The projected transcript row (welcome excluded) where one container's
   * header starts, if the container is currently projected. */
  private transcriptContainerRow(owner: TranscriptContainerOwner): number | undefined {
    let row = 0
    for (const entry of this.host.messageRows()) {
      if (owner.kind === 'work' && entry.workOwner === owner.owner) return row
      if (owner.kind === 'context-cluster' && entry.clusterOwner === owner.owner) return row
      if (owner.kind === 'focus-root' && entry.activity?.turn === owner.turn) return row
      row += entry.height
    }
    return undefined
  }
}
