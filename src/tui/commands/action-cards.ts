/**
 * `/card` keyboard command and the ONE lightweight Action Cards overlay.
 *
 * The overlay shares `ResponsiveOverlayFrame` with every other managed
 * surface. It presents the card/action view, the Details view and the explicit
 * Approve Confirmation view (default focus on Cancel). Host reads and writes
 * stay with TuiApp through narrow callbacks; this module owns only local view
 * state, painted hit geometry and keyboard/mouse interpretation.
 *
 * @module @xmoon76/dsh-pi-tui/tui/commands/action-cards
 */

import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@xmoon76/pi-tui'
import type { ActionCardId } from '@deepseek-ai/dsh-action-cards/types'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import { color } from '../theme/runtime.ts'
import {
  sanitizeDisplaySegment,
  sanitizeDisplayText,
} from '../presentation/terminal-text.ts'
import type {
  ActionCardAction,
  ActionCardTone,
  ActionCardViewModel,
} from '../presentation/action-cards.ts'
import type { RegisterTuiCommand } from '../../commands.ts'
import type { TuiApp } from '../../tui-app.ts'

/** One currently displayed Action Card supplied by the live root Session. */
export interface ActionCardOverlayEntry {
  readonly cardId: ActionCardId
  readonly viewModel: ActionCardViewModel
}

export type ActionCardOverlayView = 'cards' | 'actions' | 'details' | 'approve'

export interface ActionCardOverlayInitial {
  readonly view: ActionCardOverlayView
  readonly cardId?: ActionCardId
}

/** Narrow callbacks owned by the mounted application. */
export interface ActionCardOverlayHost {
  entries(): readonly ActionCardOverlayEntry[]
  act(cardId: ActionCardId, verb: string): void
  retryLookup(cardId: ActionCardId): void
  openPlugins(cardId: ActionCardId): void
  close(): void
  requestRender(): void
}

type OverlayActionKind = ActionCardAction['kind'] | 'open-settings'
interface OverlayAction extends Omit<ActionCardAction, 'kind'> {
  readonly kind: OverlayActionKind
}

type OverlayHitKind = 'card' | 'action' | 'esc' | 'approve-cancel' | 'approve-allow'

interface OverlayHit {
  readonly row: number
  readonly startCol: number
  readonly endCol: number
  readonly kind: OverlayHitKind
  readonly cardId?: ActionCardId
  readonly action?: OverlayAction
  readonly identity: string
}

interface PressedOverlayHit {
  readonly x: number
  readonly y: number
  readonly identity: string
}

interface FrameState {
  readonly view: ActionCardOverlayView
  readonly cardId?: ActionCardId
  readonly cursor: number
  readonly actionCursor: number
  readonly scrollTop: number
  readonly approveFocus: 0 | 1
}

interface BodyLine {
  readonly text: string
  readonly hit?: Omit<OverlayHit, 'row' | 'identity'> & { readonly identity: string }
  readonly evidence?: string
}

interface OverlayLayout {
  readonly rows: string[]
  readonly hits: OverlayHit[]
  readonly bodyRows: number
  readonly maxScroll: number
}

const ESC_SPACING = ' · '
const APPROVE_RISK = 'These packages declare install scripts that pnpm did not run. Allowing runs them on this machine with your permissions and saves the approval in this profile. Allow only packages you trust.'

function overlayStatusTone(tone: ActionCardTone): (text: string) => string {
  switch (tone) {
    case 'warning': return color.warning
    case 'error': return color.error
    case 'textMuted': return color.textMuted
    case 'textDim': return color.textDim
  }
}

function wrapColored(text: string, width: number, paint: (line: string) => string): string[] {
  return wrapTextWithAnsi(text, Math.max(1, width)).map(line =>
    paint(truncateToWidth(line, Math.max(1, width), '…')))
}

function rawText(text: string): string {
  return sanitizeDisplayText(text).replace(/\s+/g, ' ').trim()
}

function approveEvidenceKeyOf(cardId: ActionCardId, pendingBuilds: readonly string[]): string {
  return JSON.stringify([cardId, ...pendingBuilds])
}

function selectableActionsOf(viewModel: ActionCardViewModel): OverlayAction[] {
  return [
    ...viewModel.actions,
    ...(viewModel.headerAction === undefined ? [] : [viewModel.headerAction]),
  ]
}

function detailsActionsOf(viewModel: ActionCardViewModel): OverlayAction[] {
  const actions: OverlayAction[] = [...viewModel.actions]
  if (viewModel.headerAction?.id === 'details') {
    actions.push({ id: 'open-settings', label: 'Open Settings → Plugins', kind: 'open-settings' })
  }
  return actions
}

function clampIndex(index: number, length: number): number {
  return length <= 0 ? 0 : Math.max(0, Math.min(length - 1, index))
}

/**
 * The ONE Action Card overlay component; all views share its local state,
 * painted geometry and press/release fence.
 */
export class ActionCardOverlay implements Component {
  /** PageUp/PageDown scroll this overlay's own list/body, never the
   * transcript viewport behind it. */
  readonly capturesViewportInput = true
  private readonly host: ActionCardOverlayHost
  private view: ActionCardOverlayView
  private cardId: ActionCardId | undefined
  private cursor = 0
  private actionCursor = 0
  private scrollTop = 0
  private approveFocus: 0 | 1 = 0
  private readonly backStack: FrameState[] = []
  private maxRows = 1
  private paintedWidth = 0
  private paintedRows = 0
  private paintedHits: readonly OverlayHit[] = []
  private paintedBodyRows = 0
  private paintedMaxScroll = 0
  private detailActionBarPainted = false
  private approveDecisionPainted = false
  private pressed: PressedOverlayHit | undefined
  private approveEvidenceKey: string | undefined
  private approveEvidenceSeen = new Set<string>()
  private approveEvidenceRequired: ReadonlySet<string> = new Set()
  private disposed = false

