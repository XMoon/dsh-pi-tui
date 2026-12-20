/**
 * Shared companion-pane command execution and pure helpers. The executor
 * keeps subprocesses shell-free, bounded, and cancellation-first: an
 * aborted lifecycle signal always rejects as a cancellation, never as a
 * business timeout or a dead pane.
 *
 * @module @xmoon76/dsh-pi-tui/client/companion-pane/exec
 */

import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { cancellationError, isCancellation } from '../../runtime/process/tasks.ts'
import type { PaneExecFile, PaneExecResult } from './types.ts'

export const DEFAULT_PANE_COMMAND_TIMEOUT_MS = 3000

const MAX_BUFFER_BYTES = 4 * 1024 * 1024

/** Throw the canonical cancellation error once the lifecycle signal aborts. */
export function throwIfPaneAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw cancellationError('companion pane command cancelled')
}

/** Create the real shell-free execFile-backed pane command runner. */
export function createPaneExecFile(): PaneExecFile {
  return (file, args, options) => {
    if (options.signal?.aborted) {
      return Promise.reject(cancellationError('companion pane command cancelled'))
    }
    return new Promise<PaneExecResult>((resolve, reject) => {
      execFile(
        file,
        [...args],
        {
          shell: false,
          windowsHide: true,
          env: options.env,
          timeout: options.timeoutMs,
          maxBuffer: MAX_BUFFER_BYTES,
          encoding: 'utf8',
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
        (error, stdout, stderr) => {
          const out = String(stdout)
          const err = String(stderr)
          if (options.signal?.aborted || isCancellation(error)) {
            reject(cancellationError('companion pane command cancelled'))
            return
          }
          if (error === null) {
            resolve({ exitCode: 0, stdout: out, stderr: err, timedOut: false, notFound: false })
            return
          }
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'ENOENT') {
            resolve({
              exitCode: null,
              stdout: '',
              stderr: '',
              timedOut: false,
              notFound: true,
              errorCode: 'ENOENT',
            })
            return
          }
          const killed = (error as Error & { killed?: unknown }).killed === true
          const timedOut = killed || code === 'ETIMEDOUT'
          const exitCode = typeof code === 'number' ? code : null
          const errorCode = typeof code === 'string' ? code : undefined
          const signal = (error as Error & { signal?: unknown }).signal
          resolve({
            exitCode,
            stdout: out,
            stderr: err,
            ...(typeof signal === 'string' ? { signal: signal as NodeJS.Signals } : {}),
            timedOut,
            notFound: false,
            ...(errorCode === undefined ? {} : { errorCode }),
          })
        },
      )
    })
  }
}

/** Whether `path` is a regular file (a same-named directory is not a binary). */
export function defaultIsRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** Ordered, de-duplicated PATH candidates that pass `fileExists`. */
export function findPathCandidates(
  binName: string,
  env: NodeJS.ProcessEnv,
  fileExists: (path: string) => boolean,
  pathDelimiter: string = delimiter,
): string[] {
  const candidates: string[] = []
  const seen = new Set<string>()
  for (const dir of (env.PATH ?? '').split(pathDelimiter)) {
    if (dir === '') continue
    const candidate = join(dir, binName)
    if (seen.has(candidate) || !fileExists(candidate)) continue
    seen.add(candidate)
    candidates.push(candidate)
  }
  return candidates
}

/** Strip control characters, trim, and bound a pane title to 80 characters. */
export function sanitizePaneTitle(title: string | undefined): string | undefined {
  if (title === undefined) return undefined
  const cleaned = title.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80)
  return cleaned === '' ? undefined : cleaned
}
