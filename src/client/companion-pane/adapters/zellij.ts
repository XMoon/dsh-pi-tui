/**
 * Zellij (>= 0.44) pane-host adapter. Zellij's in-place replacement returns
 * an empty stdout on success, so replacement identities come from the
 * before/after live terminal-pane sets (plugin panes share numeric ids and
 * must be filtered out). `--no-focus` is only enabled for >= 0.45.
 *
 * @module @xmoon76/dsh-pi-tui/client/companion-pane/adapters/zellij
 */

import {
  DEFAULT_PANE_COMMAND_TIMEOUT_MS,
  sanitizePaneTitle,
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

interface LiveTerminalPane {
  readonly paneId: string
  readonly isFocused: boolean
}

const ZELLIJ_MIN_VERSION: readonly [number, number, number] = [0, 44, 0]
const ZELLIJ_NO_FOCUS_VERSION: readonly [number, number, number] = [0, 45, 0]

/** Normalize a numeric or `terminal_<N>` pane id; reject plugin/invalid ids. */
export function normalizeZellijPaneId(raw: string): string | undefined {
  if (/^\d+$/.test(raw)) return `terminal_${raw}`
  if (/^terminal_\d+$/.test(raw)) return raw
  return undefined
}

/** Parse the first semantic version tuple from `zellij --version` output. */
export function parseZellijVersion(stdout: string): readonly [number, number, number] | undefined {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(stdout)
  if (match === null) return undefined
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compareVersion(
  left: readonly [number, number, number],
  right: readonly [number, number, number],
): number {
  for (let index = 0; index < 3; index += 1) {
    const delta = left[index]! - right[index]!
    if (delta !== 0) return delta
  }
  return 0
}

function parseLiveTerminalPanes(stdout: string): LiveTerminalPane[] | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed)) return undefined
  const panes: LiveTerminalPane[] = []
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    if (record.is_plugin !== false || record.exited === true || typeof record.id !== 'number') continue
    panes.push({ paneId: `terminal_${record.id}`, isFocused: record.is_focused === true })
  }
  return panes
}

function throwCommandFailure(result: PaneExecResult, action: string): never {
  if (result.timedOut) {
    throw new PaneHostError('zellij', 'timeout', `zellij ${action} timed out`)
  }
  if (result.exitCode !== 0 && /floating panes are visible/i.test(result.stderr)) {
    throw new PaneHostError('zellij', 'floating-blocked', 'zellij cannot split while floating panes are visible')
  }
  throw new PaneHostError('zellij', 'command-failed',
    `zellij ${action} failed (exit ${String(result.exitCode ?? 'none')})`)
}

