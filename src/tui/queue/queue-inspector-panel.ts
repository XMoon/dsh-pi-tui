/**
 * The read-only Queue Inspector overlay for an interactive direct-child
 * subagent viewer (PR1 A2).
 *
 * The viewer's Dock Queue is bounded to a small FIFO preview, so this overlay
 * restores complete read reachability over the SAME pending-presentation
 * occurrences (accepted rows and client-local `sending…` echoes). It is purely
 * presentational: it reads a live model supplied by the host, owns no queue
 * authority, exposes no mutation verb, and routes only local selection/scroll
 * and close. The host opens it through the managed `OverlayBroker` and keeps
 * its geometry synchronized with `queueOverlayGeometry`.
 *
 * @module @xmoon76/dsh-pi-tui/tui/queue/queue-inspector-panel
 */

import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@xmoon76/pi-tui'
import type { Component, Focusable, TUI, TuiMouseEvent, TuiMouseEventResult } from '@xmoon76/pi-tui'
import { layoutActionBarRow } from '../presentation/action-bar.ts'
import { sanitizedPhysicalLine } from '../presentation/lines.ts'
import { sanitizeDisplayText } from '../presentation/terminal-text.ts'
import { color } from '../theme/runtime.ts'

/** One queued occurrence shown by the inspector, in FIFO order. */
export interface QueueInspectorItem {
  /** Stable per-occurrence identity (unique across accepted and local rows). */
  readonly key: string
  /** The Host occurrence id; absent for a client-local `sending…` echo. */
  readonly id?: string
  /** The full message text (display sanitization happens here). */
  readonly text: string
  /** Whether this row is a client-local echo not yet accepted by the Host. */
  readonly local: boolean
}

/** The live read model the inspector projects on every render. */
export interface QueueInspectorModel {
  readonly items: readonly QueueInspectorItem[]
  readonly running: boolean
  readonly subjectLabel: string
}

/** The inspector's host-owned callbacks. */
export interface QueueInspectorPanelOptions {
  readonly readModel: () => QueueInspectorModel
  /** Exact Host occurrence id from a Dock row click (preselection hint). */
  readonly initialItemId?: string
  readonly requestRender: () => void
  readonly screen: () => TUI
  readonly close: () => void
  /** Whether one raw key is the effective `app.queue.open` toggle. */
  readonly isToggleAction: (data: string) => boolean
}

type InspectorTarget =
  | { readonly kind: 'row'; readonly key: string }
  | { readonly kind: 'close' }

interface HitRegion {
  readonly start: number
  readonly end: number
  readonly target: InspectorTarget
}

interface RowHit {
  readonly regions: readonly HitRegion[]
  readonly wheelArea?: 'list' | 'detail'
}

interface Press {
  readonly target: InspectorTarget
  readonly row: number
  readonly viewKey: string
  readonly width: number
  readonly height: number
  readonly geometryRevision: number
}

interface BarSegment {
  readonly text: string
  readonly priority: number
  readonly short?: string
}

const STALE_SELECTION_NOTICE = 'This message is no longer queued'

function singleLine(text: string): string {
  return sanitizedPhysicalLine(text).replace(/\s+/gu, ' ').trim()
}

export class QueueInspectorPanel implements Component, Focusable {
  private readonly readModel: () => QueueInspectorModel
  private readonly requestRender: () => void
  private readonly screen: () => TUI
  private readonly closePanel: () => void
  private readonly isToggleAction: (data: string) => boolean
  private maxRows = 16
  private hits: RowHit[] = []
  private lastRenderWidth = -1
  private pressed: Press | undefined
  private geometryRevision = 0
  private paintedScreen: TUI | undefined
  private paintedGeometryKey = ''
  private lastRenderedViewKey = ''
  private focusedFlag = false
  private selectedKey: string | undefined
  private lastSelectedIndex = 0
  private selectionSuppressed = false
  private notice: string | undefined
  private listScroll = 0
  private detailScroll = 0
  private retainSelectionVisible = true
  private lastDetailContentRows = 0
  private lastDetailMaxScroll = 0
  private detailOverflow = false

