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
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import type { TerminalAttachResult } from '../terminal/attach-session.ts'
import { color } from '../theme/runtime.ts'
import { sanitizeDisplaySegment, sanitizeDisplayText } from '../presentation/terminal-text.ts'

export interface TerminalsOverlayOpenOptions {
  readonly sessionId: string
  readonly port: TerminalPort
  readonly attachTerminal: (terminalId: WebTerminalId) => Promise<
    | { readonly ok: true; readonly value: TerminalAttachResult }
    | { readonly ok: false }
  >
  readonly notify: (text: string, kind?: 'info' | 'error') => void
}

export interface TerminalsOverlayOptions extends TerminalsOverlayOpenOptions {
  readonly close: () => void
  readonly requestRender: () => void
  readonly runOwned: OwnedRunner
}

type ConfirmState =
  | { readonly kind: 'close'; readonly terminalId: WebTerminalId }
  | { readonly kind: 'handBack'; readonly terminalId: WebTerminalId }

type HitKind = 'terminal' | 'esc' | 'confirm-y' | 'confirm-n'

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

interface OverlayLayout {
  readonly rows: string[]
  readonly hits: PaintedHit[]
}

const SEPARATOR = ' · '
const CREATE_COLS = 80
const CREATE_ROWS = 24

function titleOf(info: WebTerminalInfo): string {
  const title = sanitizeDisplaySegment(info.title).trim()
  return title === '' ? 'Untitled terminal' : title
}

function ownershipOf(info: WebTerminalInfo): string {
  if (info.origin === 'agent') return info.control === 'user' ? 'agent · user control' : 'agent'
  return 'user'
}

