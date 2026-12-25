/**
 * Rex pane-host adapter. Rex ships a GUI binary at an APFS
 * case-insensitive path that must never be executed; resolution walks all
 * non-GUI candidates until one proves itself with `rex version`.
 *
 * @module @xmoon76/dsh-pi-tui/client/companion-pane/adapters/rex
 */

import { delimiter, join } from 'node:path'
import { cancellationError, isCancellation } from '../../../runtime/process/tasks.ts'
import {
  DEFAULT_PANE_COMMAND_TIMEOUT_MS,
  defaultIsRegularFile,
  findPathCandidates,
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

const REX_MACOS_HELPER = '/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex'

/** Whether a candidate is the Rex GUI application binary (never execute it). */
export function isForbiddenRexGuiBinary(candidate: string): boolean {
  const normalized = candidate.replace(/\\/g, '/').toLowerCase()
  return /\/rex\.app\/contents\/macos\/rex$/.test(normalized)
}

function parseJsonObject(stdout: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}

function hasBlockId(stdout: string, blockId: string): boolean {
  const root = parseJsonObject(stdout)
  const blocks = root?.blocks
  if (!Array.isArray(blocks)) return false
  return blocks.some(block => {
    if (typeof block !== 'object' || block === null || Array.isArray(block)) return false
    return (block as Record<string, unknown>).block_id === blockId
  })
}

function throwCommandFailure(result: PaneExecResult, action: string): never {
  if (result.timedOut) {
    throw new PaneHostError('rex', 'timeout', `rex ${action} timed out`)
  }
  throw new PaneHostError('rex', 'command-failed',
    `rex ${action} failed (exit ${String(result.exitCode ?? 'none')})`)
}

export function createRexPaneHostAdapter(deps: PaneAdapterDeps): PaneHostAdapter {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_PANE_COMMAND_TIMEOUT_MS
  const platform = deps.platform ?? process.platform
  const fileExists = deps.fileExists ?? defaultIsRegularFile
  const pathDelimiter = deps.pathDelimiter ?? delimiter
  const binName = platform === 'win32' ? 'rex.exe' : 'rex'
  const rawCandidates = [
    ...((deps.env.REX_BIN_DIR ?? '') !== '' ? [join(deps.env.REX_BIN_DIR!, binName)] : []),
    ...findPathCandidates(binName, deps.env, fileExists, pathDelimiter),
    ...(platform === 'darwin' ? [REX_MACOS_HELPER] : []),
  ]
  const candidates = [...new Set(rawCandidates)]
    .filter(candidate => fileExists(candidate) && !isForbiddenRexGuiBinary(candidate))
  let resolvedBin: { readonly bin: string; readonly version: string } | undefined

  const matchesEnvironment = (): boolean => (deps.env.REX_BLOCK ?? '') !== ''

  const resolveBinary = async (
    signal?: AbortSignal,
  ): Promise<{ readonly bin: string; readonly version: string } | undefined> => {
    if (resolvedBin !== undefined) return resolvedBin
    for (const candidate of candidates) {
      throwIfPaneAborted(signal)
      let result: PaneExecResult
      try {
        result = await deps.exec(candidate, ['version'], { env: deps.env, timeoutMs, signal })
      } catch (error) {
        if (signal?.aborted) throw cancellationError('companion pane command cancelled')
        if (isCancellation(error)) throw error
        continue
      }
      throwIfPaneAborted(signal)
      if (result.exitCode !== 0 || result.timedOut || result.notFound) continue
      if (!/\brex\s+\S+/.test(result.stdout) || !/api:\s*revision\s+\d+/i.test(result.stdout)) continue
      const version = result.stdout.trim().split(/\r?\n/)[0]!.trim()
      resolvedBin = { bin: candidate, version }
      return resolvedBin
    }
    return undefined
  }

  const requireBinary = async (
    signal?: AbortSignal,
  ): Promise<{ readonly bin: string; readonly version: string }> => {
    const resolved = await resolveBinary(signal)
    if (resolved === undefined) {
      throw new PaneHostError('rex', 'command-failed', 'no supported rex binary was found')
    }
    return resolved
  }

  const run = (bin: string, args: readonly string[], signal?: AbortSignal) =>
    deps.exec(bin, args, { env: deps.env, timeoutMs, signal })

  return {
    id: 'rex',
    tier: 'terminal',
    matchesEnvironment,

    async probe(signal?: AbortSignal): Promise<PaneHostProbeResult | undefined> {
      if (!matchesEnvironment()) return undefined
      throwIfPaneAborted(signal)
      const resolved = await resolveBinary(signal)
      if (resolved === undefined) return undefined
      throwIfPaneAborted(signal)
      const result = await run(
        resolved.bin,
        ['--autostart=false', 'block', 'ls', '--json', '--short=false'],
        signal,
      )
      throwIfPaneAborted(signal)
      if (result.exitCode !== 0 || result.timedOut || result.notFound) return undefined
      if (!hasBlockId(result.stdout, deps.env.REX_BLOCK!)) return undefined
      return {
        host: 'rex',
        tier: 'terminal',
        anchorPaneId: deps.env.REX_BLOCK!,
        capabilities: {
          supportsSizePercent: true,
          supportsSplitFromAnchor: true,
          supportsInPlaceReplace: false,
          supportsNoFocus: true,
        },
        version: resolved.version,
      }
    },

    async split(request: PaneSplitRequest, signal?: AbortSignal): Promise<PaneHandle> {
      if (request.argv.length < 2) {
        throw new PaneHostError('rex', 'invalid-request', 'rex split requires at least two argv entries')
      }
      throwIfPaneAborted(signal)
      const resolved = await requireBinary(signal)
      throwIfPaneAborted(signal)
      const label = sanitizePaneTitle(request.title)
      const args = [
        '--autostart=false', 'split',
        '-b', request.anchorPaneId,
        `--split=${request.direction === 'down' ? 'below' : 'right'}`,
        ...(request.sizePercent !== undefined ? ['--ratio', String(request.sizePercent)] : []),
        ...(request.cwd ? ['-c', request.cwd] : []),
        '--shell=none',
        ...(label !== undefined ? ['--label', label] : []),
        `--focus=${request.focus ? 'true' : 'false'}`,
        '--json',
        '--', ...request.argv,
      ]
      const result = await run(resolved.bin, args, signal)
      throwIfPaneAborted(signal)
      if (result.timedOut || result.exitCode !== 0) throwCommandFailure(result, 'split')
      const root = parseJsonObject(result.stdout)
      const blockIds = root?.block_ids
      const paneId = Array.isArray(blockIds) ? blockIds[0] : undefined
      if (typeof paneId !== 'string' || paneId === '') {
        throw new PaneHostError('rex', 'invalid-output', 'rex split returned no block id')
      }
      return { host: 'rex', paneId }
    },

    async isAlive(handle: PaneHandle, signal?: AbortSignal): Promise<boolean> {
      throwIfPaneAborted(signal)
      const resolved = await requireBinary(signal)
      throwIfPaneAborted(signal)
      const result = await run(
        resolved.bin,
        ['--autostart=false', 'block', 'ls', '--json', '--short=false'],
        signal,
      )
      throwIfPaneAborted(signal)
      if (result.exitCode !== 0 || result.timedOut || result.notFound) throwCommandFailure(result, 'block ls')
      const root = parseJsonObject(result.stdout)
      if (root === undefined || !Array.isArray(root.blocks)) {
        throw new PaneHostError('rex', 'invalid-output', 'rex block ls returned invalid JSON')
      }
      return hasBlockId(result.stdout, handle.paneId)
    },

    async focus(handle: PaneHandle, signal?: AbortSignal): Promise<void> {
      throwIfPaneAborted(signal)
      const resolved = await requireBinary(signal)
      throwIfPaneAborted(signal)
      const result = await run(resolved.bin, ['--autostart=false', 'focus', handle.paneId], signal)
      throwIfPaneAborted(signal)
      if (result.timedOut || result.exitCode !== 0) throwCommandFailure(result, 'focus')
    },

    async close(handle: PaneHandle, signal?: AbortSignal): Promise<void> {
      throwIfPaneAborted(signal)
      const resolved = await requireBinary(signal)
      throwIfPaneAborted(signal)
      const result = await run(
        resolved.bin,
        ['--autostart=false', 'block', 'close', handle.paneId],
        signal,
      )
      throwIfPaneAborted(signal)
      if (result.timedOut || result.exitCode !== 0) throwCommandFailure(result, 'block close')
    },
  }
}