  constructor(options: ActionCardOverlayHost & {
    readonly initial?: ActionCardOverlayInitial
  }) {
    this.host = options
    const initial = options.initial ?? { view: 'cards' }
    this.view = initial.view
    this.cardId = initial.cardId
    if (this.view === 'cards') {
      const entries = this.host.entries()
      if (entries.length === 1 && !entries[0]!.viewModel.settled) {
        this.view = 'actions'
        this.cardId = entries[0]!.cardId
      }
    } else if (this.cardId === undefined) {
      this.cardId = this.host.entries()[0]?.cardId
    }
  }

  /** Width-aware outer overlay wrapper supplies the content row grant. */
  setMaxRows(rows: number): void {
    const next = Math.max(0, Math.floor(rows))
    if (next === this.maxRows) return
    this.maxRows = next
    this.invalidatePaint()
  }

  /** Live TuiApp state changed (lookup, decision, pending, error, catalog). */
  refresh(): void {
    this.syncApproveEvidence()
    this.invalidatePaint()
  }

  invalidate(): void {
    this.syncApproveEvidence()
    this.invalidatePaint()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.pressed = undefined
    this.paintedHits = []
    this.detailActionBarPainted = false
    this.approveDecisionPainted = false
    this.approveEvidenceSeen.clear()
    this.approveEvidenceRequired = new Set()
  }

  private invalidatePaint(): void {
    this.paintedWidth = 0
    this.paintedRows = 0
    this.paintedHits = []
    this.pressed = undefined
    this.detailActionBarPainted = false
    this.approveDecisionPainted = false
  }

  private currentEntry(): ActionCardOverlayEntry | undefined {
    if (this.cardId === undefined) return undefined
    return this.host.entries().find(entry => entry.cardId === this.cardId)
  }

  private syncTarget(): void {
    if (this.view === 'cards') return
    let entry = this.currentEntry()
    if (entry === undefined) {
      entry = this.host.entries()[0]
      if (entry === undefined) {
        this.view = 'cards'
        this.cardId = undefined
        this.backStack.length = 0
        this.resetApproveEvidence(undefined)
        return
      }
      this.cardId = entry.cardId
      this.actionCursor = 0
      this.scrollTop = 0
      if (this.view === 'approve') this.resetApproveEvidence(entry.cardId)
    }
  }

  private cardListItems(): readonly ActionCardOverlayEntry[] {
    const entries = this.host.entries()
    if (entries.length === 0) return []
    if (entries.length === 1 && !entries[0]!.viewModel.settled) return []
    if (entries.every(entry => entry.viewModel.settled)) return []
    return entries
  }

  private currentActions(): OverlayAction[] {
    const entry = this.currentEntry()
    if (entry === undefined) return []
    if (this.view === 'details') return detailsActionsOf(entry.viewModel)
    if (this.view === 'actions') return selectableActionsOf(entry.viewModel)
    return []
  }

  private activeInFlight(): boolean {
    return this.currentEntry()?.viewModel.inFlight === true
  }

  private resetApproveEvidence(cardId: ActionCardId | undefined): void {
    const entry = cardId === undefined
      ? undefined
      : this.host.entries().find(candidate => candidate.cardId === cardId)
    this.approveEvidenceKey = entry === undefined
      ? undefined
      : approveEvidenceKeyOf(cardId!, entry.viewModel.pendingBuilds)
    this.approveEvidenceSeen.clear()
    this.approveEvidenceRequired = new Set()
    this.approveFocus = 0
    this.scrollTop = 0
  }

  private syncApproveEvidence(): void {
    if (this.view !== 'approve') return
    const entry = this.currentEntry()
    const key = entry === undefined
      ? undefined
      : approveEvidenceKeyOf(entry.cardId, entry.viewModel.pendingBuilds)
    if (key === this.approveEvidenceKey) return
    this.resetApproveEvidence(entry?.cardId)
  }

  private saveFrame(): FrameState {
    return {
      view: this.view,
      ...(this.cardId === undefined ? {} : { cardId: this.cardId }),
      cursor: this.cursor,
      actionCursor: this.actionCursor,
      scrollTop: this.scrollTop,
      approveFocus: this.approveFocus,
    }
  }

  private restoreFrame(frame: FrameState): void {
    this.view = frame.view
    this.cardId = frame.cardId
    this.cursor = frame.cursor
    this.actionCursor = frame.actionCursor
    this.scrollTop = frame.scrollTop
    this.approveFocus = frame.approveFocus
    if (this.view === 'approve') {
      this.resetApproveEvidence(this.cardId)
    } else {
      this.approveEvidenceKey = undefined
      this.approveEvidenceSeen.clear()
      this.approveEvidenceRequired = new Set()
    }
  }

  private commit(): void {
    this.invalidatePaint()
    this.host.requestRender()
  }

  private pushAndGo(next: FrameState): void {
    this.backStack.push(this.saveFrame())
    this.restoreFrame(next)
    this.commit()
  }

  private openActions(cardId: ActionCardId): void {
    this.pushAndGo({ view: 'actions', cardId, cursor: 0, actionCursor: 0, scrollTop: 0, approveFocus: 0 })
  }

