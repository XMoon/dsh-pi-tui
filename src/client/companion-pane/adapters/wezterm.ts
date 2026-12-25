/**
 * WezTerm pane-host adapter. Every command is pinned with `--no-auto-start`
 * so a probe or pane operation never launches a background mux server.
 *
 * @module @xmoon76/dsh-pi-tui/client/companion-pane/adapters/wezterm
 */

import { delimiter } from 'node:path'
import {
  DEFAULT_PANE_COMMAND_TIMEOUT_MS,
  defaultIsRegularFile,
  findPathCandidates,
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

const WEZTERM_MIN_DATE = 20230326
const WEZTERM_MACOS_BINARY = '/Applications/WezTerm.app/Contents/MacOS/wezterm'

function parsedPaneList(stdout: string): readonly unknown[] | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout)
    return Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function containsPaneId(items: readonly unknown[], paneId: string): boolean {
  return items.some(item => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return false
    return String((item as Record<string, unknown>).pane_id) === paneId
  })
}

function parseVersionDate(stdout: string): number | undefined {
  const match = /(\d{8})/.exec(stdout)
  return match === null ? undefined : Number(match[1])
}

function throwCommandFailure(result: PaneExecResult, action: string): never {
  if (result.timedOut) {
    throw new PaneHostError('wezterm', 'timeout', `wezterm ${action} timed out`)
  }
  throw new PaneHostError('wezterm', 'command-failed',
    `wezterm ${action} failed (exit ${String(result.exitCode ?? 'none')})`)
}