export function createZellijPaneHostAdapter(deps: PaneAdapterDeps): PaneHostAdapter {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_PANE_COMMAND_TIMEOUT_MS
  // Conservative until probe() proves the running Zellij supports --no-focus.
  let probedSupportsNoFocus = false
  const run = (args: readonly string[], signal?: AbortSignal) =>
    deps.exec('zellij', args, { env: deps.env, timeoutMs, signal })

  const matchesEnvironment = (): boolean =>
    (deps.env.ZELLIJ ?? '') !== '' && (deps.env.ZELLIJ_PANE_ID ?? '') !== ''

  const requireLiveTerminalPanes = async (signal?: AbortSignal): Promise<LiveTerminalPane[]> => {
    throwIfPaneAborted(signal)
    const result = await run(['action', 'list-panes', '--json'], signal)
    throwIfPaneAborted(signal)
    if (result.timedOut || result.exitCode !== 0) throwCommandFailure(result, 'list-panes')
    const panes = parseLiveTerminalPanes(result.stdout)
    if (panes === undefined) {
      throw new PaneHostError('zellij', 'invalid-output', 'zellij list-panes returned invalid JSON')
    }
    return panes
  }

  return {
    id: 'zellij',
    tier: 'multiplexer',
    matchesEnvironment,

    async probe(signal?: AbortSignal): Promise<PaneHostProbeResult | undefined> {
      if (!matchesEnvironment()) return undefined
      const anchorPaneId = normalizeZellijPaneId(deps.env.ZELLIJ_PANE_ID!)
      if (anchorPaneId === undefined) return undefined
      throwIfPaneAborted(signal)
      const versionResult = await run(['--version'], signal)
      throwIfPaneAborted(signal)
      if (versionResult.exitCode !== 0 || versionResult.timedOut || versionResult.notFound) return undefined
      const parsedVersion = parseZellijVersion(versionResult.stdout)
      if (parsedVersion === undefined || compareVersion(parsedVersion, ZELLIJ_MIN_VERSION) < 0) return undefined
      let panes: LiveTerminalPane[]
      try {
        panes = await requireLiveTerminalPanes(signal)
      } catch (error) {
        // The probe's availability check stays fail-soft (it proves only
        // "this host is usable here"); isAlive uses requireLiveTerminalPanes
        // directly so a failed list never reads as a dead pane.
        if (error instanceof PaneHostError) return undefined
        throw error
      }
      if (!panes.some(pane => pane.paneId === anchorPaneId)) return undefined
      const supportsNoFocus = compareVersion(parsedVersion, ZELLIJ_NO_FOCUS_VERSION) >= 0
      probedSupportsNoFocus = supportsNoFocus
      return {
        host: 'zellij',
        tier: 'multiplexer',
        anchorPaneId,
        capabilities: {
          supportsSizePercent: false,
          supportsSplitFromAnchor: false,
          supportsInPlaceReplace: true,
          supportsNoFocus,
        },
        version: versionResult.stdout.trim(),
      }
    },

    async split(request: PaneSplitRequest, signal?: AbortSignal): Promise<PaneHandle> {
      if (request.argv.length < 2) {
        throw new PaneHostError('zellij', 'invalid-request', 'zellij split requires at least two argv entries')
      }
      const title = sanitizePaneTitle(request.title)
      const noFocus = probedSupportsNoFocus && !request.focus
      if (request.replacePaneId !== undefined) {
        const before = await requireLiveTerminalPanes(signal)
        const beforeIds = new Set(before.map(pane => pane.paneId))
        const args = [
          'action', 'new-pane',
          '--in-place', '--close-replaced-pane',
          '--pane-id', request.replacePaneId,
          ...(request.cwd ? ['--cwd', request.cwd] : []),
          ...(title !== undefined ? ['-n', title] : []),
          '--close-on-exit',
          ...(noFocus ? ['--no-focus'] : []),
          '--', ...request.argv,
        ]
        throwIfPaneAborted(signal)
        const result = await run(args, signal)
        throwIfPaneAborted(signal)
        if (result.timedOut || result.exitCode !== 0) throwCommandFailure(result, 'new-pane')
        const directId = result.stdout.trim()
        if (/^terminal_\d+$/.test(directId)) return { host: 'zellij', paneId: directId }
        const after = await requireLiveTerminalPanes(signal)
        const added = after.filter(pane =>
          !beforeIds.has(pane.paneId)
          && pane.paneId !== request.anchorPaneId
          && pane.paneId !== request.replacePaneId)
        if (added.length === 1) return { host: 'zellij', paneId: added[0]!.paneId }
        if (added.length > 1 && request.focus) {
          const focused = added.filter(pane => pane.isFocused)
          if (focused.length === 1) return { host: 'zellij', paneId: focused[0]!.paneId }
        }
        throw new PaneHostError('zellij', 'invalid-output',
          'zellij in-place replacement did not identify exactly one new terminal pane')
      }
      const args = [
        'action', 'new-pane',
        '-d', request.direction === 'down' ? 'down' : 'right',
        ...(request.cwd ? ['--cwd', request.cwd] : []),
        ...(title !== undefined ? ['-n', title] : []),
        '--close-on-exit',
        ...(noFocus ? ['--no-focus'] : []),
        '--', ...request.argv,
      ]
      throwIfPaneAborted(signal)
      const result = await run(args, signal)
      throwIfPaneAborted(signal)
      if (result.timedOut || result.exitCode !== 0) throwCommandFailure(result, 'new-pane')
      const paneId = result.stdout.trim()
      if (!/^terminal_\d+$/.test(paneId)) {
        throw new PaneHostError('zellij', 'invalid-output', 'zellij new-pane returned an invalid pane id')
      }
      return { host: 'zellij', paneId }
    },

    async isAlive(handle: PaneHandle, signal?: AbortSignal): Promise<boolean> {
      const panes = await requireLiveTerminalPanes(signal)
      return panes.some(pane => pane.paneId === handle.paneId)
    },

    async focus(handle: PaneHandle, signal?: AbortSignal): Promise<void> {
      throwIfPaneAborted(signal)
      const result = await run(['action', 'focus-pane-id', handle.paneId], signal)
      throwIfPaneAborted(signal)
      if (result.timedOut || result.exitCode !== 0) throwCommandFailure(result, 'focus-pane-id')
    },

    async close(handle: PaneHandle, signal?: AbortSignal): Promise<void> {
      throwIfPaneAborted(signal)
      const result = await run(['action', 'close-pane', '--pane-id', handle.paneId], signal)
      throwIfPaneAborted(signal)
      if (result.timedOut || result.exitCode !== 0) throwCommandFailure(result, 'close-pane')
    },
  }
}
