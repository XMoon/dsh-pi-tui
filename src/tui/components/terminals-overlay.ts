/**
 * The ONE PiTui `/terminals` management overlay.
 *
 * It projects the live Host terminal roster from the semantic `TerminalPort`
 * and owns only local view state (cursor, scroll, inline confirmation,
 * single-flight busy state). The Host remains the sole authority for terminal
 * processes and input ownership; closing the overlay only releases the
 * watch stream and never closes a Host terminal.
 *
 * @module @xmoon76/dsh-pi-tui/tui/components/terminals-overlay
 */

import { randomUUID } from 'node:crypto'
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@xmoon76/pi-tui'
import type { WebTerminalId, WebTerminalInfo } from '@deepseek-ai/dsh-api-terminal-controller/types'
import type { OwnedRunner } from '../../tui-app.ts'
import type { TerminalPort } from '../../runtime/terminal-port.ts'
import type { CompanionOpenResult } from '../../app/companion/open-router.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import type { TerminalAttachResult } from '../terminal/attach-session.ts'
import { color } from '../theme/runtime.ts'
import { sanitizeDisplaySegment, sanitizeDisplayText } from '../presentation/terminal-text.ts'
import {
  TERMINAL_ATTACH_DETACH_LABEL,
  TERMINAL_OPEN_FULLSCREEN_KEY,
  TERMINAL_OPEN_FULLSCREEN_LABEL,
} from '../keybindings/hints.ts'
import {
  ACTION_BAR_SEPARATOR,
  layoutActionBarRow,
  type ActionBarSegment,
} from '../presentation/action-bar.ts'

export interface TerminalsAttachOptions {
  readonly forceFullscreen?: boolean
  readonly title?: string
  readonly cwd?: string
}

export type TerminalsAttachOutcome =
  | {
      readonly kind: 'fullscreen'
      readonly outcome: { readonly ok: true; readonly value: TerminalAttachResult } | { readonly ok: false }
    }
  | { readonly kind: 'pane'; readonly result: CompanionOpenResult }

export interface TerminalsOverlayOpenOptions {
  readonly sessionId: string
  readonly port: TerminalPort
  readonly attachTerminal: (
    terminalId: WebTerminalId,
    options?: TerminalsAttachOptions,
  ) => Promise<TerminalsAttachOutcome>
  readonly notify: (text: string, kind?: 'info' | 'error') => void
  readonly canSplitRight?: () => boolean
}

export interface TerminalsOverlayOptions extends TerminalsOverlayOpenOptions {
  readonly close: () => void
  readonly requestRender: () => void
  readonly runOwned: OwnedRunner
}

type ConfirmState =
  | { readonly kind: 'close'; readonly terminalId: WebTerminalId }
  | { readonly kind: 'handBack'; readonly terminalId: WebTerminalId }

type HitKind = 'terminal' | 'esc' | 'confirm-y' | 'confirm-n' | 'attach' | 'attach-fullscreen' | 'create' | 'handBack' | 'close'

interface PaintedHit {
  readonly row: number
  readonly startCol: number
  readonly endCol: number
  readonly identity: string
  readonly kind: HitKind
  readonly terminalId?: WebTerminalId
}

interface PressedHit {
  readonly x: number
  readonly y: number
  readonly identity: string
}

interface BodyLine {
  readonly text: string
  readonly terminal?: WebTerminalInfo
  readonly identity?: string
}

interface TerminalActionSegment extends ActionBarSegment {
  readonly hit?: HitKind
}

interface OverlayLayout {
  readonly rows: string[]
  readonly hits: PaintedHit[]
}

const CREATE_COLS = 80
const CREATE_ROWS = 24

function titleOf(info: WebTerminalInfo): string {
  const title = sanitizeDisplaySegment(info.title).trim()
  return title === '' ? 'Untitled terminal' : title
}

function statusOf(info: WebTerminalInfo): string {
  if (info.state === 'running') return color.primary('running')
  if (info.state === 'exited') {
    return color.textDim(info.exitCode === null ? 'exited' : `exited (${info.exitCode})`)
  }
  return color.error(info.exitCode === null ? 'failed' : `failed (${info.exitCode})`)
}