function statusOf(info: WebTerminalInfo): string {
  if (info.state === 'running') return color.primary('running')
  if (info.state === 'exited') {
    return color.textDim(info.exitCode === null ? 'exited' : `exited (${info.exitCode})`)
  }
  return color.error(info.exitCode === null ? 'failed' : `failed (${info.exitCode})`)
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
      await this.host.port.create(this.host.sessionId, {
        id: randomUUID() as WebTerminalId,
        cols: Math.min(CREATE_COLS, environment.maxCols),
        rows: Math.min(CREATE_ROWS, environment.maxRows),
        ...(shellPath === undefined ? {} : { shellPath }),
      }, this.watchAbort.signal)
    }, () => {})
  }

  private attach(terminal: WebTerminalInfo): void {
    if (this.busy || this.disposed) return
    this.busy = true
    const host = this.host
    host.close()
    host.runOwned('terminal attach', () => host.attachTerminal(terminal.id), {
      onResult: (outcome) => {
        host.notify(...attachNotice(terminal, outcome))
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
    if (hit.kind === 'esc') {
      if (this.confirm !== undefined) {
        this.confirm = undefined
        this.invalidatePaint()
        this.host.requestRender()
      } else {
        this.host.close()
      }
      return
    }
    if (hit.kind === 'confirm-y') {
      this.confirmPending()
      return
    }
    if (hit.kind === 'confirm-n') {
      this.confirm = undefined
      this.invalidatePaint()
      this.host.requestRender()
      return
    }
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

  private buildBody(width: number): { readonly lines: BodyLine[]; readonly selectedLine: number } {
    const lines: BodyLine[] = []
    if (this.failure !== undefined) {
      lines.push({
        text: truncateToWidth(`${color.error('✗ ')}${color.text(sanitizeDisplayText(this.failure))}`, width, '…'),
      })
    }
    if (this.terminals.length === 0) {
      if (this.failure === undefined) {
        lines.push({ text: truncateToWidth(color.textDim('No terminals in this session.'), width, '…') })
      }
      return { lines, selectedLine: -1 }
    }
    const selected = this.selectedTerminal()
    let selectedLine = -1
    for (const terminal of this.terminals) {
      const focused = selected?.id === terminal.id
      const title = titleOf(terminal)
      const paintedTitle = focused ? color.textStrong(title) : color.text(title)
      const prefix = focused ? color.primary('> ') : '  '
      const meta = color.textDim(`${ownershipOf(terminal)}${SEPARATOR}${terminal.cols}×${terminal.rows}`)
      const line = truncateToWidth(`${prefix}${paintedTitle}  ${statusOf(terminal)}  ${meta}`, width, '…')
      if (focused) selectedLine = lines.length
      lines.push({
        text: line,
        terminal,
        identity: String(terminal.id),
      })
    }
    return { lines, selectedLine }
  }

  private footerHints(): string[] {
    const selected = this.selectedTerminal()
    const hints: string[] = []
    if (this.terminals.length > 0) hints.push('↑↓ move')
    if (selected !== undefined && selected.state === 'running') hints.push('Enter attach')
    hints.push('n new')
    if (selected !== undefined && this.canHandBack(selected)) hints.push('h hand back')
    if (selected !== undefined) hints.push('x close')
    return hints
  }

  private paintFooter(
    parts: readonly string[],
    escLabel: string,
    width: number,
    row: number,
    hits: PaintedHit[],
  ): string {
    const prefix = parts.length === 0 ? '' : `${parts.join(SEPARATOR)}${SEPARATOR}`
    const start = visibleWidth(prefix)
    const end = start + visibleWidth(escLabel)
    if (end > width) {
      if (width > 0) {
        hits.push({
          row,
          startCol: 0,
          endCol: width,
          identity: `esc:${row}:0:${width}`,
          kind: 'esc',
        })
      }
      return truncateToWidth(color.primary(escLabel), width, '…')
    }
    let offset = 0
    for (const part of parts) {
      const partWidth = visibleWidth(part)
      if (part === 'y confirm' || part === 'n cancel') {
        hits.push({
          row,
          startCol: offset,
          endCol: offset + partWidth,
          identity: `${part}:${row}:${offset}:${offset + partWidth}`,
          kind: part === 'y confirm' ? 'confirm-y' : 'confirm-n',
        })
      }
      offset += partWidth + visibleWidth(SEPARATOR)
    }
    hits.push({
      row,
      startCol: start,
      endCol: end,
      identity: `esc:${row}:${start}:${end}`,
      kind: 'esc',
    })
    return `${color.textMuted(prefix)}${color.primary(escLabel)}`
  }

  private confirmFooter(width: number, row: number, hits: PaintedHit[]): string {
    const confirm = this.confirm
    if (confirm === undefined) return ''
    const terminal = this.terminals.find(candidate => candidate.id === confirm.terminalId)
    const label = terminal === undefined ? 'this terminal' : `"${titleOf(terminal)}"`
    const prompt = confirm.kind === 'close' ? `Close ${label}?` : `Hand back ${label}?`
    const escLabel = 'Esc cancel'
    const candidates: readonly string[][] = [
      [prompt, 'y confirm', 'n cancel'],
      ['y confirm', 'n cancel'],
      ['y confirm'],
      [],
    ]
    for (const parts of candidates) {
      if (visibleWidth([...parts, escLabel].join(SEPARATOR)) <= width) {
        return this.paintFooter(parts, escLabel, width, row, hits)
      }
    }
    return this.paintFooter([], escLabel, width, row, hits)
  }

  private normalFooter(width: number, row: number, hits: PaintedHit[]): string {
    const escLabel = 'Esc close'
    const chosen = [...this.footerHints()]
    while (chosen.length > 0 && visibleWidth([...chosen, escLabel].join(SEPARATOR)) > width) chosen.pop()
    return this.paintFooter(chosen, escLabel, width, row, hits)
  }

  private layout(width: number): OverlayLayout {
    if (this.maxRows <= 0) return { rows: [], hits: [] }
    if (this.maxRows === 1) {
      const hits: PaintedHit[] = []
      const text = this.confirm === undefined
        ? this.normalFooter(width, 0, hits)
        : this.confirmFooter(width, 0, hits)
      return { rows: [text], hits }
    }
    const body = this.buildBody(width)
    const bodyRows = Math.max(0, this.maxRows - 2)
    if (bodyRows > 0 && body.selectedLine >= 0) {
      if (body.selectedLine < this.scrollTop) this.scrollTop = body.selectedLine
      else if (body.selectedLine >= this.scrollTop + bodyRows) this.scrollTop = body.selectedLine - bodyRows + 1
    }
    const maxScroll = Math.max(0, body.lines.length - bodyRows)
    this.scrollTop = Math.max(0, Math.min(maxScroll, this.scrollTop))

    const rows: string[] = [this.titleRow(width)]
    const hits: PaintedHit[] = []
    for (let index = 0; index < bodyRows && index + this.scrollTop < body.lines.length; index += 1) {
      const line = body.lines[index + this.scrollTop]!
      const row = rows.length
      rows.push(truncateToWidth(line.text, width, '…'))
      if (line.terminal !== undefined && line.identity !== undefined) {
        hits.push({
          row,
          startCol: 0,
          endCol: Math.max(1, visibleWidth(line.text)),
          identity: `terminal:${line.identity}`,
          kind: 'terminal',
          terminalId: line.terminal.id,
        })
      }
    }
    const footerRow = rows.length
    rows.push(this.confirm === undefined
      ? this.normalFooter(width, footerRow, hits)
      : this.confirmFooter(width, footerRow, hits))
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
