/**
 * Shared 10-second teardown marker and abort-cascade classification for the
 * companion Client session and its caller-owned Context disposal. A timeout
 * must stay distinguishable from an ordinary cleanup rejection so the entry
 * can force process exit instead of leaving hung fibers and ref'd handles
 * parked indefinitely.
 *
 * @module @xmoon76/dsh-pi-tui/app/companion/teardown-deadline
 */

import type { Diag } from '../../runtime/process/diagnostics.ts'
import { isCancellation } from '../../runtime/process/tasks.ts'
import { mergeCause } from '../remote/dispose-cause.ts'

export const COMPANION_TEARDOWN_DEADLINE_MS = 10_000

export function companionTeardownTimeout(errorMessage = 'companion client: teardown deadline exceeded'): Error & {
  readonly companionTeardownTimedOut: true
} {
  return Object.assign(new Error(errorMessage), { companionTeardownTimedOut: true as const })
}

export function isCompanionTeardownTimeout(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && (error as { readonly companionTeardownTimedOut?: unknown }).companionTeardownTimedOut === true
}

/**
 * Whether a companion rejection is only the cascade of its own host abort: a
 * cancellation/AbortError, one of the armed abort reasons itself, or a wrapper
 * whose cause chain (including AggregateError members) reaches one of those.
 * An independent failure that happens to land after the abort is never a
 * cancellation, and a cleanup failure attached to an abort error stays a
 * failure.
 */
export function isCompanionAbortCascade(error: unknown, signals: readonly AbortSignal[]): boolean {
  const reasons = new Set<unknown>()
  for (const signal of signals) {
    if (signal.aborted) reasons.add(signal.reason)
  }
  const seen = new Set<unknown>()
  const pending: unknown[] = [error]
  let aborted = false
  while (pending.length > 0 && seen.size < 32) {
    const current = pending.pop()
    if (current === undefined || seen.has(current)) continue
    seen.add(current)
    if (reasons.has(current) || isCancellation(current)) aborted = true
    if (typeof current !== 'object' || current === null) continue
    try {
      const record = current as {
        readonly cause?: unknown
        readonly errors?: unknown
        readonly cleanupFailed?: unknown
      }
      if (record.cleanupFailed === true) return false
      if (record.cause !== undefined) pending.push(record.cause)
      if (Array.isArray(record.errors)) pending.push(...record.errors)
    } catch {
      // A hostile thrown value cannot defeat cancellation classification.
    }
  }
  return aborted
}

export async function disposeStepsWithinDeadline(
  steps: readonly (() => Promise<void> | void)[],
  diag: Diag,
): Promise<unknown | undefined> {
  const errors: unknown[] = []
  const work = (async (): Promise<unknown[]> => {
    for (const step of steps) {
      try {
        await step()
      } catch (error) {
        errors.push(error)
      }
    }
    return errors
  })()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => resolve('timeout'), COMPANION_TEARDOWN_DEADLINE_MS)
  })
  const outcome = await Promise.race([work, timeout])
  if (timer !== undefined) clearTimeout(timer)
  if (outcome === 'timeout') {
    diag.warn('companion client: teardown deadline exceeded', { deadlineMs: COMPANION_TEARDOWN_DEADLINE_MS })
    return companionTeardownTimeout()
  }
  if (outcome.length === 0) return undefined
  const first = outcome[0] instanceof Error ? outcome[0] : new Error(String(outcome[0]))
  for (const extra of outcome.slice(1)) mergeCause(first, extra)
  return first
}

export function combinePrimaryAndCleanup(primary: unknown, cleanup: unknown): Error {
  const failure = primary instanceof Error ? primary : new Error(String(primary))
  const merged = mergeCause(failure, cleanup)
  if (isCompanionTeardownTimeout(primary) || isCompanionTeardownTimeout(cleanup)) {
    return Object.assign(merged, { companionTeardownTimedOut: true as const })
  }
  return merged
}