  constructor(options: QueueInspectorPanelOptions) {
    this.readModel = options.readModel
    this.requestRender = options.requestRender
    this.screen = options.screen
    this.closePanel = options.close
    this.isToggleAction = options.isToggleAction
    const model = this.readModel()
    if (options.initialItemId !== undefined) {
      const found = model.items.find(item => item.id === options.initialItemId)
      if (found !== undefined) {
        this.selectedKey = found.key
        this.lastSelectedIndex = model.items.indexOf(found)
      } else {
        this.selectedKey = undefined
        this.selectionSuppressed = true
        this.notice = STALE_SELECTION_NOTICE
      }
    } else {
      this.selectedKey = model.items[0]?.key
      this.lastSelectedIndex = 0
    }
  }

  get focused(): boolean {
    return this.focusedFlag
  }

  set focused(value: boolean) {
    this.focusedFlag = value
  }

  setMaxRows(rows: number): void {
    const next = Math.max(1, Math.floor(rows))
    if (next === this.maxRows) return
    this.maxRows = next
    this.pressed = undefined
  }

  invalidate(): void {}

  dispose(): void {
    this.pressed = undefined
    this.hits = []
    this.focusedFlag = false
  }

  clearMousePress(): void {
    this.pressed = undefined
  }

  /** Apply a Dock row click to the open inspector: select the exact occurrence
   * if still present, otherwise state why and clear the selection (never
   * silently select a different occurrence). */
  selectOccurrence(itemId: string): void {
    this.pressed = undefined
    const items = this.readModel().items
    const found = items.find(item => item.id === itemId)
    if (found === undefined) {
      this.selectedKey = undefined
      this.selectionSuppressed = true
      this.notice = STALE_SELECTION_NOTICE
      this.detailScroll = 0
    } else {
      this.selectedKey = found.key
      this.lastSelectedIndex = items.indexOf(found)
      this.selectionSuppressed = false
      this.notice = undefined
      this.detailScroll = 0
      this.retainSelectionVisible = true
    }
    this.requestRender()
  }

