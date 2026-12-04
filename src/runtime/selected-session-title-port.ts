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
  /** The presenter/read-owner's live proof of the ORIGINAL edit intent. The
   *  backend calls it synchronously at the final pre-dispatch cut, after any
   *  asynchronous binding/ready work. False means zero write. */
  readonly canDispatch?: () => boolean
  /** The exact raw title proved at the original selected cut. The backend
   *  compares it with the exact authority at its final sink cut; a changed or
   *  unknown title means stale, not a write. `null` is a proved empty title. */
  readonly expectedTitle?: string | null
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

/** One immutable backend admission witness. Only the adapter that minted it
 *  may inspect its payload; the app/renderers carry it as an opaque token. It
 *  is NOT a Host surface: no Agent/binding/session field is exposed here. */
export interface SelectedSessionTitleAuthority {
  readonly sessionId: string
  readonly kind: 'current' | 'non-current'
}

/** The pre-editor admission of one exact target. It performs no acquisition
 *  and writes nothing; the editable outcome carries the original authority the
 *  Save must re-prove. */
export type SelectedSessionTitleAdmission =
  | { readonly kind: 'editable'; readonly authority: SelectedSessionTitleAuthority }
  | { readonly kind: 'open-required'; readonly message: string }
  | { readonly kind: 'unavailable'; readonly message: string }

export interface SelectedSessionTitleAdmissionRequest {
  readonly sessionId: string
  readonly formatStatus?: SelectedSessionTitleFormat
}

/** The selected title capability served by a backend. */
export interface SelectedSessionTitlePort {
  /** Read-only pre-editor admission of the exact CURRENT owner. The
   *  composition combines this witness with its live Session scope. */
  admitCurrent(sessionId: string): SelectedSessionTitleAdmission

  /** Read-only pre-editor admission of a non-current target. */
  admitNonCurrent(request: SelectedSessionTitleAdmissionRequest): SelectedSessionTitleAdmission

  /** The exact CURRENT owner's title write. The caller has already entered the
   *  existing `withWriter(scope)` admission; this method re-proves the ORIGINAL
   *  authority, not a freshly resolved Agent. */
  renameCurrent(
    sessionId: string,
    title: string,
    authority: SelectedSessionTitleAuthority,
    canDispatch?: () => boolean,
    expectedTitle?: string | null,
  ): Promise<SelectedSessionTitleOutcome>

  /** A non-current selected target. The backend re-proves the ORIGINAL
   *  admission witness (exact parked Agent or exact bound Remote identity) and
   *  never substitutes a same-id replacement. */
  renameNonCurrent(
    request: SelectedSessionTitleRequest,
    authority: SelectedSessionTitleAuthority,
  ): Promise<SelectedSessionTitleOutcome>
}
