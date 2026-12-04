/**
 * The selected-Session title WRITE capability (SB-4B).
 *
 * This is a deliberately NARROW internal port, not a widening of the ordinary
 * `SessionWriter` resolver: the ordinary writer still addresses only the
 * current owner. A selected action first proves its painted target and view
 * revision, then either enters the existing current writer admission or uses
 * the one supported non-current acquisition of its backend (Direct: an exact
 * parked owner borrowed read-only; Remote: one official `tuiOperation`
 * reference).
 *
 * Full contract: docs/architecture/surface-session.md and host-client.md.
 * @module @xmoon76/dsh-pi-tui/runtime/selected-session-title-port
 */

/** The official on-disk format fact a selected target carries at dispatch. */
export type SelectedSessionTitleFormat = 'current' | 'migration-required' | 'unknown'

/** One explicit selected title write. `formatStatus` is the accepted row fact;
 *  the adapter re-reads the real authority before acquiring anything. */
export interface SelectedSessionTitleRequest {
  readonly sessionId: string
  readonly title: string
  readonly formatStatus?: SelectedSessionTitleFormat
  /** Local cancellation of the pre-dispatch admission (never a Host cancel). */
  readonly signal?: AbortSignal
}

/**
 * The operation's business settlement. `open-required` is the Owner-accepted
 * Direct cold support limit; `committed-with-cleanup-issue` keeps a real
 * accepted title while reporting that its reference/cleanup did not settle.
 * `indeterminate` means a title operation may have been dispatched and its
 * result cannot be proven; it is never retried or rolled back.
 */
export type SelectedSessionTitleOutcome = (
  | { readonly kind: 'committed'; readonly title: string; readonly seq?: number }
  | { readonly kind: 'open-required'; readonly message: string }
  | { readonly kind: 'refused'; readonly code: string; readonly message: string }
  | { readonly kind: 'unavailable'; readonly message: string }
  | { readonly kind: 'stale' }
  | { readonly kind: 'busy' }
  | { readonly kind: 'indeterminate'; readonly message: string }
  | {
    readonly kind: 'committed-with-cleanup-issue'
    readonly title: string
    readonly seq?: number
    readonly message: string
  }
) & {
  /** A secondary reference/cleanup failure. It never rewrites a committed or
   *  refused primary result; the action owner diagnoses it once. */
  readonly cleanupIssue?: string
}

/** The pre-editor admission of a non-current target. It performs NO
 *  acquisition and writes nothing; the editor/Save still re-proves everything. */
export type SelectedSessionTitleAdmission =
  | { readonly kind: 'editable' }
  | { readonly kind: 'open-required'; readonly message: string }
  | { readonly kind: 'unavailable'; readonly message: string }

export interface SelectedSessionTitleAdmissionRequest {
  readonly sessionId: string
  readonly formatStatus?: SelectedSessionTitleFormat
}

/** The selected title capability served by a backend. */
export interface SelectedSessionTitlePort {
  /** Read-only pre-editor admission of a non-current target. */
  admitNonCurrent(request: SelectedSessionTitleAdmissionRequest): SelectedSessionTitleAdmission

  /** The exact CURRENT owner's title write. The caller has already entered the
   *  existing `withWriter(scope)` admission; this method re-proves the exact
   *  current owner in the same synchronous stack before dispatch. */
  renameCurrent(sessionId: string, title: string): Promise<SelectedSessionTitleOutcome>

  /** A non-current selected target. The backend either borrows the exact
   *  existing parked owner (Direct) or acquires exactly one official
   *  `tuiOperation` reference (Remote); it never expands the ordinary writer. */
  renameNonCurrent(request: SelectedSessionTitleRequest): Promise<SelectedSessionTitleOutcome>
}
