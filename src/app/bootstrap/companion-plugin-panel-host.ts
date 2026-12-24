/**
 * The lightweight companion plugin-panel renderer host: a standalone
 * alt-screen shell over the shared `ScrollableExtensionViewShell`. It loads no
 * plugin code, owns no plugin state and relays sanitized ExtensionView frames
 * over the private `piTuiCompanionPanel` capability.
 *
 * @module @xmoon76/dsh-pi-tui/app/bootstrap/companion-plugin-panel-host
 */

import { ProcessTerminal, TuiAltScreen, type Terminal } from '@xmoon76/pi-tui'
import type { RemoteCompanionPanelCapability } from '../application-runtime.ts'
import {
  PI_TUI_COMPANION_PANEL_CLOSE_TIMEOUT_MS,
  PI_TUI_COMPANION_PANEL_CONNECT_TIMEOUT_MS,
  PI_TUI_COMPANION_PANEL_DISCONNECT_NOTICE_MS,
  parseCompanionPanelDownlinkEvent,
  type CompanionPanelWireInputEvent,
} from '../../runtime/remote/pi-tui-companion-panel-contract.ts'
import { createDiag } from '../../runtime/process/diagnostics.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { runDetached } from '../../runtime/process/tasks.ts'
import {
  computeBodyHeight,
  ScrollableExtensionViewShell,
} from '../../tui/components/scrollable-extension-view.ts'
import { setTheme } from '../../tui/theme/runtime.ts'

export interface CompanionPluginPanelHostStdin {
  readonly isTTY?: boolean
  on(event: 'end' | 'close', listener: () => void): unknown
  off(event: 'end' | 'close', listener: () => void): unknown
}

export interface CompanionPluginPanelHostOptions {
  readonly channelId: string
  readonly panelId: string
  readonly title: string
  readonly slotClass: 'readonly-inspector' | 'interactive'
  readonly theme?: 'dark' | 'light'
  readonly capability: RemoteCompanionPanelCapability
  /** Test/composition seam over the terminal; production omits it. */
  readonly terminal?: Terminal
  /** Explicit TTY admission for headless hosts with an injected terminal. */
  readonly isTTY?: boolean
  /** Composition seam over `process.stdin`; production omits it. */
  readonly stdin?: CompanionPluginPanelHostStdin
  readonly stderr?: { write(text: string): unknown }
  readonly signal?: AbortSignal
  readonly connectTimeoutMs?: number
  readonly disconnectNoticeMs?: number
}

const MAX_INPUT_QUEUE = 64