  private openDetails(cardId: ActionCardId): void {
    this.pushAndGo({ view: 'details', cardId, cursor: 0, actionCursor: 0, scrollTop: 0, approveFocus: 0 })
  }

  private openApprove(cardId: ActionCardId): void {
    this.pushAndGo({ view: 'approve', cardId, cursor: 0, actionCursor: 0, scrollTop: 0, approveFocus: 0 })
  }

  private triggerAction(cardId: ActionCardId, action: OverlayAction): void {
    const entry = this.host.entries().find(candidate => candidate.cardId === cardId)
    if (entry === undefined || entry.viewModel.inFlight) return
    switch (action.kind) {
      case 'details':
        this.openDetails(cardId)
        return
      case 'retry-lookup':
        this.host.retryLookup(cardId)
        return
      case 'connect':
      case 'open-settings':
        this.host.openPlugins(cardId)
        return
      case 'act': {
        if (action.verb === undefined) return
        if (action.verb === 'approve') {
          this.openApprove(cardId)
          return
        }
        if (action.verb === 'enable' && entry.viewModel.pendingBuilds.length > 0) {
          this.openApprove(cardId)
          return
        }
        this.host.act(cardId, action.verb)
        return
      }
    }
  }

  private approveReady(cardId: ActionCardId): boolean {
    const entry = this.host.entries().find(candidate => candidate.cardId === cardId)
    if (entry === undefined || entry.viewModel.inFlight) return false
    if (this.view !== 'approve' || this.cardId !== cardId || !this.approveDecisionPainted) return false
    if (this.approveEvidenceKey !== approveEvidenceKeyOf(cardId, entry.viewModel.pendingBuilds)) return false
    if (this.approveEvidenceRequired.size === 0) return false
    for (const evidence of this.approveEvidenceRequired) {
      if (!this.approveEvidenceSeen.has(evidence)) return false
    }
    return entry.viewModel.pendingBuilds.length > 0
      && entry.viewModel.actions.some(action => action.id === 'approve' && action.verb === 'approve')
  }

  private activateHit(hit: OverlayHit): void {
    switch (hit.kind) {
      case 'esc':
        this.handleEscape()
        return
      case 'card':
        if (hit.cardId !== undefined) this.openActions(hit.cardId)
        return
      case 'action':
        if (hit.cardId !== undefined && hit.action !== undefined) this.triggerAction(hit.cardId, hit.action)
        return
      case 'approve-cancel':
        this.handleEscape()
        return
      case 'approve-allow':
        if (this.cardId !== undefined && this.approveReady(this.cardId)) {
          this.host.act(this.cardId, 'approve')
        }
        return
    }
  }

  private handleEscape(): void {
    if (this.activeInFlight() || this.backStack.length === 0) {
      this.host.close()
      return
    }
    const previous = this.backStack.pop()!
    this.restoreFrame(previous)
    this.commit()
  }

  private moveListCursor(delta: number, length: number): void {
    if (length <= 0) return
    const next = clampIndex(this.cursor + delta, length)
    if (next === this.cursor) return
    this.cursor = next
    this.commit()
  }

  private moveActionCursor(delta: number, length: number): void {
    if (length <= 0) return
    const next = ((this.actionCursor + delta) % length + length) % length
    if (next === this.actionCursor) return
    this.actionCursor = next
    this.commit()
  }

  private scrollBy(delta: number, limit: number): void {
    const next = Math.max(0, Math.min(limit, this.scrollTop + delta))
    if (next === this.scrollTop) return
    this.scrollTop = next
    this.commit()
  }

  private handleBodyScroll(data: string, maxScroll: number, page: number): boolean {
    if (matchesKey(data, 'up')) { this.scrollBy(-1, maxScroll); return true }
    if (matchesKey(data, 'down')) { this.scrollBy(1, maxScroll); return true }
    if (matchesKey(data, 'pageUp')) { this.scrollBy(-Math.max(1, page), maxScroll); return true }
    if (matchesKey(data, 'pageDown')) { this.scrollBy(Math.max(1, page), maxScroll); return true }
    if (matchesKey(data, 'home')) { this.scrollBy(-maxScroll, maxScroll); return true }
    if (matchesKey(data, 'end')) { this.scrollBy(maxScroll, maxScroll); return true }
    return false
  }