export function createWeztermPaneHostAdapter(deps: PaneAdapterDeps): PaneHostAdapter {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_PANE_COMMAND_TIMEOUT_MS
  const platform = deps.platform ?? process.platform
  const fileExists = deps.fileExists ?? defaultIsRegularFile
  const pathDelimiter = deps.pathDelimiter ?? delimiter
  const binName = platform === 'win32' ? 'wezterm.exe' : 'wezterm'
  const candidates = [...new Set([
    ...findPathCandidates(binName, deps.env, fileExists, pathDelimiter),
    ...(platform === 'darwin' && fileExists(WEZTERM_MACOS_BINARY) ? [WEZTERM_MACOS_BINARY] : []),
    binName,
  ])]
  let resolvedBin: { readonly bin: string; readonly version: string } | undefined

  const matchesEnvironment = (): boolean =>
    /^\d+$/.test(deps.env.WEZTERM_PANE ?? '') && (deps.env.WEZTERM_UNIX_SOCKET ?? '') !== ''

  const resolveBinary = async (
    signal?: AbortSignal,
  ): Promise<{ readonly bin: string; readonly version: string } | undefined> => {
    if (resolvedBin !== undefined) return resolvedBin
    for (const candidate of candidates) {
      throwIfPaneAborted(signal)
      const result = await deps.exec(candidate, ['--version'], { env: deps.env, timeoutMs, signal })
      throwIfPaneAborted(signal)
      if (result.exitCode !== 0 || result.timedOut || result.notFound) continue
      const versionDate = parseVersionDate(result.stdout)
      if (versionDate === undefined || versionDate < WEZTERM_MIN_DATE) continue
      resolvedBin = { bin: candidate, version: result.stdout.trim() }
      return resolvedBin
    }
    return undefined
  }

  const requireBinary = async (
    signal?: AbortSignal,
  ): Promise<{ readonly bin: string; readonly version: string }> => {
    const resolved = await resolveBinary(signal)
    if (resolved === undefined) {
      throw new PaneHostError('wezterm', 'command-failed', 'no supported wezterm binary was found')
    }
    return resolved
  }

  const run = (bin: string, args: readonly string[], signal?: AbortSignal) =>
    deps.exec(bin, args, { env: deps.env, timeoutMs, signal })

  return {
    id: 'wezterm',
    tier: 'terminal',
    matchesEnvironment,

    async probe(signal?: AbortSignal): Promise<PaneHostProbeResult | undefined> {
      if (!matchesEnvironment()) return undefined
      throwIfPaneAborted(signal)
      const resolved = await resolveBinary(signal)
      if (resolved === undefined) return undefined
      throwIfPaneAborted(signal)
      const result = await run(resolved.bin, ['cli', '--no-auto-start', 'list', '--format', 'json'], signal)
      throwIfPaneAborted(signal)
      if (result.exitCode !== 0 || result.timedOut || result.notFound) return undefined
      const items = parsedPaneList(result.stdout)
      if (items === undefined || !containsPaneId(items, deps.env.WEZTERM_PANE!)) return undefined
      return {
        host: 'wezterm',
        tier: 'terminal',
        anchorPaneId: deps.env.WEZTERM_PANE!,
        capabilities: {
          supportsSizePercent: true,
          supportsSplitFromAnchor: true,
          supportsInPlaceReplace: false,
          supportsNoFocus: false,
        },
        version: resolved.version,
      }
    },

    async split(request: PaneSplitRequest, signal?: AbortSignal): Promise<PaneHandle> {
      if (request.argv.length < 2) {
        throw new PaneHostError('wezterm', 'invalid-request', 'wezterm split requires at least two argv entries')
      }
      throwIfPaneAborted(signal)
      const resolved = await requireBinary(signal)
      throwIfPaneAborted(signal)
      const args = [
        'cli', '--no-auto-start', 'split-pane',
        '--pane-id', request.anchorPaneId,
        request.direction === 'down' ? '--bottom' : '--right',
        ...(request.sizePercent !== undefined ? ['--percent', String(request.sizePercent)] : []),
        ...(request.cwd ? ['--cwd', request.cwd] : []),
        '--', ...request.argv,
      ]
      const result = await run(resolved.bin, args, signal)
      throwIfPaneAborted(signal)
      if (result.timedOut || result.exitCode !== 0) throwCommandFailure(result, 'split-pane')
      const paneId = result.stdout.trim()
      if (!/^\d+$/.test(paneId)) {
        throw new PaneHostError('wezterm', 'invalid-output', 'wezterm split-pane returned an invalid pane id')
      }
      return { host: 'wezterm', paneId }
    },

    async isAlive(handle: PaneHandle, signal?: AbortSignal): Promise<boolean> {
      throwIfPaneAborted(signal)
      const resolved = await requireBinary(signal)
      throwIfPaneAborted(signal)
      const result = await run(resolved.bin, ['cli', '--no-auto-start', 'list', '--format', 'json'], signal)
      throwIfPaneAborted(signal)
      if (result.exitCode !== 0 || result.timedOut || result.notFound) throwCommandFailure(result, 'list')
      const items = parsedPaneList(result.stdout)
      if (items === undefined) {
        throw new PaneHostError('wezterm', 'invalid-output', 'wezterm list returned invalid JSON')
      }
      return containsPaneId(items, handle.paneId)
    },

    async focus(handle: PaneHandle, signal?: AbortSignal): Promise<void> {
      throwIfPaneAborted(signal)
      const resolved = await requireBinary(signal)
      throwIfPaneAborted(signal)
      const result = await run(
        resolved.bin,
        ['cli', '--no-auto-start', 'activate-pane', '--pane-id', handle.paneId],
        signal,
      )
      throwIfPaneAborted(signal)
      if (result.timedOut || result.exitCode !== 0) throwCommandFailure(result, 'activate-pane')
    },

    async close(handle: PaneHandle, signal?: AbortSignal): Promise<void> {
      throwIfPaneAborted(signal)
      const resolved = await requireBinary(signal)
      throwIfPaneAborted(signal)
      const result = await run(
        resolved.bin,
        ['cli', '--no-auto-start', 'kill-pane', '--pane-id', handle.paneId],
        signal,
      )
      throwIfPaneAborted(signal)
      if (result.timedOut || result.exitCode !== 0) throwCommandFailure(result, 'kill-pane')
    },
  }
}
