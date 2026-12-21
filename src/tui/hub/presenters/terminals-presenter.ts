/**
 * Terminals tab presenter for the Session Hub.
 *
 * Projects the Host terminal roster from the coordinator-owned view state and
 * owns only local presentation state: selection, scroll, the inline
 * confirmation and pointer hit map. The Host remains the sole authority for
 * terminal processes and input ownership.
 *
 * @module @xmoon76/dsh-pi-tui/tui/hub/presenters/terminals-presenter
 */

import { matchesKey, truncateToWidth, visibleWidth } from '@xmoon76/pi-tui'
import type { TuiMouseEvent, TuiMouseEventResult } from '@xmoon76/pi-tui'
import type { WebTerminalId, WebTerminalInfo } from '@deepseek-ai/dsh-api-terminal-controller/types'
import type { TaskBrowserViewState } from '../../../app/surface/task-runtime.ts'
import type { TaskPanelItem } from '../../../app/surface/task-presentation.ts'
import type { SessionHubTerminalsViewState } from '../../../app/surface/session-hub-presentation-port.ts'
import { componentKeymap } from '../../keybindings/component-keymap.ts'
import {
  TERMINAL_ATTACH_DETACH_LABEL,
  TERMINAL_OPEN_FULLSCREEN_LABEL,
} from '../../keybindings/hints.ts'
import { ACTION_BAR_SEPARATOR } from '../../presentation/action-bar.ts'
import { sanitizeDisplaySegment, sanitizeDisplayText } from '../../presentation/terminal-text.ts'
import { color } from '../../theme/runtime.ts'
import { renderHubActionBar } from '../action-bar.ts'
import type {
  HubActionBar,
  HubActionSegment,
  HubActionTarget,
  HubContentHit,
  HubPreview,
  HubPriorityRow,
  HubRenderResult,
  HubTabPresenter,
  HubTerminalsHost,
} from '../types.ts'
import { selectPrioritized } from './work-presenter.ts'

type ConfirmState =
  | { readonly kind: 'close'; readonly terminalId: WebTerminalId }
  | { readonly kind: 'handBack'; readonly terminalId: WebTerminalId }

const POINTER = '>'
const STATUS_MARKER = '‣'

function titleOf(info: WebTerminalInfo): string {
  const title = sanitizeDisplaySegment(info.title).trim()
  return title === '' ? 'Untitled terminal' : title
}

function statusOf(info: WebTerminalInfo): string {
  if (info.state === 'running') return color.primary(`${STATUS_MARKER} Running`)
  if (info.state === 'exited') {
    return color.textDim(info.exitCode === null ? `${STATUS_MARKER} Exited` : `${STATUS_MARKER} Exited (${info.exitCode})`)
  }
  return color.error(info.exitCode === null ? `${STATUS_MARKER} Failed` : `${STATUS_MARKER} Failed (${info.exitCode})`)
}

function truncatePlain(text: string, width: number, ellipsis = '…'): string {
  return truncateToWidth(text, width, ellipsis).replaceAll('\x1b[0m', '')
}

export function elideMiddlePath(path: string, maxWidth: number): string {
  const width = Math.max(0, Math.floor(maxWidth))
  if (width === 0 || path === '') return ''
  if (visibleWidth(path) <= width) return path
  if (width < 8) return truncatePlain(path, width)
  const separator = path.includes('/') ? '/' : path.includes('\\') ? '\\' : ''
  if (separator === '') return truncatePlain(path, width)
  const parts = path.split(separator).filter(part => part !== '')
  if (parts.length < 2) return truncatePlain(path, width)
  const head = `${path.startsWith(separator) ? separator : ''}${parts[0]}`
  const tail = parts[parts.length - 1]!
  const candidate = `${head}${separator}…${separator}${tail}`
  if (visibleWidth(candidate) <= width) return candidate
  const tailBudget = width - visibleWidth(head) - 2 * visibleWidth(separator) - 1
  if (tailBudget >= 2) {
    return `${head}${separator}…${separator}${truncatePlain(tail, tailBudget)}`
  }
  return truncatePlain(path, width)
}

function canHandBack(terminal: WebTerminalInfo): boolean {
  return terminal.origin === 'agent' && terminal.control === 'user' && terminal.state === 'running'
}