  handleInput(data: string): void {
    if (this.disposed) return
    if (matchesKey(data, 'escape')) {
      this.handleEscape()
      return
    }
    if (this.activeInFlight()) return
    if (this.view === 'cards') {
      const items = this.cardListItems()
      const page = Math.max(1, this.paintedBodyRows)
      if (matchesKey(data, 'up')) return this.moveListCursor(-1, items.length)
      if (matchesKey(data, 'down')) return this.moveListCursor(1, items.length)
      if (matchesKey(data, 'pageUp')) return this.moveListCursor(-page, items.length)
      if (matchesKey(data, 'pageDown')) return this.moveListCursor(page, items.length)
      if (matchesKey(data, 'home')) return this.moveListCursor(-items.length, items.length)
      if (matchesKey(data, 'end')) return this.moveListCursor(items.length, items.length)
      if (matchesKey(data, 'enter')) {
        const item = items[clampIndex(this.cursor, items.length)]
        if (item !== undefined) this.openActions(item.cardId)
      }
      return
    }
    if (this.view === 'actions') {
      const actions = this.currentActions()
      const page = Math.max(1, this.paintedBodyRows)
      if (matchesKey(data, 'up')) return this.moveListCursor(-1, actions.length)
      if (matchesKey(data, 'down')) return this.moveListCursor(1, actions.length)
      if (matchesKey(data, 'pageUp')) return this.moveListCursor(-page, actions.length)
      if (matchesKey(data, 'pageDown')) return this.moveListCursor(page, actions.length)
      if (matchesKey(data, 'home')) return this.moveListCursor(-actions.length, actions.length)
      if (matchesKey(data, 'end')) return this.moveListCursor(actions.length, actions.length)
      if (matchesKey(data, 'enter')) {
        const action = actions[clampIndex(this.cursor, actions.length)]
        if (action !== undefined && this.cardId !== undefined) this.triggerAction(this.cardId, action)
        return
      }
      if (matchesKey(data, 'left') || matchesKey(data, 'backspace')) {
        if (this.backStack.length > 0) this.handleEscape()
      }
      return
    }
    if (this.view === 'details') {
      if (this.handleBodyScroll(data, this.paintedMaxScroll, this.paintedBodyRows)) return
      const actions = this.currentActions()
      if (matchesKey(data, 'tab') || matchesKey(data, 'right')) {
        if (this.detailActionBarPainted) this.moveActionCursor(1, actions.length)
        return
      }
      if (matchesKey(data, 'shift+tab') || matchesKey(data, 'left')) {
        if (this.detailActionBarPainted) this.moveActionCursor(-1, actions.length)
        return
      }
      if (matchesKey(data, 'enter')) {
        if (!this.detailActionBarPainted) return
        const action = actions[this.actionCursor % Math.max(1, actions.length)]
        if (action !== undefined && this.cardId !== undefined) this.triggerAction(this.cardId, action)
      }
      return
    }
    // Approve Confirmation: default focus is Cancel; only an explicit switch
    // to Allow after the risk explanation has been painted may dispatch.
    const page = Math.max(1, this.paintedBodyRows)
    if (matchesKey(data, 'pageUp')) {
      this.scrollBy(-page, this.paintedMaxScroll)
      return
    }
    if (matchesKey(data, 'pageDown')) {
      this.scrollBy(page, this.paintedMaxScroll)
      return
    }
    if (matchesKey(data, 'home')) {
      this.scrollBy(-this.paintedMaxScroll, this.paintedMaxScroll)
      return
    }
    if (matchesKey(data, 'end')) {
      this.scrollBy(this.paintedMaxScroll, this.paintedMaxScroll)
      return
    }
    if (!this.approveDecisionPainted) return
    const entry = this.currentEntry()
    if (matchesKey(data, 'up') || matchesKey(data, 'down')
      || matchesKey(data, 'left') || matchesKey(data, 'right')
      || matchesKey(data, 'tab') || matchesKey(data, 'shift+tab')) {
      this.approveFocus = this.approveFocus === 0 ? 1 : 0
      this.commit()
      return
    }
    if (matchesKey(data, 'enter')) {
      if (this.approveFocus === 0) {
        this.handleEscape()
        return
      }
      if (entry !== undefined && this.cardId !== undefined && this.approveReady(this.cardId)) {
        this.host.act(this.cardId, 'approve')
      }
    }
  }

  private resolveHit(x: number, y: number): OverlayHit | undefined {
    return this.paintedHits.find(hit =>
      hit.row === y && x >= hit.startCol && x < hit.endCol)
  }