  handleInput(data: string): void {
    this.pressed = undefined
    if (this.isToggleAction(data)) {
      this.closePanel()
      return
    }
    if (matchesKey(data, 'escape')) {
      this.closePanel()
      return
    }
    const model = this.readModel()
    this.syncSelection(model)
    const items = model.items
    if (matchesKey(data, 'up') || matchesKey(data, 'down')
      || matchesKey(data, 'home') || matchesKey(data, 'end')) {
      if (items.length === 0) return
      const current = this.selectedKey === undefined
        ? -1
        : items.findIndex(item => item.key === this.selectedKey)
      let next: number
      if (current < 0) {
        next = matchesKey(data, 'up') || matchesKey(data, 'end')
          ? items.length - 1
          : 0
      } else if (matchesKey(data, 'up')) next = Math.max(0, current - 1)
      else if (matchesKey(data, 'down')) next = Math.min(items.length - 1, current + 1)
      else if (matchesKey(data, 'home')) next = 0
      else next = items.length - 1
      const item = items[next]!
      if (this.selectedKey !== item.key || this.selectionSuppressed || this.notice !== undefined) {
        this.selectedKey = item.key
        this.lastSelectedIndex = next
        this.selectionSuppressed = false
        this.notice = undefined
        this.detailScroll = 0
        this.retainSelectionVisible = true
        this.requestRender()
      }
      return
    }
    if (matchesKey(data, 'pageDown') || matchesKey(data, 'pageUp')) {
      if (this.selectedKey === undefined) return
      const step = Math.max(1, this.lastDetailContentRows > 0 ? this.lastDetailContentRows : 4)
      const next = matchesKey(data, 'pageDown')
        ? Math.min(this.lastDetailMaxScroll, this.detailScroll + step)
        : Math.max(0, this.detailScroll - step)
      if (next !== this.detailScroll) {
        this.detailScroll = next
        this.requestRender()
      }
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === 'release') return undefined
    if (event.type === 'wheel' && (event.wheelDelta ?? 0) !== 0) this.pressed = undefined
    if (event.type === 'press' && event.button === 'left') this.pressed = undefined
    const clicked = event.type === 'click' ? this.pressed : undefined
    if (event.type === 'click') this.pressed = undefined
    if (event.type !== 'press' && event.type !== 'click' && event.type !== 'wheel') return undefined
    if (event.button !== 'left' && event.type !== 'wheel') return undefined
    if (event.width !== this.lastRenderWidth) return undefined
    if (event.type === 'wheel') {
      const delta = event.wheelDelta ?? 0
      if (delta === 0) return undefined
      const hit = this.hits[event.y]
      if (hit === undefined || hit.wheelArea === undefined) return undefined
      if (hit.wheelArea === 'list') {
        this.retainSelectionVisible = false
        this.listScroll = Math.max(0, this.listScroll + (delta > 0 ? 3 : -3))
      } else {
        this.detailScroll = Math.max(0, this.detailScroll + (delta > 0 ? 3 : -3))
      }
      this.requestRender()
      return { handled: true }
    }
    const hit = this.hits[event.y]
    if (hit === undefined) return undefined
    const model = this.readModel()
    this.syncSelection(model)
    const viewKey = this.viewKeyOf(model)
    if (event.type === 'press') {
      const target = this.targetAt(hit, event.x)
      if (target === undefined) return undefined
      this.pressed = {
        target,
        row: event.y,
        viewKey,
        width: event.width,
        height: event.height,
        geometryRevision: this.geometryRevision,
      }
      return { handled: true }
    }
    const pressed = clicked
    if (pressed === undefined || pressed.geometryRevision !== this.geometryRevision) return undefined
    if (pressed.width !== event.width || pressed.height !== event.height || pressed.row !== event.y) return undefined
    if (viewKey !== pressed.viewKey) return undefined
    const current = this.hits[event.y]
    if (current === undefined) return undefined
    const target = this.targetAt(current, event.x)
    if (target === undefined || JSON.stringify(target) !== JSON.stringify(pressed.target)) return undefined
    this.activateTarget(target)
    return { handled: true }
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    const screen = this.screen()
    const geometryKey = `${screen.terminal.columns}:${screen.terminal.rows}:${safeWidth}:${this.maxRows}`
    if (screen !== this.paintedScreen || geometryKey !== this.paintedGeometryKey) {
      this.paintedScreen = screen
      this.paintedGeometryKey = geometryKey
      this.geometryRevision += 1
      this.pressed = undefined
    }
    this.lastRenderWidth = safeWidth
    this.hits = []
    const model = this.readModel()
    this.syncSelection(model)
    const maxRows = Math.max(1, this.maxRows)
    const items = model.items
    const acceptedCount = items.filter(item => !item.local).length
    const localCount = items.length - acceptedCount
    const parked = !model.running && acceptedCount > 0

    const lines: string[] = []
    const hits: RowHit[] = []
    const push = (line: string, hit: RowHit = { regions: [] }): void => {
      if (lines.length >= maxRows) return
      lines.push(truncateToWidth(line, safeWidth, '…'))
      hits.push(hit)
    }

    push(this.headerRow(safeWidth, acceptedCount, localCount), { regions: [] })

    const actionBarVisible = maxRows >= 2
    let remaining = maxRows - lines.length - (actionBarVisible ? 1 : 0)
    let parkedVisible = false
    if (parked && remaining >= 1) {
      parkedVisible = true
      remaining -= 1
    }
    let noticeVisible = false
    if (this.notice !== undefined && remaining >= 1) {
      noticeVisible = true
      remaining -= 1
    }
    const bodyBudget = Math.max(0, remaining)
    if (parkedVisible) {
      push(color.textDim(truncateToWidth(
        'Waiting for the next prompt — send a message to continue',
        safeWidth,
        '…',
      )), { regions: [] })
    }
    if (bodyBudget > 0) {
      if (items.length === 0) {
        const emptyLine = color.textDim(truncateToWidth('No queued messages', safeWidth, '…'))
        for (let row = 0; row < bodyBudget; row += 1) {
          push(row === 0 ? emptyLine : '', { regions: [], wheelArea: 'list' })
        }
      } else {
        const hasPanels = bodyBudget >= 3
        const proposedList = bodyBudget >= 5
          ? Math.max(1, Math.floor(bodyBudget * 0.45))
          : Math.max(1, bodyBudget - 2)
        const listBudget = hasPanels
          ? Math.min(bodyBudget - 2, proposedList)
          : bodyBudget
        const detailBudget = hasPanels ? bodyBudget - listBudget - 1 : 0
        this.renderList(safeWidth, listBudget, items, push)
        if (hasPanels) {
          push(color.border('─'.repeat(safeWidth)), { regions: [] })
          this.renderDetail(safeWidth, detailBudget, items, push)
        }
      }
    }
    if (noticeVisible && this.notice !== undefined) {
      push(color.textMuted(truncateToWidth(`ℹ ${singleLine(this.notice)}`, safeWidth, '…')), { regions: [] })
    }
    if (actionBarVisible) {
      this.pushActionBar(safeWidth, push)
    }
    this.hits = hits

    const finalViewKey = this.viewKeyOf(model)
    if (finalViewKey !== this.lastRenderedViewKey) {
      this.lastRenderedViewKey = finalViewKey
      this.pressed = undefined
    }
    return lines
  }

