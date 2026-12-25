/**
 * Herdr pane-host adapter. Herdr injects `HC_TERMINAL_ID` (never
 * `TERM_PROGRAM`, which is `ghostty` in a Herdr pane); `herdr-app ls`
 * takes no `--json` flag and returns JSON on piped stdout.
 *
 * @module @xmoon76/dsh-pi-tui/client/companion-pane/adapters/herdr-app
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

function parseJsonObject(stdout: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}

/** Iterate the `spaces[].tabs[].terminals[]` entries of a `herdr-app ls` payload. */
function terminalEntries(root: Record<string, unknown>): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = []
  const spaces = root.spaces
  if (!Array.isArray(spaces)) return result
  for (const space of spaces) {
    if (typeof space !== 'object' || space === null) continue
    const tabs = (space as Record<string, unknown>).tabs
    if (!Array.isArray(tabs)) continue
    for (const tab of tabs) {
      if (typeof tab !== 'object' || tab === null) continue
      const terminals = (tab as Record<string, unknown>).terminals
      if (!Array.isArray(terminals)) continue
      for (const terminal of terminals) {
        if (typeof terminal === 'object' && terminal !== null && !Array.isArray(terminal)) {
          result.push(terminal as Record<string, unknown>)
        }
      }
    }
  }
  return result
}

function throwFailure(result: PaneExecResult, action: string): never {
  if (result.timedOut) {
    throw new PaneHostError('herdr-app', 'timeout', `herdr-app ${action} timed out`)
  }
  throw new PaneHostError('herdr-app', 'command-failed',
    `herdr-app ${action} failed (exit ${String(result.exitCode ?? 'none')})`)
}

function assertOk(stdout: string, result: PaneExecResult, action: string): void {
  if (result.timedOut || result.exitCode !== 0) throwFailure(result, action)
  const data = parseJsonObject(stdout)
  if (data === undefined) {
    throw new PaneHostError('herdr-app', 'invalid-output', `herdr-app ${action} returned invalid JSON`)
  }
  if (typeof data.error === 'string' || data.ok !== true) {
    throw new PaneHostError('herdr-app', 'command-failed', `herdr-app ${action} was rejected`)
  }
}

export function createHerdrAppPaneHostAdapter(deps: PaneAdapterDeps): PaneHostAdapter {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_PANE_COMMAND_TIMEOUT_MS
  const run = (args: readonly string[], signal?: AbortSignal) =>
    deps.exec('herdr-app', args, { env: deps.env, timeoutMs, signal })

  const matchesEnvironment = (): boolean => (deps.env.HC_TERMINAL_ID ?? '') !== ''

  return {
    id: 'herdr-app',
    tier: 'terminal',
    matchesEnvironment,

    async probe(signal?: AbortSignal): Promise<PaneHostProbeResult | undefined> {
      if (!matchesEnvironment()) return undefined
      throwIfPaneAborted(signal)
      const result = await run(['ls'], signal)
      throwIfPaneAborted(signal)
      if (result.exitCode !== 0 || result.timedOut || result.notFound) return undefined
      const root = parseJsonObject(result.stdout)
      if (root === undefined) return undefined
      const entry = terminalEntries(root).find(terminal => terminal.terminal === deps.env.HC_TERMINAL_ID)
      if (entry === undefined || typeof entry.pane !== 'string' || entry.pane === '') return undefined
      return {
        host: 'herdr-app',
        tier: 'terminal',
        anchorPaneId: entry.pane,
        auxId: deps.env.HC_TERMINAL_ID!,
        capabilities: {
          supportsSizePercent: false,
          supportsSplitFromAnchor: true,
          supportsInPlaceReplace: false,
          supportsNoFocus: false,
        },
      }
    },

    async split(request: PaneSplitRequest, signal?: AbortSignal): Promise<PaneHandle> {
      if (request.argv.length < 2) {
        throw new PaneHostError('herdr-app', 'invalid-request', 'herdr-app split requires at least two argv entries')
      }
      const payload = JSON.stringify({
        direction: request.direction,
        pane: request.anchorPaneId,
        argv: [...request.argv],
      })
      throwIfPaneAborted(signal)
      const result = await run(['do', 'pane.split', payload], signal)
      throwIfPaneAborted(signal)
      if (result.timedOut) throwFailure(result, 'pane.split')
      const data = parseJsonObject(result.stdout)
      if (result.exitCode !== 0 || (data !== undefined && typeof data.error === 'string')) {
        throw new PaneHostError('herdr-app', 'command-failed',
          `herdr-app pane.split failed (exit ${String(result.exitCode ?? 'none')})`)
      }
      if (data === undefined) {
        throw new PaneHostError('herdr-app', 'invalid-output', 'herdr-app pane.split returned invalid JSON')
      }
      if (typeof data.pane !== 'string' || data.pane === '') {
        throw new PaneHostError('herdr-app', 'invalid-output', 'herdr-app pane.split returned no pane id')
      }
      const auxId = typeof data.terminal === 'string' && data.terminal !== '' ? data.terminal : undefined
      return {
        host: 'herdr-app',
        paneId: data.pane,
        ...(auxId === undefined ? {} : { auxId }),
      }
    },

    async isAlive(handle: PaneHandle, signal?: AbortSignal): Promise<boolean> {
      throwIfPaneAborted(signal)
      const result = await run(['ls'], signal)
      throwIfPaneAborted(signal)
      if (result.exitCode !== 0 || result.timedOut || result.notFound) throwFailure(result, 'ls')
      const root = parseJsonObject(result.stdout)
      if (root === undefined) {
        throw new PaneHostError('herdr-app', 'invalid-output', 'herdr-app ls returned invalid JSON')
      }
      if (typeof root.error === 'string' || root.ok === false) {
        throw new PaneHostError('herdr-app', 'command-failed', 'herdr-app ls was rejected')
      }
      if (!Array.isArray(root.spaces)) {
        throw new PaneHostError('herdr-app', 'invalid-output', 'herdr-app ls returned an unusable payload')
      }
      return terminalEntries(root).some(terminal => terminal.pane === handle.paneId)
    },

    async focus(handle: PaneHandle, signal?: AbortSignal): Promise<void> {
      throwIfPaneAborted(signal)
      const result = await run(['do', 'pane.focus', JSON.stringify({ pane: handle.paneId })], signal)
      throwIfPaneAborted(signal)
      assertOk(result.stdout, result, 'pane.focus')
    },

    async close(handle: PaneHandle, signal?: AbortSignal): Promise<void> {
      throwIfPaneAborted(signal)
      const result = await run(['do', 'pane.close', JSON.stringify({ pane: handle.paneId })], signal)
      throwIfPaneAborted(signal)
      assertOk(result.stdout, result, 'pane.close')
    },
  }
}
