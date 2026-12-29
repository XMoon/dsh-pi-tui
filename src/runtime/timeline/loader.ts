/**
 * Single-flight lazy loader for the official Timeline headless closure.
 * @module @xmoon76/dsh-pi-tui/runtime/timeline/loader
 */

import type { TimelineHeadlessModule } from './port.ts'

let loaded: TimelineHeadlessModule | undefined
let pending: Promise<TimelineHeadlessModule> | undefined

/** The loaded closure, or undefined before the first successful load. */
export function peekTimelineHeadless(): TimelineHeadlessModule | undefined {
  return loaded
}

/** Load the closure once; a failed attempt may be retried by a later call. */
export function loadTimelineHeadless(): Promise<TimelineHeadlessModule> {
  if (loaded !== undefined) return Promise.resolve(loaded)
  if (pending !== undefined) return pending
  const request = import('./headless-closure.ts').then(
    (module) => {
      loaded = module as unknown as TimelineHeadlessModule
      pending = undefined
      return loaded
    },
    (error: unknown) => {
      pending = undefined
      throw error
    },
  )
  pending = request
  return request
}

/** Drop the cached module identity (used by isolated tests). */
export function resetTimelineHeadlessForTest(): void {
  loaded = undefined
  pending = undefined
}