export async function runCompanionPluginPanelHost(options: CompanionPluginPanelHostOptions): Promise<number> {
  const stderr = options.stderr ?? process.stderr
  const stdin = options.stdin ?? process.stdin
  const isTTY = options.isTTY ?? (stdin.isTTY === true && process.stdout.isTTY === true)
  if (!isTTY) {
    stderr.write('companion plugin panel view requires an interactive TTY\n')
    return 1
  }
  if (options.signal?.aborted) return 0
  if (options.theme === 'dark' || options.theme === 'light') setTheme(options.theme)

  const channelId = options.channelId
  const capability = options.capability
  const connectTimeoutMs = options.connectTimeoutMs ?? PI_TUI_COMPANION_PANEL_CONNECT_TIMEOUT_MS
  const disconnectNoticeMs = options.disconnectNoticeMs ?? PI_TUI_COMPANION_PANEL_DISCONNECT_NOTICE_MS
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })
  const terminal = options.terminal ?? new ProcessTerminal()
  let currentThemeTone: 'dark' | 'light' = options.theme === 'light' ? 'light' : 'dark'

  let settled = false
  let finish!: (code: number) => void
  const finished = new Promise<number>(resolve => { finish = resolve })
  const close = (code: number): void => {
    if (settled) return
    settled = true
    finish(code)
  }

  const attachAbort = new AbortController()
  const attachSignal = options.signal === undefined
    ? attachAbort.signal
    : AbortSignal.any([options.signal, attachAbort.signal])
  let handle: ReturnType<RemoteCompanionPanelCapability['attachCompanion']> | undefined
  let connectTimer: ReturnType<typeof setTimeout> | undefined
  let noticeTimer: ReturnType<typeof setTimeout> | undefined
  let noticeActive = false
  let localClosing = false
  let inputStopped = false
  const inputQueue: CompanionPanelWireInputEvent[] = []
  let inputPumpActive = false
  let shell!: ScrollableExtensionViewShell
  let screen!: TuiAltScreen

  const clearConnectTimer = (): void => {
    if (connectTimer !== undefined) {
      clearTimeout(connectTimer)
      connectTimer = undefined
    }
  }
  const clearNoticeTimer = (): void => {
    if (noticeTimer !== undefined) {
      clearTimeout(noticeTimer)
      noticeTimer = undefined
    }
  }
  const clearTimers = (): void => {
    clearConnectTimer()
    clearNoticeTimer()
  }

  const stopLocalWork = (): void => {
    inputStopped = true
    inputQueue.length = 0
    clearTimers()
    noticeActive = false
  }

  const abortLocalExit = (): void => {
    if (settled) return
    localClosing = true
    stopLocalWork()
    attachAbort.abort()
    try {
      handle?.dispose()
    } catch {
      // The stream handle is already being torn down by local exit.
    }
    close(0)
  }

  const endNotice = (): void => {
    if (!noticeActive) return
    noticeActive = false
    localClosing = true
    stopLocalWork()
    attachAbort.abort()
    try {
      handle?.dispose()
    } catch {
      // Local exit must not wait for the remote stream.
    }
    close(0)
  }

  const enterDisconnectNotice = (abortStream: boolean): void => {
    if (settled || noticeActive) return
    noticeActive = true
    clearConnectTimer()
    if (abortStream) {
      attachAbort.abort()
      try {
        handle?.dispose()
      } catch {
        // The notice timer/key exit still owns the local exit.
      }
    }
    shell.setView({
      kind: 'text',
      spans: [{ text: 'Main session disconnected', tone: 'textDim' }],
    })
    screen.requestRender()
    noticeTimer = setTimeout(() => {
      noticeTimer = undefined
      endNotice()
    }, Math.max(0, disconnectNoticeMs))
  }

  const enqueueInput = (event: CompanionPanelWireInputEvent): void => {
    if (localClosing || inputStopped) return
    const tail = inputQueue[inputQueue.length - 1]
    if (tail?.kind === 'resize' && event.kind === 'resize') {
      inputQueue[inputQueue.length - 1] = event
      return
    }
    if (inputQueue.length >= MAX_INPUT_QUEUE) {
      diag.warn('companion panel input queue full; dropping input', { kind: event.kind })
      return
    }
    inputQueue.push(event)
    if (inputPumpActive) return
    inputPumpActive = true
    runDetached('companion panel input pump', async () => {
      try {
        while (inputQueue.length > 0 && !inputStopped && !localClosing) {
          const next = inputQueue.shift()!
          let result: Awaited<ReturnType<RemoteCompanionPanelCapability['sendInput']>>
          try {
            result = await capability.sendInput(channelId, next, attachSignal)
          } catch (error) {
            if (!localClosing && !attachSignal.aborted) {
              diag.warn('companion panel sendInput failed', {
                channelId,
                error: safeErrorMessage(error),
              })
            }
            inputQueue.length = 0
            inputStopped = true
            return
          }
          if (!result.ok) {
            diag.warn('companion panel sendInput failed', {
              channelId,
              error: safeErrorMessage(result.error),
            })
            continue
          }
          if (!result.value.ok) {
            diag.warn('companion panel sendInput failed', {
              channelId,
              code: result.value.code,
            })
            if (result.value.code === 'channel-not-found' || result.value.code === 'not-attached-companion') {
              inputQueue.length = 0
              inputStopped = true
              return
            }
          }
        }
      } finally {
        inputPumpActive = false
      }
    }, { diag })
  }

  const onClose = (): void => {
    if (localClosing || settled) return
    localClosing = true
    stopLocalWork()
    runDetached('companion panel close channel', async () => {
      try {
        const result = await capability.closeChannel(
          channelId,
          'companion-closed',
          AbortSignal.timeout(PI_TUI_COMPANION_PANEL_CLOSE_TIMEOUT_MS),
        )
        if (!result.ok) {
          diag.warn('companion panel closeChannel failed', {
            channelId,
            error: safeErrorMessage(result.error),
          })
        }
      } catch (error) {
        diag.warn('companion panel closeChannel failed', {
          channelId,
          error: safeErrorMessage(error),
        })
      }
    }, { diag })
    attachAbort.abort()
    try {
      handle?.dispose()
    } catch {
      // The local close must not depend on remote stream teardown.
    }
    close(0)
  }

  shell = new ScrollableExtensionViewShell({
    title: options.title,
    slotClass: options.slotClass,
    initialWidth: Math.max(1, terminal.columns),
    initialHeight: Math.max(1, terminal.rows),
    initialView: {
      kind: 'text',
      spans: [{ text: 'Connecting…', tone: 'textDim' }],
    },
    getViewportHeight: () => Math.max(1, terminal.rows),
    requestRender: () => screen.requestRender(),
    onInput: (event) => { enqueueInput(event) },
    onViewportResize: (width, height) => {
      enqueueInput({ kind: 'resize', width, height })
    },
    onClose,
  })

  let lastCols = Math.max(1, terminal.columns)
  let lastRows = Math.max(1, terminal.rows)
  screen = new TuiAltScreen(terminal, undefined, undefined, {
    deferViewportListener: true,
    onFramePainted: () => {
      if (terminal.columns !== lastCols || terminal.rows !== lastRows) {
        lastCols = terminal.columns
        lastRows = terminal.rows
        shell.resetPointerGesture()
        shell.notifyViewportResize(terminal.columns, terminal.rows)
        screen.requestRender()
      }
    },
  })
  screen.setLayoutRoot(shell)
  screen.addInputListener((data) => {
    if (noticeActive) {
      endNotice()
      return { consume: true }
    }
    if (data === '\x1b[O') shell.resetPointerGesture()
    return undefined
  })
  screen.installViewportListener()

  let started = false
  try {
    screen.start()
    started = true
    screen.setFocus(shell)
    options.signal?.addEventListener('abort', abortLocalExit, { once: true })
    stdin.on('end', abortLocalExit)
    stdin.on('close', abortLocalExit)
    if (options.signal?.aborted) abortLocalExit()

    connectTimer = setTimeout(() => {
      connectTimer = undefined
      if (!settled && !noticeActive) enterDisconnectNotice(true)
    }, Math.max(0, connectTimeoutMs))

    try {
      handle = capability.attachCompanion(channelId, {
        width: Math.max(1, terminal.columns),
        height: computeBodyHeight(Math.max(1, terminal.rows)).bodyHeight,
      }, attachSignal)
    } catch (error) {
      diag.warn('companion-panel: attach stream failed', { error: safeErrorMessage(error) })
      enterDisconnectNotice(false)
    }
    if (handle !== undefined) {
      try {
        for await (const raw of handle) {
          if (localClosing || settled) break
          const event = parseCompanionPanelDownlinkEvent(raw)
          if (event === undefined) {
            diag.warn('companion-panel: ignoring malformed downlink event', { channelId })
            continue
          }
          if (event.kind === 'frame') {
            clearConnectTimer()
            if (event.themeTone !== undefined && event.themeTone !== currentThemeTone) {
              currentThemeTone = event.themeTone
              setTheme(event.themeTone)
              shell.invalidate()
            }
            if (event.title !== undefined) shell.setTitle(event.title)
            shell.setView(event.frame)
            screen.requestRender()
            continue
          }
          clearConnectTimer()
          if (event.kind === 'rejected') {
            close(0)
            break
          }
          if (event.reason === 'owner-disconnected') {
            enterDisconnectNotice(false)
          } else {
            close(0)
          }
          break
        }
        if (!settled && !noticeActive) {
          if (localClosing) close(0)
          else enterDisconnectNotice(false)
        }
      } catch (error) {
        if (!settled && !noticeActive) {
          if (localClosing) close(0)
          else {
            diag.warn('companion-panel: attach stream failed', { error: safeErrorMessage(error) })
            enterDisconnectNotice(false)
          }
        }
      } finally {
        handle.dispose()
      }
    }
    return await finished
  } finally {
    stopLocalWork()
    attachAbort.abort()
    try {
      handle?.dispose()
    } catch {
      // Cleanup must still release listeners and diagnostics.
    }
    if (started) screen.stop({ preserveScreen: true })
    options.signal?.removeEventListener('abort', abortLocalExit)
    stdin.off('end', abortLocalExit)
    stdin.off('close', abortLocalExit)
    diag.dispose()
  }
}
