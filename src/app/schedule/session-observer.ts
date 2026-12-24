/**
 * The lightweight observer behind the Main-session scheduled-task badge. It
 * projects the Host Schedule port's authoritative catalog into per-Session
 * active counts; it never owns tasks, timers or a second schedule store.
 *
 * @module @xmoon76/dsh-pi-tui/app/schedule/session-observer
 */

import type { ScheduleCatalogEntry, SchedulePort } from '../../runtime/schedule-port.ts'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import type { ScheduleOwnedRunner } from './workspace-controller.ts'

/** Count active tasks bound to each existing Session; `new` targets have no
 *  session to notify yet and are excluded. */
export function countActiveSchedulesBySession(
  entries: readonly ScheduleCatalogEntry[],
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>()
  for (const entry of entries) {
    if (entry.status !== 'active' || entry.target.kind === 'new') continue
    const sessionId = entry.target.sessionId
    if (sessionId === undefined) continue
    counts.set(sessionId, (counts.get(sessionId) ?? 0) + 1)
  }
  return counts
}

/** The observer consumed by the runner composition and its lifecycle owner. */
export interface SessionScheduleObserver {
  start(): void
  countForSession(sessionId: string | undefined): number
  dispose(): void
}

export interface SessionScheduleObserverDeps {
  readonly port: SchedulePort
  readonly runOwned: ScheduleOwnedRunner
  readonly diag?: Diag
  readonly onChange?: () => void
}

/** Observe the selected Host's Schedule domain for the Main-session badge. */
export function createSessionScheduleObserver(deps: SessionScheduleObserverDeps): SessionScheduleObserver {
  let started = false
  let disposed = false
  let generation = 0
  let inFlightAbort: AbortController | undefined
  let unsubscribe: (() => void) | undefined
  let counts: ReadonlyMap<string, number> = new Map()

  const refresh = (): void => {
    if (disposed) return
    inFlightAbort?.abort()
    const abort = new AbortController()
    inFlightAbort = abort
    const current = ++generation
    deps.runOwned('session schedule badge catalog', async () => {
      let next: ReadonlyMap<string, number>
      try {
        const entries = await deps.port.catalog(abort.signal)
        if (disposed || current !== generation || abort.signal.aborted) return
        next = countActiveSchedulesBySession(entries)
      } catch (error) {
        if (disposed || current !== generation || abort.signal.aborted) return
        deps.diag?.warn('session schedule badge catalog failed', { error: safeErrorMessage(error) })
        return
      } finally {
        if (inFlightAbort === abort) inFlightAbort = undefined
      }
      counts = next
      deps.onChange?.()
    })
  }

  return {
    start(): void {
      if (started || disposed) return
      started = true
      try {
        unsubscribe = deps.port.onChanged(() => { refresh() })
      } catch (error) {
        deps.diag?.warn('session schedule observer subscribe failed', { error: safeErrorMessage(error) })
      }
      refresh()
    },
    countForSession(sessionId: string | undefined): number {
      return sessionId === undefined ? 0 : counts.get(sessionId) ?? 0
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      generation += 1
      const release = unsubscribe
      unsubscribe = undefined
      try {
        release?.()
      } finally {
        inFlightAbort?.abort()
        inFlightAbort = undefined
      }
    },
  }
}