  private wheelDelta(event: TuiMouseEvent): number {
    const delta = event.wheelDelta ?? 0
    if (!Number.isFinite(delta) || delta === 0) return 0
    return Math.sign(delta) * Math.min(Math.ceil(Math.abs(delta)), Math.max(1, this.paintedBodyRows))
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.disposed) return undefined
    if (event.type === 'drag') {
      this.pressed = undefined
      return undefined
    }
    if (Math.floor(event.width) !== this.paintedWidth || Math.floor(event.height) !== this.paintedRows) {
      this.pressed = undefined
      return { handled: true }
    }
    if (event.type === 'wheel') {
      this.pressed = undefined
      const step = this.wheelDelta(event)
      if (step !== 0) {
        if (this.view === 'cards') {
          this.moveListCursor(step, this.cardListItems().length)
        } else if (this.view === 'actions') {
          this.moveListCursor(step, this.currentActions().length)
        } else if (this.view === 'details' || this.view === 'approve') {
          this.scrollBy(step, this.paintedMaxScroll)
        }
      }
      return { handled: true }
    }
    if (event.type !== 'press' && event.type !== 'click') return undefined
    if (event.button !== 'left') {
      this.pressed = undefined
      return { handled: true }
    }
    const hit = this.resolveHit(event.x, event.y)
    if (event.type === 'press') {
      this.pressed = hit === undefined ? undefined : { x: event.x, y: event.y, identity: hit.identity }
      return { handled: true }
    }
    const pressed = this.pressed
    this.pressed = undefined
    if (pressed === undefined || hit === undefined
      || pressed.x !== event.x || pressed.y !== event.y
      || pressed.identity !== hit.identity) {
      return { handled: true }
    }
    if (hit.kind !== 'esc' && this.activeInFlight()) return { handled: true }
    this.activateHit(hit)
    return { handled: true, render: true }
  }

  private statusPaint(vm: ActionCardViewModel, status: string): string {
    return overlayStatusTone(vm.statusTone)(status)
  }

  private summaryLines(entry: ActionCardOverlayEntry, width: number): BodyLine[] {
    const vm = entry.viewModel
    const lines: BodyLine[] = []
    const title = sanitizeDisplaySegment(vm.title)
    const pkg = vm.packageName === undefined ? undefined : sanitizeDisplaySegment(vm.packageName)
    const titleText = pkg === undefined
      ? color.textStrong(truncateToWidth(title, width, '…'))
      : truncateToWidth(`${color.textStrong(title)}${color.textDim(`  (${pkg})`)}`, width, '…')
    lines.push({ text: titleText })
    const description = rawText(vm.description)
    if (description !== '') {
      for (const line of wrapColored(description, width, color.textDim)) lines.push({ text: line })
    }
    if (vm.status !== undefined) {
      lines.push({ text: truncateToWidth(this.statusPaint(vm, vm.status), width, '…') })
    }
    if (vm.error !== undefined) {
      const error = rawText(vm.error)
      if (error !== '') for (const line of wrapColored(error, width, color.error)) lines.push({ text: line })
    }
    if (vm.pendingBuilds.length > 0) {
      const names = vm.pendingBuilds.map(name => sanitizeDisplaySegment(name)).join(', ')
      for (const line of wrapColored(`Blocked scripts: ${names}`, width, color.textDim)) {
        lines.push({ text: line })
      }
    }
    return lines
  }

  private footer(
    width: number,
    optional: readonly string[],
    row: number,
    hits: OverlayHit[],
  ): string {
    const escLabel = this.backStack.length > 0 ? 'Back [Esc]' : 'Close [Esc]'
    let chosen = optional.filter(text => text !== '')
    while (chosen.length > 0) {
      const plain = `${[...chosen, escLabel].join(ESC_SPACING)}`
      if (visibleWidth(plain) <= width) break
      chosen.pop()
    }
    const prefix = chosen.length === 0 ? '' : `${chosen.join(ESC_SPACING)}${ESC_SPACING}`
    const start = visibleWidth(prefix)
    const end = start + visibleWidth(escLabel)
    if (end > width) {
      return truncateToWidth(color.primary(escLabel), width, '…')
    }
    hits.push({
      row,
      startCol: start,
      endCol: end,
      kind: 'esc',
      identity: `esc:${row}:${start}:${end}`,
    })
    return `${color.textMuted(prefix)}${color.primary(escLabel)}`
  }

  private optionRow(
    label: string,
    selected: boolean,
    width: number,
  ): string {
    const clean = sanitizeDisplaySegment(label)
    return selected
      ? truncateToWidth(`${color.primary('> ')}${color.textStrong(clean)}`, width, '…')
      : truncateToWidth(`  ${color.primary(clean)}`, width, '…')
  }

  private layoutCards(width: number, cap: number): OverlayLayout {
    const rows: string[] = []
    const hits: OverlayHit[] = []
    if (cap === 0) return { rows, hits, bodyRows: 0, maxScroll: 0 }
    const entries = this.host.entries()
    const items = this.cardListItems()
    const allSettled = entries.length > 0 && entries.every(entry => entry.viewModel.settled)
    const body: BodyLine[] = []
    if (entries.length === 0) {
      body.push({ text: truncateToWidth(color.textDim('No action cards in this session.'), width, '…') })
    } else if (allSettled) {
      const latest = entries[0]!
      const status = latest.viewModel.status
      const text = status === undefined
        ? color.textDim(truncateToWidth(sanitizeDisplaySegment(latest.viewModel.title), width, '…'))
        : truncateToWidth(`${color.textDim(sanitizeDisplaySegment(latest.viewModel.title))}  ${this.statusPaint(latest.viewModel, status)}`, width, '…')
      body.push({ text })
    } else {
      this.cursor = clampIndex(this.cursor, items.length)
      items.forEach((entry, index) => {
        const selected = index === this.cursor
        const title = sanitizeDisplaySegment(entry.viewModel.title)
        const status = entry.viewModel.status ?? '‣ Pending'
        const prefix = selected ? color.primary('> ') : '  '
        const titleInk = selected ? color.textStrong(title) : color.text(title)
        const statusInk = overlayStatusTone(entry.viewModel.status === undefined ? 'textDim' : entry.viewModel.statusTone)(status)
        const text = truncateToWidth(`${prefix}${titleInk}  ${statusInk}`, width, '…')
        body.push({
          text,
          hit: {
            startCol: 0,
            endCol: Math.max(1, visibleWidth(text)),
            kind: 'card',
            cardId: entry.cardId,
            identity: `card:${entry.cardId}`,
          },
        })
      })
    }
    const bodyRowsRaw = Math.max(0, cap - 2)
    if (bodyRowsRaw > 0 && items.length > 0) {
      if (this.cursor < this.scrollTop) this.scrollTop = this.cursor
      else if (this.cursor >= this.scrollTop + bodyRowsRaw) this.scrollTop = this.cursor - bodyRowsRaw + 1
    }
    const maxScroll = Math.max(0, body.length - bodyRowsRaw)
    this.scrollTop = Math.max(0, Math.min(maxScroll, this.scrollTop))
    const titleText = truncateToWidth(color.textStrong('Action cards'), width, '…')
    if (cap === 1) {
      rows.push(this.footer(width, [], 0, hits))
      return { rows, hits, bodyRows: 0, maxScroll: 0 }
    }
    rows.push(titleText)
    const bodyRows = bodyRowsRaw
    for (let index = 0; index < bodyRows && index + this.scrollTop < body.length; index += 1) {
      const line = body[index + this.scrollTop]!
      const row = rows.length
      rows.push(line.text)
      if (line.hit !== undefined) {
        hits.push({ ...line.hit, row })
      }
    }
    const footerRow = rows.length
    rows.push(this.footer(
      width,
      items.length > 0 ? ['Enter open'] : [],
      footerRow,
      hits,
    ))
    return { rows, hits, bodyRows, maxScroll }
  }

  private layoutActions(width: number, cap: number): OverlayLayout {
    const rows: string[] = []
    const hits: OverlayHit[] = []
    if (cap === 0) return { rows, hits, bodyRows: 0, maxScroll: 0 }
    const entry = this.currentEntry()
    const actions = entry === undefined ? [] : selectableActionsOf(entry.viewModel)
    const body: BodyLine[] = []
    if (entry === undefined) {
      body.push({ text: truncateToWidth(color.textDim('No action cards in this session.'), width, '…') })
    } else {
      body.push(...this.summaryLines(entry, width))
      if (actions.length > 0) body.push({ text: '' })
      this.cursor = clampIndex(this.cursor, actions.length)
      actions.forEach((action, index) => {
        const selected = index === this.cursor
        const text = this.optionRow(action.label, selected, width)
        body.push({
          text,
          hit: {
            startCol: 0,
            endCol: Math.max(1, visibleWidth(text)),
            kind: 'action',
            cardId: entry.cardId,
            action,
            identity: `action:${entry.cardId}:${action.id}`,
          },
        })
      })
    }
    // Keep the selected option inside the painted body window.
    const bodyRowsRaw = Math.max(0, cap - 2)
    const selectedLine = entry === undefined ? -1 : body.findIndex(line => line.hit?.kind === 'action' && line.hit.action?.id === actions[this.cursor]?.id)
    if (bodyRowsRaw > 0 && selectedLine >= 0) {
      if (selectedLine < this.scrollTop) this.scrollTop = selectedLine
      else if (selectedLine >= this.scrollTop + bodyRowsRaw) this.scrollTop = selectedLine - bodyRowsRaw + 1
    }
    const maxScroll = Math.max(0, body.length - bodyRowsRaw)
    this.scrollTop = Math.max(0, Math.min(maxScroll, this.scrollTop))
    if (cap === 1) {
      rows.push(this.footer(width, [], 0, hits))
      return { rows, hits, bodyRows: 0, maxScroll: 0 }
    }
    rows.push(truncateToWidth(color.textStrong('Action card'), width, '…'))
    const bodyRows = Math.max(0, cap - 2)
    for (let index = 0; index < bodyRows && index + this.scrollTop < body.length; index += 1) {
      const line = body[index + this.scrollTop]!
      const row = rows.length
      rows.push(line.text)
      if (line.hit !== undefined) hits.push({ ...line.hit, row })
    }
    const footerRow = rows.length
    rows.push(this.footer(
      width,
      actions.length > 0 ? ['Enter run'] : [],
      footerRow,
      hits,
    ))
    return { rows, hits, bodyRows, maxScroll }
  }

  private detailLines(entry: ActionCardOverlayEntry, width: number): BodyLine[] {
    const vm = entry.viewModel
    const lines: BodyLine[] = []
    lines.push({ text: color.textStrong(truncateToWidth(sanitizeDisplaySegment(vm.title), width, '…')) })
    if (vm.packageName !== undefined) {
      lines.push({
        text: truncateToWidth(color.textDim(`Package: ${sanitizeDisplaySegment(vm.packageName)}`), width, '…'),
      })
    }
    lines.push({
      text: color.textDim(`Source: ${vm.kind === 'plugin' ? 'Official plugin' : 'Action card'}`),
    })
    if (vm.status !== undefined) {
      lines.push({ text: truncateToWidth(`Status: ${this.statusPaint(vm, vm.status)}`, width, '…') })
    }
    if (vm.lookupProblem !== undefined) {
      lines.push({ text: color.textDim(`Lookup: ${vm.lookupProblem}`) })
    }
    const description = rawText(vm.description)
    if (description !== '') {
      lines.push({ text: color.textDim('Description:') })
      for (const line of wrapColored(description, width, color.text)) lines.push({ text: line })
    }
    if (vm.error !== undefined) {
      const error = rawText(vm.error)
      if (error !== '') {
        lines.push({ text: color.textDim('Error:') })
        for (const line of wrapColored(error, width, color.error)) lines.push({ text: line })
      }
    }
    if (vm.pendingBuilds.length > 0) {
      lines.push({ text: color.textDim(`Blocked scripts (${vm.pendingBuilds.length}):`) })
      for (const name of vm.pendingBuilds) {
        const clean = sanitizeDisplaySegment(name)
        for (const line of wrapColored(`  - ${clean}`, width, color.textDim)) lines.push({ text: line })
      }
    }
    return lines
  }

  private detailActionBar(
    entry: ActionCardOverlayEntry,
    actions: readonly OverlayAction[],
    width: number,
    row: number,
    hits: OverlayHit[],
  ): string {
    if (actions.length === 0) return ''
    this.actionCursor = ((this.actionCursor % actions.length) + actions.length) % actions.length
    const selectedIndex = this.actionCursor
    const selected = actions[selectedIndex]!
    const segments = actions.map((action, index) => {
      const label = sanitizeDisplaySegment(action.label)
      if (index !== selectedIndex) return { action, text: color.primary(label), prefix: '' }
      return { action, text: `${color.primary('> ')}${color.textStrong(label)}`, prefix: '> ' }
    })
    const total = (index: number): number => segments.slice(0, index + 1).reduce((sum, segment, position) =>
      sum + visibleWidth(position === 0 ? segment.text : `${color.textMuted(ESC_SPACING)}${segment.text}`), 0)
    if (total(segments.length - 1) <= width) {
      let line = ''
      let col = 0
      segments.forEach((segment, index) => {
        if (index > 0) {
          line += color.textMuted(ESC_SPACING)
          col += visibleWidth(ESC_SPACING)
        }
        const start = col
        col += visibleWidth(segment.text)
        line += segment.text
        hits.push({
          row,
          startCol: start,
          endCol: col,
          kind: 'action',
          cardId: entry.cardId,
          action: segment.action,
          identity: `action:${entry.cardId}:${segment.action.id}`,
        })
      })
      return line
    }
    const only = truncateToWidth(`${color.primary('> ')}${color.textStrong(sanitizeDisplaySegment(selected.label))}`, width, '…')
    hits.push({
      row,
      startCol: 0,
      endCol: Math.max(1, visibleWidth(only)),
      kind: 'action',
      cardId: entry.cardId,
      action: selected,
      identity: `action:${entry.cardId}:${selected.id}`,
    })
    return only
  }

  private layoutDetails(width: number, cap: number): OverlayLayout {
    const rows: string[] = []
    const hits: OverlayHit[] = []
    this.detailActionBarPainted = false
    if (cap === 0) return { rows, hits, bodyRows: 0, maxScroll: 0 }
    const entry = this.currentEntry()
    const actions = entry === undefined ? [] : detailsActionsOf(entry.viewModel)
    const hasBar = entry !== undefined && actions.length > 0
    const body = entry === undefined
      ? [{ text: truncateToWidth(color.textDim('No action cards in this session.'), width, '…') }]
      : this.detailLines(entry, width)
    if (cap === 1) {
      rows.push(this.footer(width, [], 0, hits))
      return { rows, hits, bodyRows: 0, maxScroll: 0 }
    }
    if (cap === 2) {
      rows.push(truncateToWidth(color.textStrong('Details'), width, '…'))
      rows.push(this.footer(width, [], 1, hits))
      return { rows, hits, bodyRows: 0, maxScroll: 0 }
    }
    if (cap === 3) {
      rows.push(truncateToWidth(color.textStrong('Details'), width, '…'))
      const first = body[0]
      if (first !== undefined) rows.push(first.text)
      rows.push(this.footer(width, [], rows.length, hits))
      return { rows, hits, bodyRows: first === undefined ? 0 : 1, maxScroll: 0 }
    }
    rows.push(truncateToWidth(color.textStrong('Details'), width, '…'))
    const bodyRows = Math.max(1, cap - 2 - (hasBar ? 1 : 0))
    const maxScroll = Math.max(0, body.length - bodyRows)
    this.scrollTop = Math.max(0, Math.min(maxScroll, this.scrollTop))
    for (let index = 0; index < bodyRows && index + this.scrollTop < body.length; index += 1) {
      rows.push(body[index + this.scrollTop]!.text)
    }
    if (hasBar && entry !== undefined) {
      this.detailActionBarPainted = true
      rows.push(this.detailActionBar(entry, actions, width, rows.length, hits))
    }
    const footerRow = rows.length
    rows.push(this.footer(
      width,
      [
        '↑↓ scroll',
        ...(hasBar ? ['Tab actions'] : []),
      ],
      footerRow,
      hits,
    ))
    return { rows, hits, bodyRows, maxScroll }
  }

  private layoutApprove(width: number, cap: number): OverlayLayout {
    const rows: string[] = []
    const hits: OverlayHit[] = []
    this.approveDecisionPainted = false
    this.syncApproveEvidence()
    if (cap === 0) return { rows, hits, bodyRows: 0, maxScroll: 0 }
    const entry = this.currentEntry()
    const vm = entry?.viewModel
    const body: BodyLine[] = []
    const required = new Set<string>()
    if (vm !== undefined) {
      const risk = rawText(APPROVE_RISK)
      for (const [index, line] of wrapTextWithAnsi(risk, Math.max(1, width)).entries()) {
        const evidence = `risk:${index}:${line}`
        required.add(evidence)
        body.push({
          text: color.warning(truncateToWidth(line, width, '…')),
          evidence,
        })
      }
      const title = sanitizeDisplaySegment(vm.title)
      const pkg = vm.packageName === undefined ? undefined : sanitizeDisplaySegment(vm.packageName)
      body.push({
        text: truncateToWidth(pkg === undefined ? color.textStrong(title) : `${color.textStrong(title)}${color.textDim(`  (${pkg})`)}`, width, '…'),
      })
      const builds = vm.pendingBuilds
      body.push({ text: color.textDim(`Install scripts awaiting approval (${builds.length}):`) })
      if (builds.length === 0) {
        body.push({ text: color.textDim('No install scripts remain pending.') })
      }
      for (const [buildIndex, name] of builds.entries()) {
        const clean = sanitizeDisplaySegment(name)
        for (const [lineIndex, line] of wrapTextWithAnsi(`  - ${clean}`, Math.max(1, width)).entries()) {
          const evidence = `build:${buildIndex}:${lineIndex}:${line}`
          required.add(evidence)
          body.push({
            text: color.textDim(truncateToWidth(line, width, '…')),
            evidence,
          })
        }
      }
      if (vm.status !== undefined && vm.inFlight) {
        body.push({ text: this.statusPaint(vm, vm.status) })
      }
      if (vm.error !== undefined) {
        const error = rawText(vm.error)
        if (error !== '') for (const line of wrapColored(error, width, color.error)) body.push({ text: line })
      }
    }
    this.approveEvidenceRequired = required
    for (const seen of [...this.approveEvidenceSeen]) {
      if (!required.has(seen)) this.approveEvidenceSeen.delete(seen)
    }
    if (cap < 4) {
      if (cap === 1) {
        rows.push(this.footer(width, [], 0, hits))
      } else {
        rows.push(truncateToWidth(color.textStrong('Approve build scripts'), width, '…'))
        if (cap === 3) {
          const first = body[0]
          if (first !== undefined) {
            rows.push(first.text)
            if (first.evidence !== undefined) this.approveEvidenceSeen.add(first.evidence)
          }
        }
        rows.push(this.footer(width, [], rows.length, hits))
      }
      return { rows, hits, bodyRows: 0, maxScroll: 0 }
    }
    rows.push(truncateToWidth(color.textStrong('Approve build scripts'), width, '…'))
    const bodyRows = Math.max(0, cap - 4)
    const maxScroll = Math.max(0, body.length - bodyRows)
    this.scrollTop = Math.max(0, Math.min(maxScroll, this.scrollTop))
    for (let index = 0; index < bodyRows && index + this.scrollTop < body.length; index += 1) {
      const line = body[index + this.scrollTop]!
      rows.push(line.text)
      if (line.evidence !== undefined) this.approveEvidenceSeen.add(line.evidence)
    }
    this.approveDecisionPainted = true
    const locked = vm?.inFlight === true
    const cancelText = this.optionRow('Cancel', this.approveFocus === 0, width)
    const allowText = this.optionRow('Allow', this.approveFocus === 1, width)
    if (!locked) {
      hits.push({
        row: rows.length,
        startCol: 0,
        endCol: Math.max(1, visibleWidth(cancelText)),
        kind: 'approve-cancel',
        identity: `approve-cancel:${entry?.cardId ?? ''}`,
      })
    }
    rows.push(cancelText)
    if (!locked && entry !== undefined && this.approveReady(entry.cardId)) {
      hits.push({
        row: rows.length,
        startCol: 0,
        endCol: Math.max(1, visibleWidth(allowText)),
        kind: 'approve-allow',
        identity: `approve-allow:${entry?.cardId ?? ''}`,
      })
    }
    rows.push(allowText)
    const footerRow = rows.length
    rows.push(this.footer(width, [], footerRow, hits))
    return { rows, hits, bodyRows, maxScroll }
  }

  private layout(width: number, maxRows: number): OverlayLayout {
    this.syncTarget()
    const safeWidth = Math.max(1, Math.floor(width))
    const cap = Math.max(0, Math.floor(maxRows))
    switch (this.view) {
      case 'cards': return this.layoutCards(safeWidth, cap)
      case 'actions': return this.layoutActions(safeWidth, cap)
      case 'details': return this.layoutDetails(safeWidth, cap)
      case 'approve': return this.layoutApprove(safeWidth, cap)
    }
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    const result = this.layout(safeWidth, this.maxRows)
    if (safeWidth !== this.paintedWidth || result.rows.length !== this.paintedRows) {
      this.pressed = undefined
    }
    this.paintedWidth = safeWidth
    this.paintedRows = result.rows.length
    this.paintedHits = result.hits
    this.paintedBodyRows = result.bodyRows
    this.paintedMaxScroll = result.maxScroll
    return result.rows
  }
}