export class TerminalsPresenter implements HubTabPresenter {
  readonly id = 'terminals' as const
  private state: SessionHubTerminalsViewState
  private selectedId: WebTerminalId | undefined
  private scroll = 0
  private lastPaintedIds: WebTerminalId[] = []
  private pendingConfirm: ConfirmState | undefined
  private lastRenderWidth = 0
  private hitMap: HubContentHit[] = []
  private itemPressed:
    | {
        readonly value: string
        readonly row: number
        readonly width: number
        readonly height: number
        readonly selectionOnly: boolean
      }
    | undefined
  private disposed = false
  private readonly host: HubTerminalsHost

  constructor(host: HubTerminalsHost, state?: SessionHubTerminalsViewState) {
    this.host = host
    this.state = state ?? { loading: true, items: [], canSplitRight: false, busy: false }
    this.resolveSelection()
  }

  setState(state: SessionHubTerminalsViewState): void {
    const previous = this.selectedTerminal()
    const previousIndex = previous === undefined
      ? 0
      : Math.max(0, this.state.items.findIndex(candidate => candidate.id === previous.id))
    this.state = state
    this.resolveSelection(previous, previousIndex)
    if (this.pendingConfirm !== undefined) {
      const target = state.items.find(candidate => candidate.id === this.pendingConfirm?.terminalId)
      if (target === undefined || (this.pendingConfirm.kind === 'handBack' && !canHandBack(target))) {
        this.pendingConfirm = undefined
      }
    }
  }

  private resolveSelection(previous?: WebTerminalInfo, previousIndex = 0): void {
    const items = this.state.items
    if (items.length === 0) {
      this.selectedId = undefined
      return
    }
    if (this.state.preferredTerminalId !== undefined && items.some(item => item.id === this.state.preferredTerminalId)) {
      this.selectedId = this.state.preferredTerminalId
      return
    }
    if (previous !== undefined && items.some(item => item.id === previous.id)) {
      this.selectedId = previous.id
      return
    }
    const index = Math.min(Math.max(0, previousIndex), items.length - 1)
    this.selectedId = items[index]!.id
  }

  private selectedTerminal(): WebTerminalInfo | undefined {
    if (this.state.items.length === 0) return undefined
    if (this.selectedId === undefined) return this.state.items[0]
    return this.state.items.find(terminal => terminal.id === this.selectedId) ?? this.state.items[0]
  }

  private fullscreenHint(): string {
    return componentKeymap.keyHint('tasks.open.fullscreen') || TERMINAL_OPEN_FULLSCREEN_LABEL
  }

  private canSplitRight(): boolean {
    return this.host.canSplitRight?.() ?? this.state.canSplitRight
  }

  private mainLine(terminal: WebTerminalInfo, selected: boolean, width: number): string {
    const title = titleOf(terminal)
    const pointerStyled = selected ? `${color.primary(POINTER)} ` : '  '
    const status = statusOf(terminal)
    const chips: string[] = []
    if (terminal.origin === 'agent') {
      chips.push(color.textMuted('[agent]'))
      if (terminal.control === 'user') chips.push(color.warning('[user control]'))
    }
    const fullRight = chips.length === 0
      ? status
      : `${chips.join(ACTION_BAR_SEPARATOR)}${ACTION_BAR_SEPARATOR}${status}`
    const prefixWidth = 2
    const minGap = 2
    let right = fullRight
    if (prefixWidth + minGap + visibleWidth(right) > width) right = status
    const rightWidth = visibleWidth(right)
    if (prefixWidth + minGap + rightWidth <= width) {
      const budget = width - prefixWidth - minGap - rightWidth
      const titleText = budget > 0 ? truncatePlain(title, budget) : ''
      const paintedTitle = selected ? color.textStrong(titleText) : color.text(titleText)
      const gap = Math.max(minGap, width - prefixWidth - visibleWidth(titleText) - rightWidth)
      return truncateToWidth(`${pointerStyled}${paintedTitle}${' '.repeat(gap)}${right}`, width, '…')
    }
    if (prefixWidth + rightWidth <= width) {
      const gap = Math.max(0, width - prefixWidth - rightWidth)
      return truncateToWidth(`${pointerStyled}${' '.repeat(gap)}${right}`, width, '…')
    }
    return truncateToWidth(`${pointerStyled}${right}`, width, '…')
  }

