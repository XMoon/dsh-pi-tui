/**
 * The narrow Client-root Remote lease source consumed by the lease-aware
 * Allocation, Presence and Draft owners.
 *
 * It is NOT an authentication credential and NOT a second Connection
 * generation authority: a snapshot binds the exact already-published
 * generation object and the Host-generated lease id that generation admitted.
 *
 * The source publishes immutable snapshots (replace on change, never mutate in
 * place): a null snapshot means no lease is currently admitted (generation
 * lost, stream cancelled, lease invalidated). Callers that need a lease call
 * `ensureLease`; the source never opens a new lease on a subscription event,
 * so an invalidation can never trigger an automatic re-open loop.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/remote-lease-source
 */

import type { RemoteConnectionGeneration } from './session-reader-remote.ts'

/** One currently active lease: the exact generation object + the lease id. */
export interface ActiveRemoteLease {
  readonly generation: RemoteConnectionGeneration
  /** Host-generated random lease id (never a Client-chosen value). */
  readonly leaseId: string
}

/** The narrow Client-root lease source seam. */
export interface RemoteLeaseSource {
  /** The immutable current lease snapshot, or undefined when none is live. */
  getSnapshot(): ActiveRemoteLease | undefined
  /** Subscribe to snapshot changes. Called AFTER the snapshot is published. */
  subscribe(listener: () => void): () => void
  /**
   * Ensure a lease for the CURRENT authenticated generation. Single-flight per
   * generation; a caller `signal` aborts only THAT caller's wait, never the
   * shared open or sibling callers.
   */
  ensureLease(signal?: AbortSignal): Promise<ActiveRemoteLease>
}