function truncatePlain(text: string, width: number, ellipsis = '…'): string {
  return truncateToWidth(text, width, ellipsis).replaceAll('\x1b[0m', '')
}

function elideMiddlePath(path: string, maxWidth: number): string {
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

export class TerminalsOverlay implements Component {
  readonly capturesViewportInput = true
  private readonly host: TerminalsOverlayOptions
  private readonly watchAbort = new AbortController()
  private terminals: readonly WebTerminalInfo[] = []
  private cursorId: WebTerminalId | undefined
  private confirm: ConfirmState | undefined
  private busy = false
  private failure: string | undefined
  private disposed = false
  private maxRows = 1
  private scrollTop = 0
  private paintedWidth = 0
  private paintedRows = 0
  private paintedHits: readonly PaintedHit[] = []
  private pressed: PressedHit | undefined

  constructor(options: TerminalsOverlayOptions) {
    this.host = options
    this.host.runOwned('terminals watch', () => this.watchTerminals(), {
      isCancellation: () => this.disposed || this.watchAbort.signal.aborted,
      onError: (error) => {
        if (this.disposed) return
        this.failure = `Terminal list unavailable: ${sanitizeDisplayText(safeErrorMessage(error))}`
        this.invalidatePaint()
        this.host.requestRender()
      },
    })
  }

  setMaxRows(rows: number): void {
    const next = Math.max(0, Math.floor(rows))
    if (next === this.maxRows) return
    this.maxRows = next
    this.invalidatePaint()
  }

  invalidate(): void {
    this.invalidatePaint()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.watchAbort.abort()
    this.paintedHits = []
    this.pressed = undefined
    this.terminals = []
    this.confirm = undefined
  }

  handleInput(data: string): void {
    if (this.disposed) return
    if (this.confirm !== undefined) {
      if (matchesKey(data, 'y')) {
        this.confirmPending()
        return
      }
      if (matchesKey(data, 'n') || matchesKey(data, 'escape')) {
        this.confirm = undefined
        this.invalidatePaint()
        this.host.requestRender()
        return
      }
      return
    }
    if (matchesKey(data, 'escape') || matchesKey(data, 'q')) {
      this.host.close()
      return
    }
    if (this.busy) return
    if (matchesKey(data, 'up') || matchesKey(data, 'k')) {
      this.moveCursor(-1)
      return
    }
    if (matchesKey(data, 'down') || matchesKey(data, 'j')) {
      this.moveCursor(1)
      return
    }
    const selected = this.selectedTerminal()
    if (matchesKey(data, 'enter') || matchesKey(data, 'a')) {
      if (selected !== undefined && selected.state === 'running') this.attach(selected)
      return
    }
    if (selected !== undefined && selected.state === 'running' && matchesKey(data, TERMINAL_OPEN_FULLSCREEN_KEY)) {
      this.attach(selected, { forceFullscreen: true })
      return
    }
    if (matchesKey(data, 'n')) {
      this.createTerminal()
      return
    }
    if (matchesKey(data, 'h')) {
      if (selected !== undefined && this.canHandBack(selected)) this.requestHandBack(selected)
      return
    }
    if (matchesKey(data, 'x') || matchesKey(data, 'd')) {
      if (selected !== undefined) this.promptConfirm({ kind: 'close', terminalId: selected.id })
    }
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
      const delta = event.wheelDelta ?? 0
      if (Number.isFinite(delta) && delta !== 0 && this.confirm === undefined && !this.busy) {
        this.moveCursor(delta > 0 ? 1 : -1)
        return { handled: true, render: true }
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
    this.activateHit(hit)
    return { handled: true, render: true }
  }

  render(width: number): string[] {
    if (this.disposed) return []
    const available = Math.max(1, Math.floor(width))
    const layout = this.layout(available)
    if (available !== this.paintedWidth || layout.rows.length !== this.paintedRows) {
      this.pressed = undefined
    }
    this.paintedWidth = available
    this.paintedRows = layout.rows.length
    this.paintedHits = layout.hits
    return layout.rows
  }

  private async watchTerminals(): Promise<void> {
    for await (const terminals of this.host.port.watch(this.host.sessionId, this.watchAbort.signal)) {
      if (this.disposed) return
      this.setTerminals(terminals)
    }
  }

  private setTerminals(terminals: readonly WebTerminalInfo[]): void {
    const previous = this.selectedTerminal()
    const previousIndex = previous === undefined
      ? 0
      : Math.max(0, this.terminals.findIndex(candidate => candidate.id === previous.id))
    this.terminals = terminals.map(terminal => ({ ...terminal }))
    this.failure = undefined
    if (this.terminals.length === 0) {
      this.cursorId = undefined
      this.confirm = undefined
    } else {
      if (this.cursorId === undefined || !this.terminals.some(candidate => candidate.id === this.cursorId)) {
        const index = Math.min(Math.max(0, previousIndex), this.terminals.length - 1)
        this.cursorId = this.terminals[index]!.id
      }
      if (this.confirm !== undefined && !this.terminals.some(candidate => candidate.id === this.confirm?.terminalId)) {
        this.confirm = undefined
      }
    }
    this.invalidatePaint()
    this.host.requestRender()
  }

  private selectedTerminal(): WebTerminalInfo | undefined {
    if (this.terminals.length === 0) return undefined
    if (this.cursorId === undefined) return this.terminals[0]
    return this.terminals.find(terminal => terminal.id === this.cursorId) ?? this.terminals[0]
  }

  private moveCursor(delta: number): void {
    if (this.terminals.length === 0) return
    const selected = this.selectedTerminal()
    const current = selected === undefined ? -1 : this.terminals.findIndex(terminal => terminal.id === selected.id)
    const index = Math.min(this.terminals.length - 1, Math.max(0, (current < 0 ? 0 : current) + delta))
    const next = this.terminals[index]
    if (next === undefined || this.cursorId === next.id) return
    this.cursorId = next.id
    this.invalidatePaint()
    this.host.requestRender()
  }

  private canHandBack(terminal: WebTerminalInfo): boolean {
    return terminal.origin === 'agent' && terminal.control === 'user' && terminal.state === 'running'
  }

  private promptConfirm(confirm: ConfirmState): void {
    this.confirm = confirm
    this.invalidatePaint()
    this.host.requestRender()
  }

  private confirmPending(): void {
    const confirm = this.confirm
    if (confirm === undefined) return
    this.confirm = undefined
    this.invalidatePaint()
    if (confirm.kind === 'close') {
      this.runAction('terminals close', () =>
        this.host.port.close(this.host.sessionId, confirm.terminalId, this.watchAbort.signal), () => {
        this.host.notify('Terminal closed.', 'info')
      })
      return
    }
    this.runAction('terminals hand back', () =>
      this.host.port.handBack(this.host.sessionId, confirm.terminalId, true, this.watchAbort.signal),
    (outcome) => {
      this.handleHandBackOutcome(outcome, confirm.terminalId)
    })
  }

  private requestHandBack(terminal: WebTerminalInfo): void {
    this.runAction('terminals hand back', () =>
      this.host.port.handBack(this.host.sessionId, terminal.id, false, this.watchAbort.signal),
    (outcome) => {
      this.handleHandBackOutcome(outcome, terminal.id)
    })
  }

  private handleHandBackOutcome(
    outcome: Awaited<ReturnType<TerminalPort['handBack']>>,
    terminalId: WebTerminalId,
  ): void {
    if (outcome === 'needs-confirmation') {
      this.promptConfirm({ kind: 'handBack', terminalId })
      return
    }
    if (outcome === 'returned') {
      this.host.notify('Terminal returned to the Agent.', 'info')
      return
    }
    this.host.notify('This terminal cannot be handed back right now.', 'info')
  }

  private createTerminal(): void {
    this.runAction('terminals create', async () => {
      const [environment, shells] = await Promise.all([
        this.host.port.environment(this.host.sessionId, this.watchAbort.signal),
        this.host.port.shells(this.host.sessionId, this.watchAbort.signal),
      ])
      const shellPath = shells[0]?.path
      return await this.host.port.create(this.host.sessionId, {
        id: randomUUID() as WebTerminalId,
        cols: Math.min(CREATE_COLS, environment.maxCols),
        rows: Math.min(CREATE_ROWS, environment.maxRows),
        ...(shellPath === undefined ? {} : { shellPath }),
      }, this.watchAbort.signal)
    }, (created) => {
      if (this.disposed) return
      this.cursorId = created.id
    })
  }

  private attach(terminal: WebTerminalInfo, options?: { readonly forceFullscreen?: boolean }): void {
    if (this.busy || this.disposed) return
    this.busy = true
    const host = this.host
    host.close()
    host.runOwned('companion open terminal', () => host.attachTerminal(terminal.id, {
      ...(options?.forceFullscreen === true ? { forceFullscreen: true } : {}),
      title: terminal.title,
      cwd: terminal.cwd,
    }), {
      onResult: (outcome) => {
        if (outcome.kind === 'fullscreen') host.notify(...attachNotice(terminal, outcome.outcome))
      },
      onError: (error) => {
        host.notify(`Terminal attach failed: ${sanitizeDisplayText(safeErrorMessage(error))}`, 'error')
      },
    })
  }

  private runAction<T>(
    label: string,
    task: () => Promise<T>,
    onSuccess: (value: T) => void,
  ): void {
    if (this.busy || this.disposed) return
    this.busy = true
    this.failure = undefined
    this.invalidatePaint()
    this.host.requestRender()
    this.host.runOwned(label, task, {
      isCancellation: () => this.disposed || this.watchAbort.signal.aborted,
      onResult: (value) => {
        try {
          onSuccess(value)
        } finally {
          this.finishAction()
        }
      },
      onError: (error) => {
        try {
          this.host.notify(`${label} failed: ${sanitizeDisplayText(safeErrorMessage(error))}`, 'error')
        } finally {
          this.finishAction()
        }
      },
      onCancel: () => {
        this.finishAction()
      },
    })
  }

  private finishAction(): void {
    if (this.disposed) return
    this.busy = false
    this.invalidatePaint()
    this.host.requestRender()
  }

  private activateHit(hit: PaintedHit): void {
    switch (hit.kind) {
      case 'esc':
        if (this.confirm !== undefined) {
          this.confirm = undefined
          this.invalidatePaint()
          this.host.requestRender()
        } else {
          this.host.close()
        }
        return
      case 'confirm-y':
        this.confirmPending()
        return
      case 'confirm-n':
        this.confirm = undefined
        this.invalidatePaint()
        this.host.requestRender()
        return
      case 'attach': {
        if (this.busy || this.confirm !== undefined) return
        const selected = this.selectedTerminal()
        if (selected !== undefined && selected.state === 'running') this.attach(selected)
        return
      }
      case 'attach-fullscreen': {
        if (this.busy || this.confirm !== undefined) return
        const selected = this.selectedTerminal()
        if (selected !== undefined && selected.state === 'running') this.attach(selected, { forceFullscreen: true })
        return
      }
      case 'create':
        if (this.busy || this.confirm !== undefined) return
        this.createTerminal()
        return
      case 'handBack': {
        if (this.busy || this.confirm !== undefined) return
        const selected = this.selectedTerminal()
        if (selected !== undefined && this.canHandBack(selected)) this.requestHandBack(selected)
        return
      }
      case 'close': {
        if (this.busy || this.confirm !== undefined) return
        const selected = this.selectedTerminal()
        if (selected !== undefined) this.promptConfirm({ kind: 'close', terminalId: selected.id })
        return
      }
      case 'terminal': {
        if (this.busy || this.confirm !== undefined || hit.terminalId === undefined) return
        const terminal = this.terminals.find(candidate => candidate.id === hit.terminalId)
        if (terminal === undefined) return
        if (this.selectedTerminal()?.id === terminal.id && terminal.state === 'running') {
          this.attach(terminal)
          return
        }
        this.cursorId = terminal.id
        this.invalidatePaint()
        this.host.requestRender()
        return
      }
    }
  }

  private resolveHit(x: number, y: number): PaintedHit | undefined {
    return this.paintedHits.find(hit => hit.row === y && x >= hit.startCol && x < hit.endCol)
  }

  private invalidatePaint(): void {
    this.paintedWidth = 0
    this.paintedRows = 0
    this.paintedHits = []
    this.pressed = undefined
  }

  private titleRow(width: number): string {
    const count = this.terminals.length
    const countText = `${count} terminal${count === 1 ? '' : 's'}`
    const left = color.textStrong('Terminals')
    const right = color.textMuted(countText)
    const gap = width - visibleWidth('Terminals') - visibleWidth(countText)
    if (gap < 1) return truncateToWidth(`${left}  ${right}`, width, '…')
    return `${left}${' '.repeat(gap)}${right}`
  }

  private mainLine(terminal: WebTerminalInfo, focused: boolean, width: number): string {
    const title = titleOf(terminal)
    const prefix = focused ? color.primary('> ') : '  '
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
      const paintedTitle = focused ? color.textStrong(titleText) : color.text(titleText)
      const gap = Math.max(minGap, width - prefixWidth - visibleWidth(titleText) - rightWidth)
      return truncateToWidth(`${prefix}${paintedTitle}${' '.repeat(gap)}${right}`, width, '…')
    }
    if (prefixWidth + rightWidth <= width) {
      const gap = Math.max(0, width - prefixWidth - rightWidth)
      return truncateToWidth(`${prefix}${' '.repeat(gap)}${right}`, width, '…')
    }
    return truncateToWidth(`${prefix}${right}`, width, '…')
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

  private buildBody(width: number): { readonly lines: BodyLine[]; readonly selectedLine: number } {
    const lines: BodyLine[] = []
    if (this.failure !== undefined) {
      lines.push({
        text: truncateToWidth(`${color.error('✗ ')}${color.text(sanitizeDisplayText(this.failure))}`, width, '…'),
      })
    }
    if (this.terminals.length === 0) {
      if (this.failure === undefined) {
        lines.push({ text: color.textDim(truncatePlain('No terminals in this session.', width)) })
        lines.push({
          text: color.textMuted(truncatePlain(
            `Press n to create one · ${TERMINAL_ATTACH_DETACH_LABEL} detaches once attached.`,
            width,
          )),
        })
      }
      return { lines, selectedLine: -1 }
    }
    const selected = this.selectedTerminal()
    let selectedLine = -1
    for (const terminal of this.terminals) {
      const focused = selected?.id === terminal.id
      if (focused) selectedLine = lines.length
      lines.push({
        text: this.mainLine(terminal, focused, width),
        terminal,
        identity: String(terminal.id),
      })
      lines.push({
        text: this.detailLine(terminal, width),
        terminal,
        identity: String(terminal.id),
      })
    }
    return { lines, selectedLine }
  }

  private actionHit(row: number, startCol: number, endCol: number, kind: HitKind): PaintedHit {
    return {
      row,
      startCol,
      endCol,
      identity: `${kind}:${row}:${startCol}:${endCol}`,
      kind,
    }
  }

  private registerWholeRowEscHit(row: number, width: number, hits: PaintedHit[]): void {
    if (width <= 0) return
    hits.push({
      row,
      startCol: 0,
      endCol: width,
      identity: `esc:${row}:0:${width}`,
      kind: 'esc',
    })
  }

  private paintActionSegments(
    segments: readonly TerminalActionSegment[],
    width: number,
    row: number,
    hits: PaintedHit[],
    paint: (inputIndex: number, text: string) => string,
  ): string {
    const layout = layoutActionBarRow(segments, width)
    if (layout.truncated) {
      this.registerWholeRowEscHit(row, width, hits)
      return color.textMuted(layout.text)
    }
    let text = ''
    for (let index = 0; index < layout.spans.length; index += 1) {
      const span = layout.spans[index]!
      if (index > 0) text += color.textMuted(ACTION_BAR_SEPARATOR)
      text += paint(span.inputIndex, span.text)
      const segment = segments[span.inputIndex]
      if (segment?.hit !== undefined) {
        hits.push(this.actionHit(row, span.startCol, span.endCol, segment.hit))
      }
    }
    return text
  }

  private normalActionBar(width: number, row: number, hits: PaintedHit[]): string {
    const selected = this.selectedTerminal()
    const segments: TerminalActionSegment[] = []
    if (this.terminals.length > 1) segments.push({ text: '↑↓ move', priority: 1 })
    if (selected !== undefined && selected.state === 'running') {
      if (this.host.canSplitRight?.() === true) {
        segments.push({ text: 'Enter open right', priority: 5, short: 'Enter', hit: 'attach' })
        segments.push({
          text: `${TERMINAL_OPEN_FULLSCREEN_LABEL} fullscreen`,
          priority: 3,
          short: TERMINAL_OPEN_FULLSCREEN_LABEL,
          hit: 'attach-fullscreen',
        })
      } else {
        segments.push({ text: 'Enter attach', priority: 5, short: 'Enter', hit: 'attach' })
      }
    }
    segments.push({ text: 'n new', priority: 4, hit: 'create' })
    if (selected !== undefined && this.canHandBack(selected)) {
      segments.push({ text: 'h hand back', priority: 3, short: 'h hand', hit: 'handBack' })
    }
    if (selected !== undefined) segments.push({ text: 'x close', priority: 2, hit: 'close' })
    segments.push({ text: 'Esc close', priority: 10, hit: 'esc' })
    return this.paintActionSegments(segments, width, row, hits, (_index, text) => color.textMuted(text))
  }

  private confirmActionBar(width: number, row: number, hits: PaintedHit[]): string {
    const segments: TerminalActionSegment[] = [
      { text: 'y confirm', priority: 5, hit: 'confirm-y' },
      { text: 'n cancel', priority: 4, hit: 'confirm-n' },
      { text: 'Esc cancel', priority: 10, hit: 'esc' },
    ]
    return this.paintActionSegments(segments, width, row, hits, (index, text) =>
      index === 0 ? color.primary(text) : color.textMuted(text))
  }

  private confirmTarget(confirm: ConfirmState): { readonly terminal?: WebTerminalInfo; readonly title: string } {
    const terminal = this.terminals.find(candidate => candidate.id === confirm.terminalId)
    return { terminal, title: terminal === undefined ? 'this terminal' : titleOf(terminal) }
  }

  private confirmPromptLine(confirm: ConfirmState, width: number): string {
    const { terminal, title } = this.confirmTarget(confirm)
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

  private confirmSingleRow(confirm: ConfirmState, width: number, row: number, hits: PaintedHit[]): string {
    const { terminal, title } = this.confirmTarget(confirm)
    const prompt = confirm.kind === 'close'
      ? `Close "${title}"?${terminal?.state === 'running' ? ' Terminates the running process.' : ''}`
      : `Hand back "${title}" to the Agent?`
    const segments: TerminalActionSegment[] = [
      { text: prompt, priority: 1 },
      { text: 'y confirm', priority: 5, hit: 'confirm-y' },
      { text: 'n cancel', priority: 4, hit: 'confirm-n' },
      { text: 'Esc cancel', priority: 10, hit: 'esc' },
    ]
    return this.paintActionSegments(segments, width, row, hits, (index, text) => {
      if (index === 0) return confirm.kind === 'close' ? color.warning(text) : color.textStrong(text)
      return index === 1 ? color.primary(text) : color.textMuted(text)
    })
  }

  private footerRows(): number {
    return this.confirm !== undefined && this.maxRows >= 4 ? 2 : 1
  }

  private layout(width: number): OverlayLayout {
    if (this.maxRows <= 0) return { rows: [], hits: [] }
    if (this.maxRows === 1) {
      const hits: PaintedHit[] = []
      const text = this.confirm === undefined
        ? this.normalActionBar(width, 0, hits)
        : this.confirmSingleRow(this.confirm, width, 0, hits)
      return { rows: [text], hits }
    }
    if (this.maxRows === 2) {
      const hits: PaintedHit[] = []
      const text = this.confirm === undefined
        ? this.normalActionBar(width, 1, hits)
        : this.confirmSingleRow(this.confirm, width, 1, hits)
      return { rows: [this.titleRow(width), text], hits }
    }
    const confirm = this.confirm
    const footerRows = this.footerRows()
    const ruleRows = this.maxRows >= 3 + footerRows + 1 ? 2 : 0
    const bodyRows = Math.max(0, this.maxRows - 1 - footerRows - ruleRows)
    const body = this.buildBody(width)
    if (bodyRows > 0 && body.selectedLine >= 0) {
      if (bodyRows >= 2) {
        if (body.selectedLine < this.scrollTop) this.scrollTop = body.selectedLine
        else if (body.selectedLine + 1 >= this.scrollTop + bodyRows) {
          this.scrollTop = body.selectedLine + 2 - bodyRows
        }
      } else if (body.selectedLine < this.scrollTop) {
        this.scrollTop = body.selectedLine
      } else if (body.selectedLine >= this.scrollTop + bodyRows) {
        this.scrollTop = body.selectedLine - bodyRows + 1
      }
    }
    const maxScroll = Math.max(0, body.lines.length - bodyRows)
    this.scrollTop = Math.max(0, Math.min(maxScroll, this.scrollTop))

    const rows: string[] = [this.titleRow(width)]
    const hits: PaintedHit[] = []
    const rule = color.border('─'.repeat(width))
    if (ruleRows === 2) rows.push(rule)
    for (let index = 0; index < bodyRows && index + this.scrollTop < body.lines.length; index += 1) {
      const line = body.lines[index + this.scrollTop]!
      const row = rows.length
      rows.push(truncateToWidth(line.text, width, '…'))
      if (line.terminal !== undefined && line.identity !== undefined) {
        hits.push({
          row,
          startCol: 0,
          endCol: width,
          identity: `terminal:${line.identity}`,
          kind: 'terminal',
          terminalId: line.terminal.id,
        })
      }
    }
    if (ruleRows === 2) rows.push(rule)
    const footerRow = rows.length
    if (confirm !== undefined && footerRows === 2) {
      rows.push(this.confirmPromptLine(confirm, width))
      const actionRow = rows.length
      rows.push(this.confirmActionBar(width, actionRow, hits))
    } else if (confirm !== undefined) {
      rows.push(this.confirmSingleRow(confirm, width, footerRow, hits))
    } else {
      rows.push(this.normalActionBar(width, footerRow, hits))
    }
    return { rows, hits }
  }
}

function attachNotice(
  terminal: WebTerminalInfo,
  outcome:
    | { readonly ok: true; readonly value: TerminalAttachResult }
    | { readonly ok: false },
): readonly [string, 'info' | 'error'] {
  if (!outcome.ok) return ['The terminal surface is busy or disposed; attach was not started.', 'error']
  const result = outcome.value
  switch (result.reason) {
    case 'not-tty':
      return ['Attaching a terminal requires an interactive TTY.', 'error']
    case 'detached': {
      const info = result.info ?? terminal
      if (info.origin === 'agent' && info.control === 'user') {
        return ['Detached from terminal. Run /terminals to hand control back to the Agent.', 'info']
      }
      return ['Detached from terminal.', 'info']
    }
    case 'exited': {
      if (result.info?.state === 'failed') {
        const message = result.error ?? result.info.error ?? 'terminal process failed'
        return [`Terminal failed: ${sanitizeDisplayText(message)}`, 'error']
      }
      const code = result.info?.exitCode
      return [code === undefined || code === null ? 'Terminal exited.' : `Terminal exited (${code}).`, 'info']
    }
    case 'carrier-lost':
      return [`Terminal connection lost: ${sanitizeDisplayText(result.error ?? 'carrier lost')}`, 'error']
    case 'input-overflow':
      return ['Terminal detached: input exceeded the Host flow-control window.', 'error']
  }
}
