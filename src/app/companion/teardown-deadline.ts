/**
 * Shared 10-second teardown marker for the companion Client session and its
 * caller-owned Context disposal. A timeout must stay distinguishable from an
 * ordinary cleanup rejection so the entry can force process exit instead of
 * leaving hung fibers and ref'd handles parked indefinitely.
 *
 * @module @xmoon76/dsh-pi-tui/app/companion/teardown-deadline
 */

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