  private headerRow(width: number, acceptedCount: number, localCount: number): string {
    const title = 'Queue'
    const chip = ' [read-only]'
    const leftPlain = `${title}${chip}`
    const fullCount = `${acceptedCount} queued`
      + (localCount > 0 ? ` · ${localCount} sending…` : '')
    const baseCount = `${acceptedCount} queued`
    const chosen = [fullCount, baseCount]
      .find(candidate => visibleWidth(leftPlain) + 1 + visibleWidth(candidate) <= width)
    let header = color.textStrong(title) + color.textMuted(chip)
    if (chosen !== undefined) {
      const gap = width - visibleWidth(leftPlain) - visibleWidth(chosen)
      header += ' '.repeat(gap) + color.textMuted(chosen)
    }
    return truncateToWidth(header, width, '…')
  }

  private renderList(
    width: number,
    budget: number,
    items: readonly QueueInspectorItem[],
    push: (line: string, hit?: RowHit) => void,
  ): void {
    const selectedIndex = this.selectedKey === undefined
      ? -1
      : items.findIndex(item => item.key === this.selectedKey)
    const maxScroll = Math.max(0, items.length - budget)
    if (this.retainSelectionVisible && selectedIndex >= 0) {
      if (selectedIndex < this.listScroll) this.listScroll = selectedIndex
      else if (selectedIndex >= this.listScroll + budget) this.listScroll = selectedIndex - budget + 1
      this.retainSelectionVisible = false
    }
    this.listScroll = Math.max(0, Math.min(maxScroll, this.listScroll))
    for (let row = 0; row < budget; row += 1) {
      const index = this.listScroll + row
      const item = items[index]
      if (item === undefined) {
        push('', { regions: [], wheelArea: 'list' })
        continue
      }
      const selected = item.key === this.selectedKey
      const number = `${index + 1}. `
      const suffix = item.local ? ' sending…' : ''
      const suffixWidth = visibleWidth(suffix)
      const prefixWidth = 2
      const numberWidth = visibleWidth(number)
      const suffixFits = suffix !== '' && prefixWidth + numberWidth + suffixWidth + 1 <= width
      const available = Math.max(1, width - prefixWidth - numberWidth - (suffixFits ? suffixWidth : 0))
      const preview = truncateToWidth(singleLine(item.text), available, '…')
      const cursor = selected ? color.primary('>') : ' '
      const body = `${number}${preview}`
      const paintedBody = selected ? color.textStrong(body) : color.text(body)
      const line = `${cursor} ${paintedBody}${suffixFits ? color.textDim(suffix) : ''}`
      push(truncateToWidth(line, width, '…'), {
        regions: [{ start: 0, end: width, target: { kind: 'row', key: item.key } }],
        wheelArea: 'list',
      })
    }
  }

