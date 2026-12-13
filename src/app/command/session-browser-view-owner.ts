/**
 * The ONE Client-local Session Browser view preference: the archive filter
 * (Hide default, Show, Only), the grouping (Workspace default, Tree, Flat) and
 * the ordering (Activity default, Updated).
 *
 * It lives in the Client runtime, outlives every Browser open and is never
 * persisted or sent to the Host. It is presentation state only: the archive
 * facts themselves stay owned by the Client-root `WorkspaceArchiveObservation`.
 *
 * @module @xmoon76/dsh-pi-tui/app/command/session-browser-view-owner
 */

import type {
  SessionBrowserArchiveFilter,
  SessionBrowserGroupMode,
  SessionBrowserSortMode,
  SessionBrowserViewOption,
} from './session-browser-presentation.ts'

/** The ONE Client-local view preference owner. */
export class SessionBrowserViewOwner {
  private filterValue: SessionBrowserArchiveFilter = 'hide'
  private groupValue: SessionBrowserGroupMode = 'workspace'
  private sortValue: SessionBrowserSortMode = 'activity'
  private readonly listeners = new Set<() => void>()

  /** The active archive filter. */
  filter(): SessionBrowserArchiveFilter {
    return this.filterValue
  }

  /** The active grouping. */
  groupMode(): SessionBrowserGroupMode {
    return this.groupValue
  }

  /** The active ordering. */
  sortMode(): SessionBrowserSortMode {
    return this.sortValue
  }

  /** Set the archive filter and notify only on a real change. */
  setFilter(next: SessionBrowserArchiveFilter): void {
    if (next === this.filterValue) return
    this.filterValue = next
    this.notify()
  }

  /** Set the grouping and notify only on a real change. */
  setGroupMode(next: SessionBrowserGroupMode): void {
    if (next === this.groupValue) return
    this.groupValue = next
    this.notify()
  }

  /** Set the ordering and notify only on a real change. */
  setSortMode(next: SessionBrowserSortMode): void {
    if (next === this.sortValue) return
    this.sortValue = next
    this.notify()
  }

  /** Apply ONE typed single-field View Options mutation. */
  setOption(option: SessionBrowserViewOption): void {
    if (option.kind === 'group') this.setGroupMode(option.value)
    else if (option.kind === 'sort') this.setSortMode(option.value)
    else this.setFilter(option.value)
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

  /** Commit one real field change, then notify its subscribers. */
  private notify(): void {
    for (const listener of [...this.listeners]) listener()
  }
}