  private detailLine(terminal: WebTerminalInfo, width: number): string {
    const shell = sanitizeDisplaySegment(terminal.shell.name || terminal.shell.path)
    const cwd = sanitizeDisplaySegment(terminal.cwd)
    const dims = `${terminal.cols}×${terminal.rows}`
    const prefix = '  '
    const separatorWidth = visibleWidth(ACTION_BAR_SEPARATOR)
    const available = width - visibleWidth(prefix) - visibleWidth(dims) - 2 * separatorWidth
    const full = `${prefix}${shell}${ACTION_BAR_SEPARATOR}${cwd}${ACTION_BAR_SEPARATOR}${dims}`
    if (available < 2) return color.textDim(truncatePlain(full, width))
    const shellBudget = Math.min(visibleWidth(shell), Math.max(1, available - 1))
    const shellText = truncatePlain(shell, shellBudget)
    const cwdBudget = Math.max(1, available - visibleWidth(shellText))
    const cwdText = elideMiddlePath(cwd, cwdBudget)
    return color.textDim(truncatePlain(
      `${prefix}${shellText}${ACTION_BAR_SEPARATOR}${cwdText}${ACTION_BAR_SEPARATOR}${dims}`,
      width,
    ))
  }

  private itemRows(terminal: WebTerminalInfo, selected: boolean, width: number): readonly [string, string] {
    return [this.mainLine(terminal, selected, width), this.detailLine(terminal, width)]
  }

  private failureRow(width: number): HubPriorityRow {
    return {
      line: truncateToWidth(
        `${color.error('✗ ')}${color.text(sanitizeDisplayText(this.state.failure ?? ''))}`,
        width,
        '…',
      ),
      priority: 2.5,
      hit: { kind: 'inert' },
    }
  }

  private emptyRows(width: number): HubPriorityRow[] {
    if (this.state.loading) {
      return [{
        line: color.textDim(truncatePlain('Loading terminals…', width)),
        priority: 2,
        hit: { kind: 'inert' },
      }]
    }
    return [
      {
        line: color.textDim(truncatePlain('No terminals in this session.', width)),
        priority: 2,
        hit: { kind: 'inert' },
      },
      {
        line: color.textMuted(truncatePlain(
          `Press n to create one · ${TERMINAL_ATTACH_DETACH_LABEL} detaches once attached.`,
          width,
        )),
        priority: 2.5,
        hit: { kind: 'inert' },
      },
    ]
  }

  private confirmPromptLine(confirm: ConfirmState, width: number): string {
    const terminal = this.state.items.find(candidate => candidate.id === confirm.terminalId)
    const title = terminal === undefined ? 'this terminal' : titleOf(terminal)
    if (confirm.kind === 'handBack') {
      const prefix = 'Hand back "'
      const suffix = '" to the Agent?'
      const fixed = visibleWidth(prefix) + visibleWidth(suffix)
      if (width > fixed) {
        const clipped = truncatePlain(title, width - fixed)
        return color.textStrong(`${prefix}${clipped}${suffix}`)
      }
      return truncateToWidth(color.textStrong(`Hand back "${title}" to the Agent?`), width, '…')
    }
    const prefix = 'Close "'
    const suffix = '"?'
    const baseFixed = visibleWidth(prefix) + visibleWidth(suffix)
    const explanation = ' Terminates the running process.'
    const helpFixed = baseFixed + visibleWidth(explanation)
    if (terminal?.state === 'running' && width > helpFixed) {
      const clipped = truncatePlain(title, width - helpFixed)
      return `${color.warning('Close')} ${color.textStrong(`"${clipped}"`)}${color.warning('?')}${color.textDim(explanation)}`
    }
    if (width > baseFixed) {
      const clipped = truncatePlain(title, width - baseFixed)
      return `${color.warning('Close')} ${color.textStrong(`"${clipped}"`)}${color.warning('?')}`
    }
    return truncateToWidth(
      `${color.warning('Close')} ${color.textStrong(`"${title}"`)}${color.warning('?')}`,
      width,
      '…',
    )
  }

