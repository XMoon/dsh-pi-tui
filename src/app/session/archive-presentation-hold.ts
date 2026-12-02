/**
 * SB-3: the ONE presentation-only hold ordering for an archived current owner.
 *
 * The Split Client must commit its root navigation hold BEFORE withdrawing the
 * local modal seat: only then is the local cancellation stale to the root
 * delivery and the official Question/Approval keeps its lifetime. Direct has
 * no root delivery hold; withdrawing there would settle the in-process Host
 * request as cancelled, so this helper never withdraws without a delivery.
 *
 * @module @xmoon76/dsh-pi-tui/app/session/archive-presentation-hold
 */

export interface ArchivePresentationHoldOptions {
  /** The Split-Client root delivery; absent on Direct/TSP-less compositions. */
  readonly delivery: { beginNavigationHold(): { release(): void } } | undefined
  /** Whether a LIVE forwarded presentation exists that the withdrawal removes. */
  readonly hasWithdrawablePresentation: boolean
  /** Withdraw the local seats only; the caller has no other settlement work. */
  readonly withdraw: () => void
}

/**
 * Commit the hold, then withdraw. Returns the one-shot hold (or `undefined`
 * when there is nothing the withdrawal can remove, or no Split delivery).
 * A failed withdrawal releases the hold before rethrowing.
 */
export function beginArchivePresentationHold(
  options: ArchivePresentationHoldOptions,
): { release(): void } | undefined {
  if (options.delivery === undefined || !options.hasWithdrawablePresentation) return undefined
  const hold = options.delivery.beginNavigationHold()
  try {
    options.withdraw()
  } catch (error) {
    hold.release()
    throw error
  }
  return hold
}
