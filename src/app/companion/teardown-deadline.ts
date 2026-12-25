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
 * Whether a companion rejection is only the cascade of its own host abort:
 * every reachable cause and every AggregateError member must itself be a
 * cancellation (or an armed abort reason). An independent failure, cleanup
 * marker, cycle, hostile accessor, or truncated graph is not a cancellation.
 */
export function isCompanionAbortCascade(error: unknown, signals: readonly AbortSignal[]): boolean {
  const reasons = new Set<unknown>()
  for (const signal of signals) {
    if (signal.aborted) reasons.add(signal.reason)
  }
  const visiting = new Set<object>()
  let visits = 0
  const check = (value: unknown): boolean => {
    if (visits >= 32) return false
    visits += 1
    if (typeof value !== 'object' || value === null) {
      return reasons.has(value) || isCancellation(value)
    }
    if (visiting.has(value)) return false
    visiting.add(value)
    try {
      const record = value as {
        readonly cause?: unknown
        readonly errors?: unknown
        readonly cleanupFailed?: unknown
      }
      if (record.cleanupFailed === true) return false
      const cause = record.cause
      const errors = record.errors
      if (Array.isArray(errors)) {
        if (errors.length === 0 || !errors.every(check)) return false
        return cause === undefined || check(cause)
      }
      if (reasons.has(value) || isCancellation(value)) {
        return cause === undefined || check(cause)
      }
      return cause !== undefined && check(cause)
    } catch {
      // A hostile thrown value cannot defeat cancellation classification.
      return false
    } finally {
      visiting.delete(value)
    }
  }
  return check(error)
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
