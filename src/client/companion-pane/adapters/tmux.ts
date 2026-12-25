/**
 * tmux pane-host adapter. tmux is the innermost multiplexer tier: it
 * supports percent sizing, anchor-targeted splits, and no-focus creation.
 *
 * @module @xmoon76/dsh-pi-tui/client/companion-pane/adapters/tmux
 */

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

/** Escape a `-c` cwd path so tmux format expansion keeps literal `#` characters. */
export function escapeTmuxCwd(cwd: string): string {
  return cwd.replace(/#/g, '##')
}

/**
 * Escape only a trailing command separator token: tmux treats a trailing
 * `;` as a command boundary, while a semicolon inside an argument is literal.
 */
export function escapeTmuxArg(arg: string): string {
  return arg.endsWith(';') ? `${arg.slice(0, -1)}\\;` : arg
}

function linesOf(stdout: string): Set<string> {
  return new Set(stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line !== ''))
}

function throwCommandFailure(result: PaneExecResult, action: string): never {
  if (result.timedOut) {
    throw new PaneHostError('tmux', 'timeout', `tmux ${action} timed out`)
  }
  throw new PaneHostError('tmux', 'command-failed', `tmux ${action} failed (exit ${String(result.exitCode ?? 'none')})`)
}

export function createTmuxPaneHostAdapter(deps: PaneAdapterDeps): PaneHostAdapter {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_PANE_COMMAND_TIMEOUT_MS
  const run = (args: readonly string[], signal?: AbortSignal) =>
    deps.exec('tmux', args, { env: deps.env, timeoutMs, signal })

  const matchesEnvironment = (): boolean =>
    (deps.env.TMUX ?? '') !== '' && /^%\d+$/.test(deps.env.TMUX_PANE ?? '')

  return {
    id: 'tmux',
    tier: 'multiplexer',
    matchesEnvironment,

    async probe(signal?: AbortSignal): Promise<PaneHostProbeResult | undefined> {
      if (!matchesEnvironment()) return undefined
      throwIfPaneAborted(signal)
      const versionResult = await run(['-V'], signal)
      throwIfPaneAborted(signal)
      if (versionResult.exitCode !== 0 || versionResult.notFound || versionResult.timedOut) return undefined
      const version = versionResult.stdout.trim()
      const panesResult = await run(['list-panes', '-a', '-F', '#{pane_id}'], signal)
      throwIfPaneAborted(signal)
      if (panesResult.exitCode !== 0) return undefined
      if (!linesOf(panesResult.stdout).has(deps.env.TMUX_PANE!)) return undefined
      return {
        host: 'tmux',
        tier: 'multiplexer',
        anchorPaneId: deps.env.TMUX_PANE!,
        capabilities: {
          supportsSizePercent: true,
          supportsSplitFromAnchor: true,
          supportsInPlaceReplace: false,
          supportsNoFocus: true,
        },
        version,
      }
    },

    async split(request: PaneSplitRequest, signal?: AbortSignal): Promise<PaneHandle> {
      if (request.argv.length < 2) {
        throw new PaneHostError('tmux', 'invalid-request', 'tmux split requires at least two argv entries')
      }
      const args = [
        'split-window',
        request.direction === 'down' ? '-v' : '-h',
        ...(request.sizePercent !== undefined ? ['-l', `${request.sizePercent}%`] : []),
        ...(!request.focus ? ['-d'] : []),
        ...(request.cwd ? ['-c', escapeTmuxCwd(request.cwd)] : []),
        '-t', request.anchorPaneId,
        '-P', '-F', '#{pane_id}',
        '--', ...request.argv.map(escapeTmuxArg),
      ]
      throwIfPaneAborted(signal)
      const result = await run(args, signal)
      throwIfPaneAborted(signal)
      if (result.timedOut) {
        throw new PaneHostError('tmux', 'timeout', 'tmux split-window timed out')
      }
      if (result.exitCode !== 0) {
        if (/no space for a new pane/i.test(result.stderr)) {
          throw new PaneHostError('tmux', 'no-space', 'tmux has no space for a new pane')
        }
        throw new PaneHostError('tmux', 'command-failed',
          `tmux split-window failed (exit ${String(result.exitCode ?? 'none')})`)
      }
      const paneId = result.stdout.trim()
      if (!/^%\d+$/.test(paneId)) {
        throw new PaneHostError('tmux', 'invalid-output', 'tmux split-window returned an invalid pane id')
      }
      return { host: 'tmux', paneId }
    },

    async isAlive(handle: PaneHandle, signal?: AbortSignal): Promise<boolean> {
      throwIfPaneAborted(signal)
      const result = await run(['list-panes', '-a', '-F', '#{pane_id}'], signal)
      throwIfPaneAborted(signal)
      if (result.timedOut || result.exitCode !== 0) throwCommandFailure(result, 'list-panes')
      const ids = linesOf(result.stdout)
      if ([...ids].some(id => !/^%\d+$/u.test(id))) {
        throw new PaneHostError('tmux', 'invalid-output', 'tmux list-panes returned an invalid pane id')
      }
      return ids.has(handle.paneId)
    },

    async focus(handle: PaneHandle, signal?: AbortSignal): Promise<void> {
      throwIfPaneAborted(signal)
      const result = await run(['select-pane', '-t', handle.paneId], signal)
      throwIfPaneAborted(signal)
      if (result.timedOut || result.exitCode !== 0) throwCommandFailure(result, 'select-pane')
    },

    async close(handle: PaneHandle, signal?: AbortSignal): Promise<void> {
      throwIfPaneAborted(signal)
      const result = await run(['kill-pane', '-t', handle.paneId], signal)
      throwIfPaneAborted(signal)
      if (result.timedOut || result.exitCode !== 0) throwCommandFailure(result, 'kill-pane')
    },
  }
}
