/**
 * The semantic Workspace archive mutation port (SB-3).
 *
 * Archive and unarchive are official Host Workspace-registry metadata writes.
 * This port is the ONE transport-neutral seam for them: the Direct adapter
 * calls `ctx.workspaceRegistry`, the Remote adapter calls the generated
 * `remote.workspace` namespace, and both report the SAME detached outcome
 * taxonomy. It is NOT the session-tree export (`SessionArchivePort`).
 *
 * The outcome taxonomy is deliberately narrow:
 *
 * - `archived` / `unarchived` — the durable write acknowledged. `stopRequested`
 *   is true only when `archive(..., {stopActivity: true})` resolved; an archive
 *   ACK is never a stop receipt.
 * - `active-refusal` — the Host proved running work and wrote nothing. The
 *   reported `activity` names the families, unchanged.
 * - `refused` — a known typed refusal that provably did not write.
 * - `indeterminate` — the call was dispatched but its durable result cannot be
 *   proved (transport/generation/unknown fault). Never retried.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/session-archive-mutation-port
 */

/** One detached activity family that blocks an ordinary archive. */
export interface SessionArchiveActivity {
  /** The official family key (`turn`, `subagent`, `job`, `schedule`, ...). */
  readonly kind: string
  /** Per-item identity for families that carry one. */
  readonly items?: readonly SessionArchiveActivityItem[]
}

/** One active item of an activity family. */
export interface SessionArchiveActivityItem {
  readonly id: string
  /** Display label when the family carries one. */
  readonly label?: string
}

/** The terminal answer of one archive/unarchive mutation. */
export type SessionArchiveMutationResult =
  | { readonly kind: 'archived'; readonly stopRequested: boolean }
  | { readonly kind: 'unarchived' }
  | { readonly kind: 'active-refusal'; readonly activity: readonly SessionArchiveActivity[] }
  | { readonly kind: 'refused'; readonly code: string; readonly message: string }
  | { readonly kind: 'indeterminate'; readonly message: string }

/** Caller choices for one archive write. */
export interface SessionArchiveOptions {
  /**
   * Ask the Host to stop the Session's running work instead of refusing. The
   * archive is written first and the stops are requested, never awaited; the
   * acknowledged archive is not a stop receipt.
   */
  readonly stopActivity?: boolean
}

/** The ONE archive mutation seam both backends serve. */
export interface SessionArchiveMutationPort {
  /** Archive one Session. Callers dispatch this ONCE per gesture; a typed
   *  `active-refusal` is the only path that may lead to a deliberate second
   *  call with `stopActivity: true`. */
  archive(sessionId: string, options?: SessionArchiveOptions): Promise<SessionArchiveMutationResult>
  /** Restore one archived Session to the grouping surfaces. */
  unarchive(sessionId: string): Promise<SessionArchiveMutationResult>
}
