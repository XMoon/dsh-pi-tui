/**
 * Option A fullscreen raw-TTY attach for an existing Host terminal.
 *
 * The local terminal is put into raw mode and its bytes are forwarded to the
 * official Host terminal stream until the user presses Ctrl+], the terminal
 * process exits, the carrier is lost, or the Host flow-control window
 * overflows. Detach only disconnects the stream; it never closes the Host
 * terminal process and never introduces a virtual terminal renderer.
 *
 * @module @xmoon76/dsh-pi-tui/tui/terminal/attach-session
 */

import { StringDecoder } from 'node:string_decoder'
import { truncateToWidth, visibleWidth } from '@xmoon76/pi-tui'
import type {
  RemoteStreamHandle,
  RemoteUplinkWindow,
} from '@deepseek-ai/dsh-typert-protocol'
import type {
  TerminalEnvironment,
  TerminalFrame,
  TerminalInput,
  WebTerminalId,
  WebTerminalInfo,
} from '@deepseek-ai/dsh-api-terminal-controller/types'
import type { TerminalPort } from '../../runtime/terminal-port.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { runDetached } from '../../runtime/process/tasks.ts'
import { createDiag } from '../../runtime/process/diagnostics.ts'
import { sanitizeTitleText } from './title.ts'
import {
  TERMINAL_ATTACH_DETACH_CHORD_LABEL,
  TERMINAL_ATTACH_DETACH_LABEL,
  TERMINAL_ATTACH_HAND_BACK_CHORD_LABEL,
} from '../keybindings/hints.ts'

export interface TerminalAttachInput {
  readonly isTTY?: boolean
  setRawMode(mode: boolean): void
  resume(): void
  pause(): void
  on(event: 'data', listener: (chunk: string | Buffer) => void): unknown
  off(event: 'data', listener: (chunk: string | Buffer) => void): unknown
}

export interface TerminalAttachOutput {
  readonly isTTY?: boolean
  readonly columns?: number
  readonly rows?: number
  write(data: string): unknown
  on(event: 'resize', listener: () => void): unknown
  off(event: 'resize', listener: () => void): unknown
}

export interface TerminalAttachOptions {
  readonly port: TerminalPort
  readonly sessionId: string
  readonly terminalId: WebTerminalId
  readonly stdin?: TerminalAttachInput
  readonly stdout?: TerminalAttachOutput
  readonly signal?: AbortSignal
}

export type TerminalAttachReason = 'not-tty' | 'detached' | 'exited' | 'carrier-lost' | 'input-overflow'

export type TerminalAttachResult =
  | { readonly reason: 'not-tty' }
  | {
      readonly reason: 'detached' | 'exited' | 'carrier-lost' | 'input-overflow'
      readonly info?: WebTerminalInfo
      readonly error?: string
    }

type AttachReturnMode = 'normal' | 'handback-confirm' | 'handback-inflight'
type AttachInputMode = AttachReturnMode | 'prefix'

function canHandBackInfo(info: WebTerminalInfo | undefined): boolean {
  return info !== undefined && info.origin === 'agent' && info.control === 'user' && info.state === 'running'
}

interface QueuedInput {
  readonly command: TerminalInput
  readonly inputBytes: number
  readonly frameBytes: number
}

const utf8 = new TextEncoder()

