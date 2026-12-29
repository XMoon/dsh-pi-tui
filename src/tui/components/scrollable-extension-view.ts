/**
 * Reusable scrollable ExtensionView shell: header with close/scroll hints,
 * a bounded body viewport, keyboard/wheel scrolling and a clickable header
 * close target. It holds no TuiApp or terminal references.
 * @module @xmoon76/dsh-pi-tui/tui/components/scrollable-extension-view
 */

import {
  isKeyRelease,
  isKeyRepeat,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type Focusable,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@xmoon76/pi-tui'
import type {
  AdvancedCompanionPanelSlotClass,
  AdvancedInputEvent,
} from '../../extension/advanced-types.ts'
import type { ExtensionView } from '../../extension/public-types.ts'
import { compileView } from '../../extension/internal/component-compiler.ts'
import { normalizeInputEvent } from '../../extension/internal/input-events.ts'
import {
  COMPANION_PANEL_CLOSE_LABEL,
  COMPANION_PANEL_DETACH_LABEL,
  COMPANION_PANEL_SCROLL_KEYS,
  COMPANION_PANEL_SCROLL_LABEL,
  TERMINAL_ATTACH_DETACH_KEY,
} from '../keybindings/hints.ts'
import { sanitizedPhysicalLine } from '../presentation/lines.ts'
import { color } from '../theme/runtime.ts'

export interface ScrollableExtensionViewShellOptions {
  readonly title: string
  readonly slotClass: AdvancedCompanionPanelSlotClass
  readonly initialWidth: number
  readonly initialHeight: number
  readonly initialView?: ExtensionView
  readonly onClose: () => void
  readonly onInput?: (event: AdvancedInputEvent) => void
  readonly onViewportResize?: (width: number, height: number) => void
  readonly requestRender?: () => void
  readonly getViewportHeight?: () => number
}

export interface ScrollableExtensionBodyLayout {
  readonly showHeader: boolean
  readonly showDivider: boolean
  readonly bodyHeight: number
}

export function computeBodyHeight(totalHeight: number): ScrollableExtensionBodyLayout {
  if (totalHeight >= 3) {
    return { showHeader: true, showDivider: true, bodyHeight: totalHeight - 2 }
  }
  if (totalHeight === 2) {
    return { showHeader: true, showDivider: false, bodyHeight: 1 }
  }
  return { showHeader: false, showDivider: false, bodyHeight: 1 }
}

const MAX_TITLE_WIDTH = 120
const SEPARATOR = ' · '

function sanitizeTitle(title: string): string {
  return truncateToWidth(sanitizedPhysicalLine(title), MAX_TITLE_WIDTH, '…')
}

export class ScrollableExtensionViewShell implements Component, Focusable {
  focused = false
  private readonly slotClass: AdvancedCompanionPanelSlotClass
  private readonly onClose: () => void
  private readonly onInput: ((event: AdvancedInputEvent) => void) | undefined
  private readonly onViewportResize: ((width: number, height: number) => void) | undefined
  private readonly requestRender: (() => void) | undefined
  private readonly getViewportHeight: (() => number) | undefined
  private title: string
  private currentView: ExtensionView | undefined
  private compiled: ReturnType<typeof compileView> | undefined
  private scrollOffset = 0
  private lastReportedViewport: { readonly width: number; readonly height: number }
  private lastReportedTotalHeight: number
  private paintedCloseSpan: { readonly start: number; readonly end: number } | undefined
  private paintedGeometryKey = ''
  private pendingClosePress = false

  constructor(options: ScrollableExtensionViewShellOptions) {
    this.title = sanitizeTitle(options.title)
    this.slotClass = options.slotClass
    this.onClose = options.onClose
    this.onInput = options.onInput
    this.onViewportResize = options.onViewportResize
    this.requestRender = options.requestRender
    this.getViewportHeight = options.getViewportHeight
    this.currentView = options.initialView
    const initialWidth = Math.max(1, options.initialWidth)
    const initialTotalHeight = Math.max(1, options.initialHeight)
    this.lastReportedTotalHeight = initialTotalHeight
    this.lastReportedViewport = {
      width: initialWidth,
      height: computeBodyHeight(initialTotalHeight).bodyHeight,
    }
  }

  private viewportTotalHeight(): number {
    return Math.max(1, this.getViewportHeight?.() ?? this.lastReportedTotalHeight)
  }

  private currentGeometryKey(): string {
    return `${this.lastReportedViewport.width}x${this.viewportTotalHeight()}`
  }

  notifyViewportResize(width: number, totalHeight: number): void {
    const nextWidth = Math.max(1, width)
    const nextTotalHeight = Math.max(1, totalHeight)
    const nextBodyHeight = computeBodyHeight(nextTotalHeight).bodyHeight
    this.lastReportedTotalHeight = nextTotalHeight
    if (nextWidth === this.lastReportedViewport.width && nextBodyHeight === this.lastReportedViewport.height) {
      return
    }
    this.lastReportedViewport = { width: nextWidth, height: nextBodyHeight }
    this.onViewportResize?.(nextWidth, nextBodyHeight)
  }

  resetPointerGesture(): void {
    this.pendingClosePress = false
    this.paintedCloseSpan = undefined
  }

  setView(view: ExtensionView): void {
    this.currentView = view
    this.compiled = undefined
    this.requestRender?.()
  }

  setTitle(title: string): void {
    const next = sanitizeTitle(title)
    if (next === this.title) return
    this.title = next
    this.requestRender?.()
  }

  invalidate(): void {
    this.compiled = undefined
  }

  private ensureCompiled(): ReturnType<typeof compileView> {
    if (this.compiled === undefined) this.compiled = compileView(this.currentView)
    return this.compiled
  }

  private linesFor(width: number): readonly string[] {
    const compiled = this.ensureCompiled()
    if (compiled.isEmpty) return []
    return compiled.component.render(Math.max(1, width))
  }

  private measure(): { readonly bodyHeight: number; readonly maxScroll: number } {
    const totalHeight = this.viewportTotalHeight()
    const layout = computeBodyHeight(totalHeight)
    const lines = this.linesFor(this.lastReportedViewport.width)
    return {
      bodyHeight: layout.bodyHeight,
      maxScroll: Math.max(0, lines.length - layout.bodyHeight),
    }
  }

  private scrollTo(offset: number, maxScroll: number): void {
    const next = Math.max(0, Math.min(offset, maxScroll))
    if (next === this.scrollOffset) return
    this.scrollOffset = next
    this.requestRender?.()
  }

  private scrollBy(delta: number, maxScroll: number): void {
    this.scrollTo(this.scrollOffset + delta, maxScroll)
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return
    if (this.slotClass === 'readonly-inspector') {
      const { bodyHeight, maxScroll } = this.measure()
      if (!isKeyRepeat(data) && (matchesKey(data, 'escape') || matchesKey(data, 'q'))) {
        this.onClose()
        return
      }
      if (matchesKey(data, COMPANION_PANEL_SCROLL_KEYS.up)) {
        this.scrollBy(-1, maxScroll)
        return
      }
      if (matchesKey(data, COMPANION_PANEL_SCROLL_KEYS.down)) {
        this.scrollBy(1, maxScroll)
        return
      }
      if (matchesKey(data, COMPANION_PANEL_SCROLL_KEYS.pageUp)) {
        this.scrollBy(-Math.max(1, bodyHeight - 1), maxScroll)
        return
      }
      if (matchesKey(data, COMPANION_PANEL_SCROLL_KEYS.pageDown)) {
        this.scrollBy(Math.max(1, bodyHeight - 1), maxScroll)
        return
      }
      if (matchesKey(data, COMPANION_PANEL_SCROLL_KEYS.home)) {
        this.scrollTo(0, maxScroll)
        return
      }
      if (matchesKey(data, COMPANION_PANEL_SCROLL_KEYS.end)) {
        this.scrollTo(maxScroll, maxScroll)
        return
      }
      const event = normalizeInputEvent(data)
      if (event !== undefined) this.onInput?.(event)
      return
    }
    if (!isKeyRepeat(data) && matchesKey(data, TERMINAL_ATTACH_DETACH_KEY)) {
      this.onClose()
      return
    }
    const event = normalizeInputEvent(data)
    if (event !== undefined) this.onInput?.(event)
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const totalHeight = this.viewportTotalHeight()
    const layout = computeBodyHeight(totalHeight)
    if (event.type === 'wheel') {
      const headerRows = layout.showHeader ? (layout.showDivider ? 2 : 1) : 0
      if (event.y < headerRows) return { handled: true, render: false }
      const rawDelta = event.wheelDelta ?? 0
      const { maxScroll } = this.measure()
      if (rawDelta === 0 || maxScroll === 0) return { handled: true, render: false }
      const magnitude = Math.max(1, Math.min(3, Math.abs(Math.trunc(rawDelta)) || 3))
      const step = rawDelta < 0 ? -magnitude : magnitude
      const next = Math.max(0, Math.min(this.scrollOffset + step, maxScroll))
      if (next === this.scrollOffset) return { handled: true, render: false }
      this.scrollOffset = next
      this.requestRender?.()
      return { handled: true, render: true }
    }
    if (event.type === 'move') return undefined
    const currentKey = this.currentGeometryKey()
    if (event.type === 'press') {
      if (event.button !== 'left') return undefined
      if (layout.showHeader && event.y === 0) {
        this.pendingClosePress = currentKey === this.paintedGeometryKey
          && this.paintedCloseSpan !== undefined
          && event.x >= this.paintedCloseSpan.start
          && event.x < this.paintedCloseSpan.end
        return { handled: true, capture: true, render: false }
      }
      return undefined
    }
    if (event.type === 'drag') {
      if (!this.pendingClosePress) return undefined
      const span = this.paintedCloseSpan
      const stillOnClose = currentKey === this.paintedGeometryKey
        && layout.showHeader
        && event.y === 0
        && span !== undefined
        && event.x >= span.start
        && event.x < span.end
      if (!stillOnClose) {
        this.pendingClosePress = false
        return { handled: true, render: false }
      }
      return undefined
    }
    if (event.type === 'release') {
      if (!this.pendingClosePress) return undefined
      this.pendingClosePress = false
      const span = this.paintedCloseSpan
      if (currentKey === this.paintedGeometryKey
        && layout.showHeader
        && event.y === 0
        && span !== undefined
        && event.x >= span.start
        && event.x < span.end) {
        this.onClose()
        return { handled: true, render: true }
      }
      return { handled: true, render: false }
    }
    return undefined
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, width)
    const totalHeight = this.viewportTotalHeight()
    const layout = computeBodyHeight(totalHeight)
    const lines = this.linesFor(safeWidth)
    const maxScroll = Math.max(0, lines.length - layout.bodyHeight)
    this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScroll))
    this.paintedGeometryKey = `${safeWidth}x${totalHeight}`
    const output: string[] = []
    if (layout.showHeader) {
      output.push(this.renderHeader(safeWidth, layout.bodyHeight, lines.length))
    } else {
      this.paintedCloseSpan = undefined
    }
    if (layout.showDivider) output.push(color.border('─'.repeat(safeWidth)))
    const start = this.scrollOffset
    const end = Math.min(lines.length, start + layout.bodyHeight)
    for (let index = start; index < end; index += 1) {
      output.push(truncateToWidth(lines[index] ?? '', safeWidth, '', true))
    }
    for (let index = Math.max(0, end - start); index < layout.bodyHeight; index += 1) {
      output.push(' '.repeat(safeWidth))
    }
    return output
  }

  private renderHeader(width: number, bodyHeight: number, totalLines: number): string {
    const slotLabel = this.slotClass === 'interactive' ? 'Interactive' : 'Read-only'
    const closeHint = this.slotClass === 'interactive' ? COMPANION_PANEL_DETACH_LABEL : COMPANION_PANEL_CLOSE_LABEL
    const position = totalLines > bodyHeight
      ? `L${this.scrollOffset + 1}-${Math.min(totalLines, this.scrollOffset + bodyHeight)}/${totalLines}`
      : undefined
    let includeScroll = this.slotClass === 'readonly-inspector'
    let includePosition = position !== undefined
    let includeClose = visibleWidth(closeHint) <= width
    let showSlot = true
    const rightParts = (): string[] => {
      const parts: string[] = []
      if (includePosition && position !== undefined) parts.push(position)
      if (includeScroll) parts.push(COMPANION_PANEL_SCROLL_LABEL)
      if (includeClose) parts.push(closeHint)
      return parts
    }
    const leftPlainFor = (slot: boolean): string => {
      if (!slot) return this.title
      if (this.title === '') return slotLabel
      return `${this.title}${SEPARATOR}${slotLabel}`
    }
    const fits = (): boolean => {
      const leftWidth = visibleWidth(leftPlainFor(showSlot))
      const rightWidth = visibleWidth(rightParts().join(SEPARATOR))
      const gap = leftWidth > 0 && rightWidth > 0 ? 1 : 0
      return leftWidth + gap + rightWidth <= width
    }
    while (!fits()) {
      if (includeScroll) includeScroll = false
      else if (includePosition) includePosition = false
      else if (showSlot) showSlot = false
      else break
    }
    const rightPlainParts = rightParts()
    const rightPlain = rightPlainParts.join(SEPARATOR)
    const rightWidth = visibleWidth(rightPlain)
    const leftBudget = Math.max(0, width - rightWidth - (rightWidth > 0 && width > rightWidth ? 1 : 0))
    const leftPlain = leftPlainFor(showSlot)
    const wasTruncated = visibleWidth(leftPlain) > leftBudget
    const leftTruncated = wasTruncated
      ? truncateToWidth(leftPlain, leftBudget, '…')
      : leftPlain
    const leftStyled = showSlot && !wasTruncated
      ? (this.title === ''
          ? color.textDim(slotLabel)
          : `${color.textStrong(this.title)}${color.textDim(`${SEPARATOR}${slotLabel}`)}`)
      : color.textStrong(leftTruncated)
    const styledRightParts: string[] = []
    if (includePosition && position !== undefined) styledRightParts.push(color.textMuted(position))
    if (includeScroll) styledRightParts.push(color.textMuted(COMPANION_PANEL_SCROLL_LABEL))
    if (includeClose) styledRightParts.push(color.textMuted(closeHint))
    const rightStyled = styledRightParts.join(color.textDim(SEPARATOR))
    const gap = Math.max(0, width - visibleWidth(leftTruncated) - rightWidth)
    this.paintedCloseSpan = includeClose
      ? { start: width - visibleWidth(closeHint), end: width }
      : undefined
    return `${leftStyled}${' '.repeat(gap)}${rightStyled}`
  }
}
