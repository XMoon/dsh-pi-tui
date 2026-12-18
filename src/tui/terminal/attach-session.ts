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
import { sanitizeTitleText } from './title.ts'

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
}

export type TerminalAttachReason = 'not-tty' | 'detached' | 'exited' | 'carrier-lost' | 'input-overflow'

export type TerminalAttachResult =
  | { readonly reason: 'not-tty' }
  | {
      readonly reason: 'detached' | 'exited' | 'carrier-lost' | 'input-overflow'
      readonly info?: WebTerminalInfo
      readonly error?: string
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
  return `\x1b]0;DSH Terminal: ${clean} (Ctrl+] to detach)\x07`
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
  let pendingReply = ''

  const stop = (reason: Exclude<TerminalAttachReason, 'not-tty'>, error?: string): void => {
    if (outcomeReason === undefined) outcomeReason = reason
    if (errorText === undefined && error !== undefined) errorText = error
    abort.abort()
    handle?.dispose()
  }

  const clampedDimensions = (): { readonly cols: number; readonly rows: number } => {
    const env = environment
    if (env === undefined) return { cols: stdout.columns ?? 80, rows: stdout.rows ?? 24 }
    const rawCols = Math.floor(stdout.columns ?? 80)
    const rawRows = Math.floor(stdout.rows ?? 24)
    return {
      cols: Math.min(Math.max(2, rawCols), env.maxCols),
      rows: Math.min(Math.max(1, rawRows), env.maxRows),
    }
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
    if (text.includes('\x1d')) {
      pendingReply = ''
      stop('detached')
      return
    }
    if (!writable) {
      pendingReply = ''
      return
    }
    const scan = scanTerminalInput(pendingReply + text)
    pendingReply = scan.pending
    for (const segment of scan.segments) {
      if (outcomeReason !== undefined) break
      enqueueWrite(segment.text, segment.typed)
    }
  }

  const onResize = (): void => {
    if (!writable || outcomeReason !== undefined) return
    const { cols, rows } = clampedDimensions()
    if (cols === viewportCols && rows === viewportRows) return
    viewportCols = cols
    viewportRows = rows
    enqueueResize(cols, rows)
  }

  stdout.write('\x1b[?1049h\x1b[2J\x1b[H')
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
                stdout.write(frame.screen)
                stdout.write(windowTitle(frame.info.title))
                const { cols, rows } = clampedDimensions()
                viewportCols = cols
                viewportRows = rows
                writable = frame.info.state === 'running' && frame.writable
                if (frame.info.state !== 'running') {
                  pendingReply = ''
                  stop('exited', frame.info.state === 'failed' ? frame.info.error : undefined)
                } else if (writable && (frame.info.cols !== cols || frame.info.rows !== rows)) {
                  enqueueResize(cols, rows)
                } else {
                  flushInput()
                }
                break
              }
              case 'output':
                stdout.write(frame.data)
                break
              case 'state': {
                lastInfo = frame.info
                writable = frame.info.state === 'running' && frame.writable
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
      stdout.write(RESTORE_SEQUENCE)
    }
  }

  return {
    reason: outcomeReason ?? 'carrier-lost',
    ...(lastInfo === undefined ? {} : { info: lastInfo }),
    ...(errorText === undefined ? {} : { error: errorText }),
  }
}