  private renderDetail(
    width: number,
    budget: number,
    items: readonly QueueInspectorItem[],
    push: (line: string, hit?: RowHit) => void,
  ): void {
    const selected = this.selectedKey === undefined
      ? undefined
      : items.find(item => item.key === this.selectedKey)
    if (selected === undefined) {
      this.detailScroll = 0
      this.lastDetailContentRows = budget
      this.lastDetailMaxScroll = 0
      this.detailOverflow = false
      for (let row = 0; row < budget; row += 1) {
        push(row === 0 ? color.textDim(truncateToWidth('Select a queued message', width, '…')) : '', {
          regions: [],
          wheelArea: 'detail',
        })
      }
      return
    }
    const wrapped = wrapTextWithAnsi(sanitizeDisplayText(selected.text), width)
    let contentRows = budget
    let showIndicator = false
    if (wrapped.length > budget && budget >= 2) {
      contentRows = budget - 1
      showIndicator = true
    }
    const overflow = wrapped.length > contentRows
    const maxScroll = Math.max(0, wrapped.length - contentRows)
    this.detailScroll = Math.max(0, Math.min(maxScroll, this.detailScroll))
    this.lastDetailContentRows = contentRows
    this.lastDetailMaxScroll = maxScroll
    this.detailOverflow = overflow
    for (let row = 0; row < contentRows; row += 1) {
      const line = wrapped[this.detailScroll + row] ?? ''
      push(color.text(truncateToWidth(line, width, '…')), { regions: [], wheelArea: 'detail' })
    }
    if (showIndicator) {
      const start = this.detailScroll + 1
      const end = Math.min(wrapped.length, this.detailScroll + contentRows)
      push(color.textMuted(truncateToWidth(` rows ${start}-${end}/${wrapped.length}`, width, '…')), {
        regions: [],
        wheelArea: 'detail',
      })
    }
  }

  private pushActionBar(width: number, push: (line: string, hit?: RowHit) => void): void {
    const segments: BarSegment[] = []
    const targets: (InspectorTarget | undefined)[] = []
    segments.push({ text: '↑↓ select', priority: 10 })
    targets.push(undefined)
    if (this.detailOverflow) {
      segments.push({ text: 'PgUp/PgDn scroll', priority: 5 })
      targets.push(undefined)
    }
    segments.push({ text: 'Esc close', priority: 100 })
    targets.push({ kind: 'close' })
    const bar = layoutActionBarRow(segments, width)
    const regions: HitRegion[] = []
    for (const span of bar.spans) {
      const target = targets[span.inputIndex]
      if (target !== undefined) regions.push({ start: span.startCol, end: span.endCol, target })
    }
    push(color.textDim(bar.text), { regions })
  }

  private syncSelection(model: QueueInspectorModel): void {
    const items = model.items
    if (items.length === 0) {
      this.selectedKey = undefined
      this.lastSelectedIndex = 0
      this.detailScroll = 0
      return
    }
    if (this.selectionSuppressed) {
      this.selectedKey = undefined
      return
    }
    const current = this.selectedKey === undefined
      ? -1
      : items.findIndex(item => item.key === this.selectedKey)
    if (current >= 0) {
      this.lastSelectedIndex = current
      return
    }
    const next = Math.min(Math.max(0, this.lastSelectedIndex), items.length - 1)
    this.selectedKey = items[next]!.key
    this.lastSelectedIndex = next
    this.detailScroll = 0
    this.retainSelectionVisible = true
  }

  private viewKeyOf(model: QueueInspectorModel): string {
    return JSON.stringify([
      model.running,
      this.selectedKey ?? null,
      this.selectionSuppressed,
      this.notice ?? null,
      this.listScroll,
      this.detailScroll,
      model.items.map(item => [item.key, item.id ?? null, item.local ? 1 : 0, item.text]),
    ])
  }

  private targetAt(hit: RowHit, x: number): InspectorTarget | undefined {
    for (const region of hit.regions) {
      if (x >= region.start && x < region.end) return region.target
    }
    return undefined
  }

  private activateTarget(target: InspectorTarget): void {
    if (target.kind === 'close') {
      this.closePanel()
      return
    }
    const items = this.readModel().items
    const index = items.findIndex(item => item.key === target.key)
    if (index < 0) return
    this.selectedKey = items[index]!.key
    this.lastSelectedIndex = index
    this.selectionSuppressed = false
    this.notice = undefined
    this.detailScroll = 0
    this.retainSelectionVisible = true
    this.requestRender()
  }
}
