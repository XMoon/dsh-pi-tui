/**
 * Transport-neutral semantic port for the optional official Session
 * auto-resume capability. The package is not a direct dependency of this
 * bundle, so the client-side shapes mirror the published `/types` wire types
 * structurally without importing the experimental package.
 *
 * The Host `sessionAutoResume` service is the only state authority. A Client
 * keeps only the latest whole-view frame for the current Connection
 * generation; a missing namespace or a disposed/unavailable stream is the
 * ordinary `unavailable` state, never a local queue or cached view.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/session-auto-resume-port
 */

export type SessionAutoResumePreviousRun = 'settled' | 'unsettled'

export type SessionAutoResumeStatus = 'awaiting-decision' | 'queued' | 'resuming' | 'resumed' | 'failed'

export interface SessionAutoResumeItem {
  readonly sessionId: string
  readonly title?: string
  readonly status: SessionAutoResumeStatus
  readonly error?: string
  readonly errorCode?: string
}

export interface SessionAutoResumeReportItem {
  readonly sessionId: string
  readonly title?: string
  readonly status: 'resumed' | 'failed'
  readonly error?: string
  readonly errorCode?: string
}

export interface SessionAutoResumeEarlierRun {
  readonly runId: string
  readonly startedAt: number
  readonly items: readonly SessionAutoResumeReportItem[]
}

export interface SessionAutoResumeView {
  readonly previousRun: SessionAutoResumePreviousRun
  readonly selectionLimit: number
  readonly items: readonly SessionAutoResumeItem[]
  readonly earlierRuns: readonly SessionAutoResumeEarlierRun[]
}

export interface SessionAutoResumeDecision {
  readonly resume: readonly string[]
  readonly dismiss: readonly string[]
  readonly acknowledge?: readonly string[]
}

export type SessionAutoResumeSnapshot =
  | { readonly availability: 'unavailable' }
  | { readonly availability: 'available'; readonly view: SessionAutoResumeView | null }

export interface SessionAutoResumePort {
  getSnapshot(): SessionAutoResumeSnapshot
  subscribe(listener: () => void): () => void
  /**
   * Re-probe once when no active watch stream is attached (e.g. bundle
   * hot-enabled via /plugins or reloaded on Host). Resolves on the first
   * watch frame (Host yields immediately even when empty), terminal
   * unavailability, or caller abort.
   */
  refresh(signal?: AbortSignal): Promise<SessionAutoResumeSnapshot>
  /** Submit one decision fenced to the current generation; returns true when Host accepted it. */
  decide(decision: SessionAutoResumeDecision): Promise<boolean>
  dispose(): void
}
