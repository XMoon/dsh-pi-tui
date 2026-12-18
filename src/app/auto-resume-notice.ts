/**
 * Non-intrusive discovery notices for optional Host Session auto-resume.
 *
 * The application observes the ONE semantic port after the surface is
 * mounted and reports a single informational notice on each false -> true
 * actionable transition while the decision overlay is closed. It never opens
 * the overlay, takes composer focus, or repeats the notice on progress frames.
 *
 * @module @xmoon76/dsh-pi-tui/app/auto-resume-notice
 */

import type {
  SessionAutoResumePort,
  SessionAutoResumeSnapshot,
} from '../runtime/session-auto-resume-port.ts'

export interface AutoResumeNoticeHost {
  readonly isOverlayOpen: () => boolean
  readonly notify: (text: string, kind: 'info') => void
}

export function hasActionableAutoResume(snapshot: SessionAutoResumeSnapshot): boolean {
  return snapshot.availability === 'available'
    && snapshot.view !== null
    && (snapshot.view.items.length > 0 || snapshot.view.earlierRuns.length > 0)
}

export function autoResumeNoticeText(snapshot: SessionAutoResumeSnapshot): string | undefined {
  if (snapshot.availability !== 'available' || snapshot.view === null) return undefined
  const { items, earlierRuns } = snapshot.view
  const awaiting = items.filter(item => item.status === 'awaiting-decision')
  if (awaiting.length > 0) {
    return `${awaiting.length} interrupted session(s) awaiting auto-resume — run /auto-resume`
  }
  if (earlierRuns.length > 0) {
    return `${earlierRuns.length} unclosed auto-resume report(s) — run /auto-resume`
  }
  const progress = items.filter(item => item.status === 'queued' || item.status === 'resuming')
  if (progress.length > 0) {
    return `Auto-resuming ${progress.length} session(s) — run /auto-resume`
  }
  return undefined
}

/**
 * Subscribe to the port for the surface lifetime and emit at most one notice
 * per actionable transition. The immediate read treats an already-actionable
 * initial snapshot as the initial false -> true entry.
 */
export function observeAutoResumeNotices(port: SessionAutoResumePort, host: AutoResumeNoticeHost): () => void {
  let actionable = false
  const publish = (): void => {
    const snapshot = port.getSnapshot()
    const next = hasActionableAutoResume(snapshot)
    const becameActionable = next && !actionable
    actionable = next
    if (!becameActionable || host.isOverlayOpen()) return
    const text = autoResumeNoticeText(snapshot)
    if (text !== undefined) host.notify(text, 'info')
  }
  const unsubscribe = port.subscribe(publish)
  publish()
  return unsubscribe
}
