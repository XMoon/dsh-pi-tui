/**
 * The application submission-presentation contract (D2.2 / TS8-E): one
 * read-only source of optimistic prompt echoes for the TUI presentation layer.
 *
 * The production source is the official Remote `SessionSnapshot.pendingSubmissions`
 * (`app/remote/submission-presentation.ts`). This module owns the shared
 * presentation item shape, placement vocabulary and the identity-only join
 * helper used by `app/surface/pending-presentation.ts`.
 *
 * This is presentation state, never Host queue state. The renderer joins these
 * items with the authoritative pending-input rows by request/rpc identity only;
 * it must never dedupe by text. The source applies no suppression itself — the
 * caller keeps the existing "visible authoritative counterpart" rule.
 * @module @xmoon76/dsh-pi-tui/app/submission/presentation
 */

/** Where a local submission is presented while pending. */
export type PendingSubmissionPlacement =
  /** Idle prompt: the conversation tail until the durable user message lands. */
  | 'transcript'
  /** Running + queue delivery: the queue pane. */
  | 'queued'
  /** Running + steer delivery: the ephemeral conversation-tail steering lane. */
  | 'steering'

/** One display attachment retained by a client-local echo. */
export interface PresentationAttachment {
  readonly kind: 'image' | 'file'
  readonly label: string
}

/** One transport-neutral optimistic submission echo. */
export interface SubmissionPresentationItem {
  readonly requestId: string
  readonly placement: PendingSubmissionPlacement
  readonly text: string
  readonly createdAt: number
  readonly attachments: readonly PresentationAttachment[]
  /** Whether `text` is the submission's complete content (text-only input),
   * so the pending row may join the long-user visual-row fold. ABSENT means
   * unknown and fails open to the full presentation. */
  readonly foldableText?: boolean
}

/**
 * The read-only submission-presentation source. `undefined` means the session is
 * not available to the current backend (never an authoritative empty list).
 */
export interface SubmissionPresentationSource {
  snapshot(sessionId: string | undefined): readonly SubmissionPresentationItem[] | undefined
}

/**
 * The echoes whose authoritative replacement is NOT visible in the current
 * projection. Identity only — an echo is never suppressed by another echo's
 * text, and it re-appears the moment its counterpart leaves the inbox before
 * the durable message lands.
 */
export function pendingSubmissionsNotReplaced<T extends { readonly requestId: string }>(
  echoes: readonly T[],
  authoritativeRpcIds: ReadonlySet<string>,
): readonly T[] {
  return echoes.filter(echo => !authoritativeRpcIds.has(echo.requestId))
}