  private renderBody(width: number, maxRows: number): HubRenderResult {
    this.hitMap = []
    const lines: string[] = []
    const hits: HubContentHit[] = []
    if (this.state.items.length === 0) {
      const rows: HubPriorityRow[] = []
      if (this.state.failure !== undefined) rows.push(this.failureRow(width))
      else rows.push(...this.emptyRows(width))
      if (this.pendingConfirm !== undefined) {
        rows.push({
          line: this.confirmPromptLine(this.pendingConfirm, width),
          priority: 1.5,
          hit: { kind: 'inert' },
        })
      }
      const kept = selectPrioritized(rows, Math.max(1, maxRows))
      for (const row of kept) {
        lines.push(row.line)
        hits.push(row.hit ?? { kind: 'inert' })
      }
      this.lastPaintedIds = []
      this.hitMap = hits
      return { lines, hits }
    }
    const confirmPrompt = this.pendingConfirm === undefined
      ? undefined
      : this.confirmPromptLine(this.pendingConfirm, width)
    const chrome = (this.state.failure === undefined ? 0 : 1) + (confirmPrompt === undefined ? 0 : 1)
    const available = maxRows - chrome
    if (available < 2) {
      const kept = this.minimalRows(width, maxRows)
      for (const row of kept) {
        lines.push(row.line)
        hits.push(row.hit ?? { kind: 'inert' })
      }
      this.lastPaintedIds = []
      this.hitMap = hits
      return { lines, hits }
    }
    if (this.state.failure !== undefined) {
      const failure = this.failureRow(width)
      lines.push(failure.line)
      hits.push({ kind: 'inert' })
    }
    const selected = this.selectedTerminal()
    const selectedIndex = selected === undefined
      ? 0
      : Math.max(0, this.state.items.findIndex(candidate => candidate.id === selected.id))
    const itemCount = Math.max(1, Math.min(this.state.items.length, Math.floor(available / 2)))
    if (selectedIndex < this.scroll) this.scroll = selectedIndex
    else if (selectedIndex >= this.scroll + itemCount) this.scroll = selectedIndex - itemCount + 1
    this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, this.state.items.length - itemCount)))
    const start = this.scroll
    const end = Math.min(this.state.items.length, start + itemCount)
    const paintedIds: WebTerminalId[] = []
    for (let index = start; index < end; index += 1) {
      const terminal = this.state.items[index]!
      paintedIds.push(terminal.id)
      const [main, sub] = this.itemRows(terminal, terminal.id === selected?.id, width)
      lines.push(main)
      hits.push({ kind: 'item', value: terminal.id })
      lines.push(sub)
      hits.push({ kind: 'item', value: terminal.id })
    }
    if (confirmPrompt !== undefined) {
      lines.push(confirmPrompt)
      hits.push({ kind: 'inert' })
    }
    while (lines.length > maxRows) {
      lines.pop()
      hits.pop()
    }
    this.lastPaintedIds = paintedIds
    this.hitMap = hits
    return { lines, hits }
  }

  render(width: number, maxRows: number): HubRenderResult {
    const safeWidth = Math.max(1, Math.floor(width))
    this.lastRenderWidth = safeWidth
    return this.renderBody(safeWidth, Math.max(1, Math.floor(maxRows)))
  }

  minimalRows(width: number, maxRows?: number): readonly HubPriorityRow[] {
    const safeWidth = Math.max(1, Math.floor(width))
    const rows: HubPriorityRow[] = []
    if (this.state.failure !== undefined) rows.push(this.failureRow(safeWidth))
    if (this.state.items.length === 0) {
      if (this.state.failure === undefined) rows.push(...this.emptyRows(safeWidth))
    } else {
      const selected = this.selectedTerminal()
      if (selected !== undefined) {
        const [main, sub] = this.itemRows(selected, true, safeWidth)
        rows.push({ line: main, priority: 1, hit: { kind: 'item', value: selected.id } })
        rows.push({ line: sub, priority: 6, hit: { kind: 'item', value: selected.id } })
      }
    }
    if (this.pendingConfirm !== undefined) {
      rows.push({
        line: this.confirmPromptLine(this.pendingConfirm, safeWidth),
        priority: 1.5,
        hit: { kind: 'inert' },
      })
    }
    return maxRows === undefined ? rows : selectPrioritized(rows, maxRows)
  }

  preview(width: number, maxRows: number): HubPreview | undefined {
    const terminal = this.selectedTerminal()
    if (terminal === undefined) return undefined
    const safeWidth = Math.max(1, Math.floor(width))
    const title = titleOf(terminal)
    const lines: string[] = [
      `${color.textDim('Preview · ')}${color.textStrong(truncateToWidth(title, Math.max(1, safeWidth - 10), '…'))}`,
    ]
    const push = (text: string, tone: (value: string) => string = color.text): void => {
      lines.push(truncateToWidth(tone(sanitizeDisplayText(text)), safeWidth, '…'))
    }
    push(`Title: ${title}`)
    push(`Shell: ${sanitizeDisplaySegment(terminal.shell.name || terminal.shell.path)}`)
    push(`Directory: ${sanitizeDisplaySegment(terminal.cwd)}`)
    push(`Size: ${terminal.cols}×${terminal.rows}`)
    lines.push(truncateToWidth(`${color.textDim('State: ')}${statusOf(terminal)}`, safeWidth, '…'))
    push(`Origin / Control: ${terminal.origin} / ${terminal.control}`)
    push(`ID: ${terminal.id}`)
    const hint = `${TERMINAL_ATTACH_DETACH_LABEL} detach${this.canSplitRight()
      ? ` · ${this.fullscreenHint()} fullscreen`
      : ''}`
    push(hint, color.textDim)
    return { lines: lines.slice(0, Math.max(1, maxRows)) }
  }

  noteMinimalPainted(_hits: readonly HubContentHit[]): void {
    this.itemPressed = undefined
    this.hitMap = []
    this.lastRenderWidth = 0
  }

  actionBar(width: number, clickable: boolean): HubActionBar {
    if (this.pendingConfirm !== undefined) {
      return renderHubActionBar([
        { text: 'y confirm', priority: 900, target: { id: 'confirm-y', role: 'primary' } },
        { text: 'n cancel', priority: 800, target: { id: 'confirm-n', role: 'secondary' } },
        { text: 'Esc cancel', priority: 1000, target: { id: 'confirm-esc', role: 'secondary' } },
      ], width, clickable)
    }
    if (this.state.busy) {
      return renderHubActionBar([
        { text: 'Esc close', priority: 1000, target: { id: 'close', role: 'secondary' } },
      ], width, clickable)
    }
    const selected = this.selectedTerminal()
    const fullscreenHint = this.fullscreenHint()
    const segments: HubActionSegment[] = []
    if (selected !== undefined && selected.state === 'running') {
      if (this.canSplitRight()) {
        segments.push({
          text: 'Enter open right',
          priority: 90,
          short: 'Enter',
          target: { id: 'attach', value: selected.id, role: 'primary' },
        })
        segments.push({
          text: `${fullscreenHint} fullscreen`,
          priority: 65,
          short: fullscreenHint,
          target: { id: 'attach-fullscreen', value: selected.id, role: 'secondary' },
        })
      } else {
        segments.push({
          text: 'Enter attach',
          priority: 90,
          short: 'Enter',
          target: { id: 'attach', value: selected.id, role: 'primary' },
        })
      }
    }
    segments.push({ text: 'n new', priority: 85, target: { id: 'create', role: 'primary' } })
    if (selected !== undefined && canHandBack(selected)) {
      segments.push({
        text: 'h hand back',
        priority: 70,
        short: 'h hand',
        target: { id: 'hand-back', value: selected.id, role: 'secondary' },
      })
    }
    if (selected !== undefined) {
      segments.push({
        text: 'x close',
        priority: 60,
        target: { id: 'close-terminal', value: selected.id, role: 'secondary' },
      })
    }
    if (this.state.items.length > 1) segments.push({ text: '↑↓ move', priority: 30 })
    if (this.host.tabSwitchAvailable?.() !== false) segments.push({ text: 'Tab switch', priority: 15 })
    segments.push({ text: 'Esc close', priority: 1000, target: { id: 'close', role: 'secondary' } })
    return renderHubActionBar(segments, width, clickable)
  }

  isActionCurrent(target: HubActionTarget): boolean {
    if (this.disposed) return false
    if (this.pendingConfirm !== undefined) {
      return target.id === 'confirm-y' || target.id === 'confirm-n' || target.id === 'confirm-esc'
    }
    if (target.id === 'close') return true
    if (this.state.busy) return false
    const selected = this.selectedTerminal()
    switch (target.id) {
      case 'attach':
        return selected !== undefined && selected.state === 'running'
          && target.value !== undefined && String(selected.id) === target.value
      case 'attach-fullscreen':
        return this.canSplitRight() && selected !== undefined && selected.state === 'running'
          && target.value !== undefined && String(selected.id) === target.value
      case 'create':
        return true
      case 'hand-back':
        return selected !== undefined && canHandBack(selected)
          && target.value !== undefined && String(selected.id) === target.value
      case 'close-terminal':
        return selected !== undefined && target.value !== undefined && String(selected.id) === target.value
      default:
        return false
    }
  }

  activateAction(target: HubActionTarget): void {
    if (!this.isActionCurrent(target)) return
    switch (target.id) {
      case 'confirm-y':
        this.confirmPending()
        break
      case 'confirm-n':
      case 'confirm-esc':
        this.cancelConfirm()
        break
      case 'close':
        this.host.onCancel()
        break
      case 'attach': {
        const selected = this.selectedTerminal()
        if (selected !== undefined && selected.state === 'running') this.host.onAttach?.(selected.id)
        break
      }
      case 'attach-fullscreen': {
        const selected = this.selectedTerminal()
        if (this.canSplitRight() && selected !== undefined && selected.state === 'running') {
          this.host.onAttach?.(selected.id, { forceFullscreen: true })
        }
        break
      }
      case 'create':
        this.host.onCreate?.()
        break
      case 'hand-back': {
        const selected = this.selectedTerminal()
        if (selected !== undefined && canHandBack(selected)) this.requestHandBack(selected)
        break
      }
      case 'close-terminal': {
        const selected = this.selectedTerminal()
        if (selected !== undefined) this.promptConfirm({ kind: 'close', terminalId: selected.id })
        break
      }
      default:
        break
    }
  }

  private promptConfirm(confirm: ConfirmState): void {
    if (this.state.busy || this.pendingConfirm !== undefined) return
    this.pendingConfirm = confirm
  }

  private cancelConfirm(): void {
    this.pendingConfirm = undefined
  }

  private confirmPending(): void {
    const confirm = this.pendingConfirm
    if (confirm === undefined) return
    this.pendingConfirm = undefined
    if (confirm.kind === 'close') this.host.onClose?.(confirm.terminalId)
    else this.host.onHandBackConfirm?.(confirm.terminalId)
  }

  private requestHandBack(terminal: WebTerminalInfo): void {
    if (this.state.busy || this.pendingConfirm !== undefined) return
    const host = this.host.onHandBack
    if (host === undefined) return
    const terminalId = terminal.id
    host(terminalId, (result) => {
      if (this.disposed || result !== 'confirm') return
      const target = this.state.items.find(candidate => candidate.id === terminalId)
      if (target === undefined || !canHandBack(target)) return
      this.pendingConfirm = { kind: 'handBack', terminalId }
      this.host.requestRender()
    })
  }

  private move(delta: number): void {
    const items = this.state.items
    if (items.length === 0) return
    const selected = this.selectedTerminal()
    const current = selected === undefined ? -1 : items.findIndex(item => item.id === selected.id)
    const index = Math.min(items.length - 1, Math.max(0, (current < 0 ? 0 : current) + delta))
    this.selectedId = items[index]!.id
  }

  private page(direction: -1 | 1): void {
    const items = this.state.items
    if (items.length === 0) return
    const step = Math.max(1, this.lastPaintedIds.length || 1)
    this.move(direction * step)
  }

  private attachSelected(options?: { readonly forceFullscreen?: boolean }): void {
    const selected = this.selectedTerminal()
    if (selected === undefined || selected.state !== 'running') return
    if (options?.forceFullscreen === true && !this.canSplitRight()) return
    this.host.onAttach?.(selected.id, options)
  }

  handleInput(data: string): boolean {
    this.itemPressed = undefined
    if (this.disposed) return false
    if (this.pendingConfirm !== undefined) {
      if (matchesKey(data, 'y') || data === 'Y') {
        this.confirmPending()
        return true
      }
      if (matchesKey(data, 'n') || data === 'N'
        || componentKeymap.matches(data, 'tasks.search.exit') || matchesKey(data, 'escape')) {
        this.cancelConfirm()
        return true
      }
      return true
    }
    if (componentKeymap.matches(data, 'tasks.search.exit') || matchesKey(data, 'escape')) return false
    if (matchesKey(data, 'q') || data === 'Q') {
      this.host.onCancel()
      return true
    }
    if (this.state.busy) return true
    if (componentKeymap.matches(data, 'tasks.cursorUp') || matchesKey(data, 'k')) {
      this.move(-1)
      return true
    }
    if (componentKeymap.matches(data, 'tasks.cursorDown') || matchesKey(data, 'j')) {
      this.move(1)
      return true
    }
    if (componentKeymap.matches(data, 'tasks.pageUp')) {
      this.page(-1)
      return true
    }
    if (componentKeymap.matches(data, 'tasks.pageDown')) {
      this.page(1)
      return true
    }
    if (componentKeymap.matches(data, 'tasks.open') || matchesKey(data, 'a')) {
      this.attachSelected()
      return true
    }
    if (componentKeymap.matches(data, 'tasks.open.fullscreen')) {
      this.attachSelected({ forceFullscreen: true })
      return true
    }
    if (matchesKey(data, 'n') || data === 'N') {
      this.host.onCreate?.()
      return true
    }
    if (matchesKey(data, 'h') || data === 'H') {
      const selected = this.selectedTerminal()
      if (selected !== undefined && canHandBack(selected)) this.requestHandBack(selected)
      return true
    }
    if (matchesKey(data, 'x') || data === 'X' || matchesKey(data, 'd') || data === 'D') {
      const selected = this.selectedTerminal()
      if (selected !== undefined) this.promptConfirm({ kind: 'close', terminalId: selected.id })
      return true
    }
    return true
  }

  handleMouse(event: TuiMouseEvent, lineIndex: number): TuiMouseEventResult | undefined {
    if (this.disposed) return undefined
    if (event.width !== this.lastRenderWidth) return undefined
    const hit = this.hitMap[lineIndex]
    if (hit === undefined || hit.value === undefined) return undefined
    if (this.state.busy || this.pendingConfirm !== undefined) return undefined
    if (event.type === 'wheel') {
      if (!event.wheelDelta) return undefined
      this.move(event.wheelDelta < 0 ? -1 : 1)
      return { handled: true, render: true }
    }
    if (event.button !== 'left' || (event.type !== 'press' && event.type !== 'click')) return undefined
    const terminal = this.state.items.find(candidate => String(candidate.id) === hit.value)
    if (terminal === undefined) return undefined
    if (event.type === 'press') {
      const selected = this.selectedTerminal()
      const selectionOnly = selected?.id !== terminal.id
      this.selectedId = terminal.id
      this.itemPressed = {
        value: hit.value,
        row: lineIndex,
        width: event.width,
        height: event.height,
        selectionOnly,
      }
      return { handled: true, focus: true }
    }
    const pressed = this.itemPressed
    this.itemPressed = undefined
    if (pressed === undefined || pressed.value !== hit.value || pressed.row !== lineIndex
      || pressed.width !== event.width || pressed.height !== event.height) return undefined
    if (pressed.selectionOnly) return { handled: true }
    if (terminal.state === 'running') this.host.onAttach?.(terminal.id)
    return { handled: true }
  }

  getViewState(): TaskBrowserViewState {
    return {
      mode: 'full',
      openedFrom: 'command',
      scope: 'all',
      typeFilter: null,
      searchMode: false,
      searchQuery: '',
      selectedId: this.selectedTerminal() === undefined ? null : String(this.selectedTerminal()!.id),
      expandedIds: new Set(),
      collapsedIds: new Set(),
    }
  }

  visibleItems(): readonly TaskPanelItem[] {
    return []
  }

  viewportItems(): readonly TaskPanelItem[] {
    return []
  }

  locksTab(): boolean {
    return this.pendingConfirm !== undefined || this.state.busy
  }

  blocksOutsideInput(): boolean {
    return this.pendingConfirm !== undefined || this.state.busy
  }

  invalidate(): void {
    this.itemPressed = undefined
    this.hitMap = []
  }

  setFocused(_value: boolean): void {}

  dispose(): void {
    this.disposed = true
    this.itemPressed = undefined
    this.hitMap = []
    this.pendingConfirm = undefined
  }
}
