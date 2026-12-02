/**
 * The ONE Client-local Session Browser view preference (SB-3): the archive
 * filter (Hide default, Show, Only).
 *
 * It lives in the Client runtime, outlives every Browser open and is never
 * persisted or sent to the Host (SB-6 owns durable local preferences). It is
 * presentation state only: the archive facts themselves stay owned by the
 * Client-root `WorkspaceArchiveObservation`.
 *
 * @module @xmoon76/dsh-pi-tui/app/command/session-browser-view-owner
 */

import type { SessionBrowserArchiveFilter } from './session-browser-presentation.ts'

/** The ONE Client-local view preference owner. */
export class SessionBrowserViewOwner {
  private filterValue: SessionBrowserArchiveFilter = 'hide'
  private readonly listeners = new Set<() => void>()

  /** The active filter. */
  filter(): SessionBrowserArchiveFilter {
    return this.filterValue
  }

  /** Set the filter and notify only on a real change. */
  setFilter(next: SessionBrowserArchiveFilter): void {
    if (next === this.filterValue) return
    this.filterValue = next
    for (const listener of [...this.listeners]) listener()
  }

  /** Coalesced change notification; the consumer owns its repaint boundary. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    let active = true
    return (): void => {
      if (!active) return
      active = false
      this.listeners.delete(listener)
    }
  }
}