// ── `/card` command registration ────────────────────────────────────────────

export interface ActionCardCommandDeps {
  readonly app: TuiApp | undefined
  readonly openPluginsWorkspace: () => CommandResult
  readonly registerTuiCommand: RegisterTuiCommand
}

type ParsedActionCardCommand =
  | { readonly kind: 'open' }
  | { readonly kind: 'details' | 'enable' | 'approve' | 'dismiss'; readonly cardId?: string }
  | { readonly kind: 'error'; readonly text: string }

function parseActionCardCommand(rawInput: string): ParsedActionCardCommand {
  const tokens = rawInput.trim().split(/\s+/u).filter(token => token !== '')
  if (tokens.length === 0) return { kind: 'open' }
  if (tokens.length > 2) return { kind: 'error', text: 'Usage: /card [enable|approve|dismiss|details] [cardId]' }
  const verb = tokens[0]!
  if (verb !== 'enable' && verb !== 'approve' && verb !== 'dismiss' && verb !== 'details') {
    return { kind: 'error', text: `Unknown /card subcommand "${verb}". Usage: /card [enable|approve|dismiss|details] [cardId]` }
  }
  return tokens[1] === undefined
    ? { kind: verb }
    : { kind: verb, cardId: tokens[1] }
}

/** Register `/card` and give the mounted surface the existing Settings
 * Plugins deep link for `Connect` and `Open Settings → Plugins`. */
export function registerActionCardsCommand(deps: ActionCardCommandDeps): void {
  deps.app?.setActionCardPluginOpener(deps.openPluginsWorkspace)
  deps.registerTuiCommand({
    name: 'card',
    description: 'Open Action Cards for this conversation',
    input: { hint: '[enable|approve|dismiss|details] [cardId]' },
    handler: async (invocation) => {
      const parsed = parseActionCardCommand(invocation.rawInput)
      if (parsed.kind === 'error') return { kind: 'error', text: parsed.text }
      const app = deps.app
      if (app === undefined) {
        return { kind: 'error', text: 'Action Cards are available only in the main Session.' }
      }
      if (parsed.kind === 'open') return app.openActionCardOverlay({ view: 'cards' })
      return app.runActionCardCommand(parsed)
    },
  })
}
