import { ProcessTerminal } from '@xmoon76/pi-tui'

interface TerminalStdinReadState {
  _handle?: { reading?: boolean; readStop?: () => number }
  _readableState?: { reading?: boolean }
}

/**
 * On Windows Node stops a paused stdin read asynchronously: `onpause` runs on
 * `process.nextTick`. `ProcessTerminal.stop()` calls `stdin.pause()` and
 * immediately restores raw mode, so during synchronous screen handoffs
 * (workspace leases and fullscreen swaps) `ProcessTerminal.start()` calls
 * `setRawMode(true)` before that pending read stop runs. Libuv's Windows TTY
 * mode switch can then latch `UV_HANDLE_CANCELLATION_PENDING` together with a
 * line-buffered `ReadConsoleW` request that never completes; Node's
 * `Environment::CleanupHandles` waits for it forever, so the split Client
 * cannot reach OS exit after `/exit`.
 *
 * Perform the same stdin read-stop state transition Node's `onpause` performs,
 * before `ProcessTerminal.stop()` restores raw mode. The subsequent mode switch
 * then sees no active read and does not restart the TTY in line mode.
 */
function stopWindowsStdinReadBeforeTerminalStop(): void {
  if (process.platform !== 'win32') return
  const stdin = process.stdin as unknown as TerminalStdinReadState
  const handle = stdin._handle
  if (handle?.reading !== true || typeof handle.readStop !== 'function') return
  if (stdin._readableState !== undefined) stdin._readableState.reading = false
  handle.reading = false
  handle.readStop()
}

/** Root-owned process terminal with the Windows stop handoff fix. */
export class HostProcessTerminal extends ProcessTerminal {
  override stop(): void {
    stopWindowsStdinReadBeforeTerminalStop()
    super.stop()
  }
}
