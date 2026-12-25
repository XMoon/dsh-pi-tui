/**
 * Tern pane-host adapter. Tern identity is shared with the TUI terminal
 * projections, and every operation carries the explicit window key because
 * only `TERN_PANE` cannot disambiguate multiple windows (`""` is the valid
 * first-window key).
 *
 * @module @xmoon76/dsh-pi-tui/client/companion-pane/adapters/tern
 */

import { cancellationError, isCancellation } from '../../../runtime/process/tasks.ts'
import { isTernTerminal } from '../../tern-identity.ts'
import {
  DEFAULT_PANE_COMMAND_TIMEOUT_MS,
  throwIfPaneAborted,
} from '../exec.ts'
import {
  PaneHostError,
  type PaneAdapterDeps,
  type PaneExecResult,
  type PaneHandle,
  type PaneHostAdapter,
  type PaneHostProbeResult,
  type PaneSplitRequest,
} from '../types.ts'

function parseJsonObject(stdout: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}

function findLiveBlock(stdout: string, paneId: string): boolean {
  const root = parseJsonObject(stdout)
  if (root === undefined) return false
  const sessions = root.sessions
  if (!Array.isArray(sessions)) return false
  for (const session of sessions) {
    if (typeof session !== 'object' || session === null) continue
    const tabs = (session as Record<string, unknown>).tabs
    if (!Array.isArray(tabs)) continue
    for (const tab of tabs) {
      if (typeof tab !== 'object' || tab === null) continue
      const blocks = (tab as Record<string, unknown>).blocks
      if (!Array.isArray(blocks)) continue
      for (const block of blocks) {
        if (typeof block !== 'object' || block === null) continue
        const record = block as Record<string, unknown>
        if (String(record.id) === paneId && record.live === true && record.exited === null) return true
      }
    }
  }
  return false
}

function throwCommandFailure(result: PaneExecResult, action: string): never {
  if (result.timedOut) {
    throw new PaneHostError('tern', 'timeout', `tern ${action} timed out`)
  }
  throw new PaneHostError('tern', 'command-failed',
    `tern ${action} failed (exit ${String(result.exitCode ?? 'none')})`)
}

export function createTernPaneHostAdapter(deps: PaneAdapterDeps): PaneHostAdapter {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_PANE_COMMAND_TIMEOUT_MS
  const run = (args: readonly string[], signal?: AbortSignal) =>
    deps.exec('tern', args, { env: deps.env, timeoutMs, signal })

  const matchesEnvironment = (): boolean =>
    isTernTerminal(deps.env)
    && /^\d+$/.test(deps.env.TERN_PANE ?? '')
    && deps.env.TERN_WINDOW_KEY !== undefined

  return {
    id: 'tern',
    tier: 'terminal',
    matchesEnvironment,

    async probe(signal?: AbortSignal): Promise<PaneHostProbeResult | undefined> {
      if (!matchesEnvironment()) return undefined
      const windowKey = deps.env.TERN_WINDOW_KEY!
      const anchorPaneId = deps.env.TERN_PANE!
      throwIfPaneAborted(signal)
      const result = await run(['ls', '--json', '--window', windowKey], signal)
      throwIfPaneAborted(signal)
      if (result.exitCode !== 0 || result.timedOut || result.notFound) return undefined
      if (!findLiveBlock(result.stdout, anchorPaneId)) return undefined
      return {
        host: 'tern',
        tier: 'terminal',
        anchorPaneId,
        auxId: windowKey,
        capabilities: {
          supportsSizePercent: false,
          supportsSplitFromAnchor: true,
          supportsInPlaceReplace: false,
          supportsNoFocus: true,
        },
      }
    },

    async split(request: PaneSplitRequest, signal?: AbortSignal): Promise<PaneHandle> {
      if (request.argv.length < 2) {
        throw new PaneHostError('tern', 'invalid-request', 'tern split requires at least two argv entries')
      }
      if (request.auxId === undefined) {
        throw new PaneHostError('tern', 'invalid-request', 'tern split requires a window key')
      }
      const auxId = request.auxId
      const args = [
        'split', request.anchorPaneId, request.direction === 'down' ? 'down' : 'right',
        ...(request.cwd ? ['--cwd', request.cwd] : []),
        '--json', '--window', auxId,
        '--', ...request.argv,
      ]
      throwIfPaneAborted(signal)
      const result = await run(args, signal)
      throwIfPaneAborted(signal)
      if (result.timedOut || result.exitCode !== 0) throwCommandFailure(result, 'split')
      const parsed = parseJsonObject(result.stdout)
      const block = parsed?.block
      if (typeof block !== 'number' || !Number.isSafeInteger(block)) {
        throw new PaneHostError('tern', 'invalid-output', 'tern split returned an invalid block id')
      }
      const paneId = String(block)
      if (request.focus) {
        try {
          throwIfPaneAborted(signal)
          await run(['focus', paneId, '--json', '--window', auxId], signal)
          throwIfPaneAborted(signal)
        } catch (error) {
          if (isCancellation(error)) throw error
          if (signal?.aborted) throw cancellationError('companion pane command cancelled')
          // The pane already exists; a non-cancellation focus failure keeps the handle.
        }
      }
      return { host: 'tern', paneId, auxId }
    },

    async isAlive(handle: PaneHandle, signal?: AbortSignal): Promise<boolean> {
      if (handle.auxId === undefined) {
        throw new PaneHostError('tern', 'invalid-request', 'tern pane handle is missing a window key')
      }
      throwIfPaneAborted(signal)
      const result = await run(['ls', '--json', '--window', handle.auxId], signal)
      throwIfPaneAborted(signal)
      if (result.exitCode !== 0 || result.timedOut || result.notFound) throwCommandFailure(result, 'ls')
      const root = parseJsonObject(result.stdout)
      if (root === undefined || !Array.isArray(root.sessions)) {
        throw new PaneHostError('tern', 'invalid-output', 'tern ls returned invalid JSON')
      }
      return findLiveBlock(result.stdout, handle.paneId)
    },

    async focus(handle: PaneHandle, signal?: AbortSignal): Promise<void> {
      if (handle.auxId === undefined) {
        throw new PaneHostError('tern', 'invalid-request', 'tern pane handle is missing a window key')
      }
      throwIfPaneAborted(signal)
      const result = await run(['focus', handle.paneId, '--json', '--window', handle.auxId], signal)
      throwIfPaneAborted(signal)
      if (result.timedOut || result.exitCode !== 0) throwCommandFailure(result, 'focus')
    },

    async close(handle: PaneHandle, signal?: AbortSignal): Promise<void> {
      if (handle.auxId === undefined) {
        throw new PaneHostError('tern', 'invalid-request', 'tern pane handle is missing a window key')
      }
      throwIfPaneAborted(signal)
      const result = await run(['close', handle.paneId, '--json', '--window', handle.auxId], signal)
      throwIfPaneAborted(signal)
      if (result.timedOut || result.exitCode !== 0) throwCommandFailure(result, 'close')
    },
  }
}