const TERMINAL_REPLY_PATTERNS: readonly RegExp[] = [
  /^\x1b\[\d+;\d+R/u, // CPR
  /^\x1b\[\?\d+;\d+R/u, // DECXCPR (private CPR)
  /^\x1b\[[?>][\d;]*c/u, // DA1 / DA2
  /^\x1b\[[03]n/u, // DSR
  /^\x1b\[\?997;[12]n/u, // mode 2031 color-scheme report
  /^\x1b\[\?[\d;]*u/u, // Kitty keyboard protocol flags reply
  /^\x1b\[\?\d+;\d+\$y/u, // DECRQM reply
  /^\x1b\[(?:4|6|8);\d+;\d+t/u, // cell-size / window-size report (CSI 16t -> CSI 6;h;w t)
  /^\x1b\[[IO]/u, // focus in / focus out
]
const OSC_COLOR_REPLY = /^\x1b\](?:4|10|11|12);[^\x07\x1b]*(?:\x07|\x1b\\)/u
const RESTORE_SEQUENCE = [
  '\x1b[?2004l', // bracketed paste
  '\x1b[?1006l\x1b[?1004l\x1b[?1003l\x1b[?1002l\x1b[?1000l', // mouse + focus
  '\x1b[?1l', // normal cursor keys
  '\x1b[<u', // pop Kitty keyboard flags
  '\x1b[>4;0m', // modifyOtherKeys
  '\x1b[r', // default scroll region
  '\x1b[?7h', // autowrap
  '\x1b[?25h\x1b[0m\x1b[?1049l', // cursor, SGR, leave alt screen
].join('')

interface TerminalInputSegment {
  readonly typed: boolean
  readonly text: string
}

interface TerminalInputScan {
  readonly segments: readonly TerminalInputSegment[]
  readonly pending: string
}

function matchTerminalReply(text: string): string | undefined {
  for (const pattern of TERMINAL_REPLY_PATTERNS) {
    const match = pattern.exec(text)
    if (match !== null) return match[0]
  }
  const osc = OSC_COLOR_REPLY.exec(text)
  return osc === null ? undefined : osc[0]
}

function isTerminalReplyPrefix(text: string): boolean {
  if (text.length < 2 || text.length > 4096 || text.charCodeAt(0) !== 0x1b) return false
  if (text.startsWith('\x1b[')) {
    const body = text.slice(2)
    // Parameter/intermediate bytes can still be completed into a CSI reply;
    // a final byte means this is not a pending reply prefix.
    for (let index = 0; index < body.length; index += 1) {
      const code = body.charCodeAt(index)
      if (code < 0x20 || code > 0x3f) return false
    }
    return true
  }
  if (!text.startsWith('\x1b]')) return false
  const body = text.slice(2)
  const separator = body.indexOf(';')
  if (separator === -1) {
    return /^\d*$/u.test(body)
      && ['4', '10', '11', '12'].some(selector => selector.startsWith(body))
  }
  if (!['4', '10', '11', '12'].includes(body.slice(0, separator))) return false
  const payload = body.slice(separator + 1)
  if (payload.includes('\x07')) return false
  const esc = payload.indexOf('\x1b')
  return esc === -1 || esc === payload.length - 1
}

function scanTerminalInput(text: string): TerminalInputScan {
  const segments: TerminalInputSegment[] = []
  let user = ''
  const flushUser = (): void => {
    if (user === '') return
    segments.push({ typed: true, text: user })
    user = ''
  }
  let index = 0
  while (index < text.length) {
    if (text.charCodeAt(index) === 0x1b) {
      const rest = text.slice(index)
      const reply = matchTerminalReply(rest)
      if (reply !== undefined) {
        flushUser()
        const previous = segments.at(-1)
        if (previous !== undefined && !previous.typed) {
          segments[segments.length - 1] = { typed: false, text: previous.text + reply }
        } else {
          segments.push({ typed: false, text: reply })
        }
        index += reply.length
        continue
      }
      if (isTerminalReplyPrefix(rest)) {
        flushUser()
        return { segments, pending: rest }
      }
    }
    user += text[index]!
    index += 1
  }
  flushUser()
  return { segments, pending: '' }
}

/** True only when the whole chunk consists of terminal-protocol query replies. */
export function isTerminalProtocolReply(chunk: string): boolean {
  if (chunk.length === 0) return false
  const scan = scanTerminalInput(chunk)
  return scan.pending === ''
    && scan.segments.length > 0
    && scan.segments.every(segment => !segment.typed)
}

function windowTitle(title: string): string {
  const clean = sanitizeTitleText(title).trim() || 'Terminal'
  return `\x1b]0;DSH Terminal: ${clean} (${TERMINAL_ATTACH_DETACH_CHORD_LABEL} to detach)\x07`
}

const SCROLL_REGION_RESET_PARAMS = /^[0-9;]*$/u
const VIEWPORT_CLEAR_PARAMS = /^[0-3]?$/u

type OutputScanMode =
  | 'ground'
  | 'escape'
  | 'escape-intermediate'
  | 'csi'
  | 'osc'
  | 'osc-escape'
  | 'control-string'
  | 'control-string-escape'

interface RawDimensions {
  readonly rawCols: number
  readonly rawRows: number
  readonly statusBarEnabled: boolean
}

interface AttachDimensions extends RawDimensions {
  readonly cols: number
  readonly rows: number
}

function rawDimensionsOf(stdout: TerminalAttachOutput): RawDimensions {
  const rawCols = Math.max(1, Math.floor(stdout.columns ?? 80))
  const rawRows = Math.max(1, Math.floor(stdout.rows ?? 24))
  return { rawCols, rawRows, statusBarEnabled: rawRows >= 4 }
}

function statusBarText(info: WebTerminalInfo | undefined, fallbackId: string, transientNotice?: string): string {
  const title = sanitizeTitleText(info?.title ?? fallbackId).trim() || 'Terminal'
  if (transientNotice !== undefined) return `DSH Terminal · ${title} · ${transientNotice}`
  if (info === undefined) return `DSH Terminal · ${title} · connecting…`
  if (info.state === 'running') {
    if (info.origin === 'agent' && info.control === 'user') {
      return `DSH Terminal · ${title} · agent (user control)`
    }
    if (info.origin === 'agent' && info.control === 'agent') {
      return `DSH Terminal · ${title} · agent (watching)`
    }
    return `DSH Terminal · ${title} · running`
  }
  const state = info.state === 'exited'
    ? (info.exitCode === null ? 'exited' : `exited (${info.exitCode})`)
    : 'failed'
  return `DSH Terminal · ${title} · ${state}`
}

function statusBarRight(
  mode: AttachInputMode,
  info: WebTerminalInfo | undefined,
  rawCols: number,
  handBackInFlight: boolean,
): string {
  switch (mode) {
    case 'prefix':
      if (!handBackInFlight && canHandBackInfo(info)) {
        return rawCols >= 64
          ? `${TERMINAL_ATTACH_DETACH_LABEL}: h hand back · d/${TERMINAL_ATTACH_DETACH_LABEL} detach · Esc`
          : 'h hand back · d detach · Esc'
      }
      return rawCols >= 48
        ? `${TERMINAL_ATTACH_DETACH_LABEL}: d/${TERMINAL_ATTACH_DETACH_LABEL} detach · Esc`
        : 'd detach · Esc'
    case 'handback-confirm':
      return rawCols >= 48 ? 'Hand back to Agent? y confirm · n/Esc cancel' : 'Hand back? y/n/Esc'
    case 'handback-inflight':
      return rawCols >= 42 ? `Handing back… · ${TERMINAL_ATTACH_DETACH_CHORD_LABEL} detach` : 'Handing back…'
    case 'normal':
      return canHandBackInfo(info) && rawCols >= 64
        ? `${TERMINAL_ATTACH_HAND_BACK_CHORD_LABEL} hand back · d detach`
        : `${TERMINAL_ATTACH_DETACH_CHORD_LABEL} detach`
  }
}

function truncatePlain(text: string, width: number, ellipsis = '…'): string {
  return truncateToWidth(text, width, ellipsis).replaceAll('\x1b[0m', '')
}

function statusBarRow(width: number, left: string, right: string): string {
  const safeWidth = Math.max(1, Math.floor(width))
  const rightText = visibleWidth(right) <= safeWidth ? right : truncatePlain(right, safeWidth)
  const rightWidth = visibleWidth(rightText)
  if (safeWidth <= rightWidth) return rightText
  if (safeWidth < rightWidth + 2) return `${' '.repeat(safeWidth - rightWidth)}${rightText}`
  const gapReserve = safeWidth >= rightWidth + 3 ? 1 : 0
  const leftBudget = Math.max(0, safeWidth - 2 - rightWidth - gapReserve)
  const leftText = leftBudget === 0 ? '' : truncatePlain(left, leftBudget)
  const gap = Math.max(0, safeWidth - 2 - rightWidth - visibleWidth(leftText))
  return ` ${leftText}${' '.repeat(gap)}${rightText} `
}

function statusBarSequence(
  rawRows: number,
  rawCols: number,
  info: WebTerminalInfo | undefined,
  fallbackId: string,
  mode: AttachInputMode,
  handBackInFlight: boolean,
  transientNotice: string | undefined,
): string {
  const row = statusBarRow(
    rawCols,
    statusBarText(info, fallbackId, transientNotice),
    statusBarRight(mode, info, rawCols, handBackInFlight),
  )
  return `\x1b7\x1b[1;${rawRows - 1}r\x1b[${rawRows};1H\x1b[0;7m${row}\x1b[K\x1b[0m\x1b8`
}

/**
 * Attach the local fullscreen TTY to one Host terminal and return the
 * structured terminal outcome after the local terminal is unconditionally
 * restored.
 */
export async function runTerminalAttach(options: TerminalAttachOptions): Promise<TerminalAttachResult> {
  const stdin = options.stdin ?? process.stdin
  const stdout = options.stdout ?? process.stdout
  if (stdin.isTTY !== true || stdout.isTTY !== true) return { reason: 'not-tty' }
  if (options.signal?.aborted) return { reason: 'detached' }

  const abort = new AbortController()
  const decoder = new StringDecoder('utf8')
  let handle: RemoteStreamHandle<TerminalFrame, TerminalInput> | undefined
  let outcomeReason: Exclude<TerminalAttachReason, 'not-tty'> | undefined
  let errorText: string | undefined
  let environment: TerminalEnvironment | undefined
  let lastInfo: WebTerminalInfo | undefined
  let writable = false
  let inputWindow: RemoteUplinkWindow | undefined
  let sequence = 0
  const pending = new Map<number, { readonly inputBytes: number; readonly frameBytes: number }>()
  const queued: QueuedInput[] = []
  let bytes = 0
  let bufferedBytes = 0
  let inFlightBytes = 0
  let viewportCols = 0
  let viewportRows = 0
  let viewportRawCols = 0
  let viewportRawRows = 0
  let pendingReply = ''
  let outputScanMode: OutputScanMode = 'ground'
  let csiParams = ''
  let csiInvalid = false
  let deferredStatusRedraw = false
  let inputMode: AttachInputMode = 'normal'
  let prefixReturnMode: AttachReturnMode = 'normal'
  let handBackInFlight = false
  let transientNotice: string | undefined
  let noticeTimer: NodeJS.Timeout | undefined
  const diag = createDiag({ filePath: null, stderrLevel: 'off' })

  const clearNotice = (): void => {
    if (noticeTimer !== undefined) {
      clearTimeout(noticeTimer)
      noticeTimer = undefined
    }
    transientNotice = undefined
  }

  const stop = (reason: Exclude<TerminalAttachReason, 'not-tty'>, error?: string): void => {
    if (outcomeReason === undefined) outcomeReason = reason
    if (errorText === undefined && error !== undefined) errorText = error
    clearNotice()
    abort.abort()
    handle?.dispose()
  }
  const onExternalAbort = (): void => { stop('detached') }
  options.signal?.addEventListener('abort', onExternalAbort, { once: true })

  const currentDimensions = (): AttachDimensions => {
    const raw = rawDimensionsOf(stdout)
    const env = environment
    if (env === undefined) return { ...raw, cols: raw.rawCols, rows: raw.rawRows }
    return {
      ...raw,
      cols: Math.min(Math.max(2, raw.rawCols), env.maxCols),
      rows: Math.min(
        Math.max(1, raw.statusBarEnabled ? raw.rawRows - 1 : raw.rawRows),
        env.maxRows,
      ),
    }
  }

  /**
   * Bounded incremental control-boundary scanner, not a terminal emulator.
   * It never buffers or rewrites remote bytes: it only records whether the
   * remote stream ends inside an unfinished escape/control sequence and
   * whether one complete scroll-region or viewport-clear reset was seen.
   */
  const scanOutput = (data: string): boolean => {
    let resetSeen = false
    let index = 0
    while (index < data.length) {
      if (outputScanMode === 'ground') {
        const next = data.indexOf('\x1b', index)
        if (next < 0) break
        index = next + 1
        outputScanMode = 'escape'
        continue
      }
      const ch = data[index]!
      const code = data.charCodeAt(index)
      index += 1
      switch (outputScanMode) {
        case 'escape':
          if (ch === '[') {
            outputScanMode = 'csi'
            csiParams = ''
            csiInvalid = false
            continue
          }
          if (ch === ']') {
            outputScanMode = 'osc'
            continue
          }
          if (ch === 'P' || ch === '_' || ch === '^' || ch === 'X') {
            outputScanMode = 'control-string'
            continue
          }
          if (ch === '\x1b') {
            outputScanMode = 'escape'
            continue
          }
          if (code >= 0x20 && code <= 0x2f) {
            outputScanMode = 'escape-intermediate'
            continue
          }
          if (code >= 0x30 && code <= 0x7e) {
            outputScanMode = 'ground'
            continue
          }
          if (code === 0x18 || code === 0x1a) {
            outputScanMode = 'ground'
            continue
          }
          if (code < 0x20) continue
          outputScanMode = 'ground'
          continue
        case 'escape-intermediate':
          if (code >= 0x20 && code <= 0x2f) continue
          if (ch === '\x1b') {
            outputScanMode = 'escape'
            continue
          }
          if ((code >= 0x30 && code <= 0x7e) || code === 0x18 || code === 0x1a) {
            outputScanMode = 'ground'
            continue
          }
          if (code < 0x20) continue
          outputScanMode = 'ground'
          continue
        case 'csi':
          if (code >= 0x30 && code <= 0x3f) {
            if (csiParams.length < 32) csiParams += ch
            else csiInvalid = true
            continue
          }
          if (code >= 0x20 && code <= 0x2f) {
            csiInvalid = true
            continue
          }
          if (code >= 0x40 && code <= 0x7e) {
            if (!csiInvalid
              && ((ch === 'r' && SCROLL_REGION_RESET_PARAMS.test(csiParams))
                || (ch === 'J' && VIEWPORT_CLEAR_PARAMS.test(csiParams)))) {
              resetSeen = true
            }
            outputScanMode = 'ground'
            csiParams = ''
            csiInvalid = false
            continue
          }
          if (ch === '\x1b') {
            outputScanMode = 'escape'
            csiParams = ''
            csiInvalid = false
            continue
          }
          if (code === 0x18 || code === 0x1a) {
            outputScanMode = 'ground'
            csiParams = ''
            csiInvalid = false
            continue
          }
          if (code < 0x20) continue
          outputScanMode = 'ground'
          csiParams = ''
          csiInvalid = false
          continue
        case 'osc':
          if (ch === '\x07' || ch === '\x9c' || ch === '\x18' || ch === '\x1a') outputScanMode = 'ground'
          else if (ch === '\x1b') outputScanMode = 'osc-escape'
          continue
        case 'osc-escape':
          if (ch === '\\' || ch === '\x07' || ch === '\x9c' || ch === '\x18' || ch === '\x1a') {
            outputScanMode = 'ground'
          } else {
            outputScanMode = 'escape'
            index -= 1
          }
          continue
        case 'control-string':
          if (ch === '\x9c' || ch === '\x18' || ch === '\x1a') outputScanMode = 'ground'
          else if (ch === '\x1b') outputScanMode = 'control-string-escape'
          continue
        case 'control-string-escape':
          if (ch === '\\' || ch === '\x9c' || ch === '\x18' || ch === '\x1a') {
            outputScanMode = 'ground'
          } else {
            outputScanMode = 'escape'
            index -= 1
          }
          continue
      }
    }
    return resetSeen
  }

  const resetOutputScan = (): void => {
    outputScanMode = 'ground'
    csiParams = ''
    csiInvalid = false
    deferredStatusRedraw = false
  }

  const drawStatusBar = (dims: AttachDimensions): void => {
    deferredStatusRedraw = false
    if (!dims.statusBarEnabled) return
    stdout.write(statusBarSequence(
      dims.rawRows,
      dims.rawCols,
      lastInfo,
      options.terminalId,
      inputMode,
      handBackInFlight,
      transientNotice,
    ))
  }

  const requestStatusRedraw = (): void => {
    const dims = currentDimensions()
    if (!dims.statusBarEnabled) {
      deferredStatusRedraw = false
      return
    }
    if (outputScanMode !== 'ground') {
      deferredStatusRedraw = true
      return
    }
    drawStatusBar(dims)
  }

  const setTransientNotice = (notice: string): void => {
    clearNotice()
    transientNotice = notice
    noticeTimer = setTimeout(() => {
      if (outcomeReason !== undefined || abort.signal.aborted) return
      noticeTimer = undefined
      transientNotice = undefined
      requestStatusRedraw()
    }, 3000)
    noticeTimer.unref()
  }

  const resolvePrefixCancelMode = (): AttachReturnMode => {
    if (handBackInFlight) return 'handback-inflight'
    if (prefixReturnMode === 'handback-confirm') {
      return canHandBackInfo(lastInfo) ? 'handback-confirm' : 'normal'
    }
    return 'normal'
  }

  const commitSettledMode = (next: 'normal' | 'handback-confirm'): void => {
    if (inputMode === 'prefix') {
      prefixReturnMode = next
    } else {
      inputMode = next
      prefixReturnMode = next
    }
  }

  const syncHandBackTarget = (info: WebTerminalInfo | undefined): void => {
    if (!canHandBackInfo(info)) {
      if (inputMode === 'handback-confirm') inputMode = 'normal'
      if (prefixReturnMode === 'handback-confirm') prefixReturnMode = 'normal'
    }
    if (info?.origin === 'agent' && info.control === 'agent' && transientNotice === 'Returned to Agent') {
      clearNotice()
    }
  }

  const dispatchHandBack = (confirmed: boolean): void => {
    runDetached('terminal attach hand back', async () => {
      let outcome: Awaited<ReturnType<TerminalPort['handBack']>> | undefined
      let handBackError: unknown
      let failed = false
      try {
        outcome = await options.port.handBack(options.sessionId, options.terminalId, confirmed, abort.signal)
      } catch (error) {
        failed = true
        handBackError = error
      } finally {
        handBackInFlight = false
      }
      if (outcomeReason !== undefined || abort.signal.aborted) return
      if (failed) {
        commitSettledMode('normal')
        setTransientNotice(`Hand back failed: ${sanitizeTitleText(safeErrorMessage(handBackError))}`)
        requestStatusRedraw()
        return
      }
      if (outcome === 'needs-confirmation' && !confirmed) {
        commitSettledMode(canHandBackInfo(lastInfo) ? 'handback-confirm' : 'normal')
        requestStatusRedraw()
        return
      }
      if (outcome === 'returned') {
        commitSettledMode('normal')
        if (!(lastInfo?.origin === 'agent' && lastInfo.control === 'agent')) {
          setTransientNotice('Returned to Agent')
        }
        requestStatusRedraw()
        return
      }
      commitSettledMode('normal')
      setTransientNotice('Cannot hand back right now')
      requestStatusRedraw()
    }, { diag, sessionId: () => options.sessionId })
  }

  const flushInput = (): void => {
    if (handle === undefined) return
    while (!abort.signal.aborted && writable) {
      const next = queued[0]
      if (next === undefined) return
      if (inputWindow !== undefined && inFlightBytes + next.frameBytes > inputWindow.maxBytes) return
      queued.shift()
      try {
        handle.send(next.command)
      } catch (error) {
        stop('carrier-lost', safeErrorMessage(error))
        return
      }
      pending.set(next.command.sequence, { inputBytes: next.inputBytes, frameBytes: next.frameBytes })
      inFlightBytes += next.frameBytes
    }
  }

  const enqueue = (command: TerminalInput, inputBytes: number): void => {
    const env = environment
    if (env === undefined || handle === undefined) return
    const frameBytes = utf8.encode(JSON.stringify(command)).byteLength + (inputWindow?.frameOverheadBytes ?? 0)
    if (bytes + inputBytes > env.maxInputBytes
      || bufferedBytes + frameBytes > env.maxBufferedBytes
      || (inputWindow !== undefined && frameBytes > inputWindow.maxBytes)) {
      stop('input-overflow', 'terminal input exceeded the Host flow-control window')
      return
    }
    queued.push({ command, inputBytes, frameBytes })
    sequence = command.sequence
    bytes += inputBytes
    bufferedBytes += frameBytes
    flushInput()
  }

  const enqueueWrite = (data: string, typed: boolean): void => {
    if (!writable || data.length === 0) return
    const inputBytes = utf8.encode(data).byteLength
    enqueue({
      type: 'write',
      sequence: sequence + 1,
      data,
      ...(typed ? { typed: true } : {}),
    }, inputBytes)
  }

  const enqueueResize = (cols: number, rows: number): void => {
    if (!writable) return
    enqueue({ type: 'resize', sequence: sequence + 1, cols, rows }, 0)
  }

  const onData = (chunk: string | Buffer): void => {
    if (outcomeReason !== undefined) return
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
    if (text.length === 0) return
    let index = 0
    while (index < text.length && outcomeReason === undefined) {
      if (inputMode === 'normal') {
        const prefixIndex = text.indexOf('\x1d', index)
        if (prefixIndex === -1) {
          const rest = text.slice(index)
          if (!writable) {
            pendingReply = ''
            return
          }
          const scan = scanTerminalInput(pendingReply + rest)
          pendingReply = scan.pending
          for (const segment of scan.segments) {
            if (outcomeReason !== undefined) break
            enqueueWrite(segment.text, segment.typed)
          }
          return
        }
        if (prefixIndex > index && writable) {
          const scan = scanTerminalInput(text.slice(index, prefixIndex))
          for (const segment of scan.segments) {
            if (outcomeReason !== undefined) break
            enqueueWrite(segment.text, segment.typed)
          }
          if (outcomeReason !== undefined) return
        }
        pendingReply = ''
        clearNotice()
        prefixReturnMode = 'normal'
        inputMode = 'prefix'
        requestStatusRedraw()
        index = prefixIndex + 1
        continue
      }
      if (inputMode === 'prefix') {
        const ch = text[index]!
        index += 1
        if (ch === 'd' || ch === 'D' || ch === '\x1d') {
          stop('detached')
          return
        }
        if (ch === 'h' || ch === 'H') {
          if (handBackInFlight) {
            inputMode = 'handback-inflight'
            prefixReturnMode = 'handback-inflight'
            requestStatusRedraw()
            return
          }
          if (canHandBackInfo(lastInfo)) {
            handBackInFlight = true
            prefixReturnMode = 'handback-inflight'
            inputMode = 'handback-inflight'
            requestStatusRedraw()
            dispatchHandBack(false)
          } else {
            inputMode = 'normal'
            prefixReturnMode = 'normal'
            setTransientNotice('Hand back unavailable')
            requestStatusRedraw()
          }
          return
        }
        inputMode = resolvePrefixCancelMode()
        requestStatusRedraw()
        return
      }
      if (inputMode === 'handback-confirm') {
        const ch = text[index]!
        index += 1
        if (ch === 'y' || ch === 'Y') {
          if (!handBackInFlight && canHandBackInfo(lastInfo)) {
            handBackInFlight = true
            prefixReturnMode = 'handback-inflight'
            inputMode = 'handback-inflight'
            requestStatusRedraw()
            dispatchHandBack(true)
          } else {
            inputMode = 'normal'
            prefixReturnMode = 'normal'
            requestStatusRedraw()
          }
          return
        }
        if (ch === 'n' || ch === 'N' || ch === '\x1b') {
          inputMode = 'normal'
          prefixReturnMode = 'normal'
          requestStatusRedraw()
          return
        }
        if (ch === '\x1d') {
          prefixReturnMode = 'handback-confirm'
          inputMode = 'prefix'
          requestStatusRedraw()
          continue
        }
        continue
      }
      const ch = text[index]!
      index += 1
      if (ch === '\x1d') {
        prefixReturnMode = 'handback-inflight'
        inputMode = 'prefix'
        requestStatusRedraw()
        continue
      }
    }
  }

  const onResize = (): void => {
    if (outcomeReason !== undefined) return
    const next = currentDimensions()
    const rawChanged = next.rawCols !== viewportRawCols || next.rawRows !== viewportRawRows
    const ptyChanged = next.cols !== viewportCols || next.rows !== viewportRows
    if (!rawChanged && !ptyChanged) return
    if (rawChanged) {
      viewportRawCols = next.rawCols
      viewportRawRows = next.rawRows
      requestStatusRedraw()
    }
    if (ptyChanged) {
      viewportCols = next.cols
      viewportRows = next.rows
      if (writable) enqueueResize(next.cols, next.rows)
    }
  }

  stdout.write('\x1b[?1049h\x1b[2J\x1b[H')
  const initialDimensions = currentDimensions()
  if (initialDimensions.statusBarEnabled) {
    drawStatusBar(initialDimensions)
    stdout.write('\x1b[H')
  }
  viewportRawCols = initialDimensions.rawCols
  viewportRawRows = initialDimensions.rawRows
  stdout.write(windowTitle(options.terminalId))

  try {
    stdin.setRawMode(true)
    stdin.resume()
    stdin.on('data', onData)
    stdout.on('resize', onResize)

    environment = await options.port.environment(options.sessionId, abort.signal)
    if (outcomeReason === undefined && !abort.signal.aborted) {
      handle = options.port.attach(options.sessionId, options.terminalId, abort.signal)
      if (outcomeReason !== undefined || abort.signal.aborted) {
        handle.dispose()
      } else {
        try {
          for await (const frame of handle) {
            if (outcomeReason !== undefined) break
            switch (frame.type) {
              case 'snapshot': {
                inputWindow = frame.inputWindow
                lastInfo = frame.info
                writable = frame.info.state === 'running' && frame.writable
                const dims = currentDimensions()
                stdout.write(frame.screen)
                stdout.write(windowTitle(frame.info.title))
                resetOutputScan()
                drawStatusBar(dims)
                viewportRawCols = dims.rawCols
                viewportRawRows = dims.rawRows
                viewportCols = dims.cols
                viewportRows = dims.rows
                if (frame.info.state !== 'running') {
                  pendingReply = ''
                  stop('exited', frame.info.state === 'failed' ? frame.info.error : undefined)
                } else if (writable && (frame.info.cols !== dims.cols || frame.info.rows !== dims.rows)) {
                  enqueueResize(dims.cols, dims.rows)
                } else {
                  flushInput()
                }
                break
              }
              case 'output': {
                stdout.write(frame.data)
                const resetSeen = scanOutput(frame.data)
                if (outputScanMode === 'ground') {
                  if (resetSeen || deferredStatusRedraw) drawStatusBar(currentDimensions())
                } else if (resetSeen) {
                  deferredStatusRedraw = true
                }
                break
              }
              case 'state': {
                lastInfo = frame.info
                writable = frame.info.state === 'running' && frame.writable
                syncHandBackTarget(lastInfo)
                requestStatusRedraw()
                if (frame.info.state !== 'running') {
                  pendingReply = ''
                  stop('exited', frame.info.state === 'failed' ? frame.info.error : undefined)
                } else if (writable) {
                  flushInput()
                }
                break
              }
              case 'ack': {
                const owed = pending.get(frame.sequence)
                if (owed === undefined) {
                  throw new Error(`terminal input acknowledgement ${String(frame.sequence)} has no pending frame`)
                }
                pending.delete(frame.sequence)
                bytes -= owed.inputBytes
                bufferedBytes -= owed.frameBytes
                inFlightBytes -= owed.frameBytes
                if (frame.refusal !== undefined) writable = false
                flushInput()
                break
              }
            }
          }
        } catch (error) {
          if (outcomeReason === undefined) stop('carrier-lost', safeErrorMessage(error))
        }
        if (outcomeReason === undefined) {
          outcomeReason = lastInfo !== undefined && lastInfo.state !== 'running' ? 'exited' : 'carrier-lost'
        }
      }
    }
  } catch (error) {
    if (outcomeReason === undefined) stop('carrier-lost', safeErrorMessage(error))
  } finally {
    options.signal?.removeEventListener('abort', onExternalAbort)
    clearNotice()
    abort.abort()
    handle?.dispose()
    stdin.off('data', onData)
    stdout.off('resize', onResize)
    try {
      try {
        stdin.setRawMode(false)
      } finally {
        stdin.pause()
      }
    } finally {
      try {
        stdout.write(RESTORE_SEQUENCE)
      } finally {
        diag.dispose()
      }
    }
  }

  return {
    reason: outcomeReason ?? 'carrier-lost',
    ...(lastInfo === undefined ? {} : { info: lastInfo }),
    ...(errorText === undefined ? {} : { error: errorText }),
  }
}
