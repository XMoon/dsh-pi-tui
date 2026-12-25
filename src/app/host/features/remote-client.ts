/**
 * The private `piTuiRemoteClient` Host service: the ONE authenticated remote
 * Client lease admission authority.
 *
 * A lease is identified by a Host-generated random `leaseId` and is valid ONLY
 * for the exact `PeerScope` object that opened its stream plus the process-
 * stable `clientId` that scope supplied. Records are keyed by the exact Peer
 * object (never by a bare wire `clientId`, a Peer id or a Session id): the
 * same cookie-backed Peer can host two independent TUI windows, and a
 * different Peer must never replace another Peer's lease merely by naming its
 * `clientId`.
 *
 * The stream yields the lease id as its first and only item and then waits on
 * an abortable promise bound to the EXACT `invocation.signal`. The Gateway's
 * `cancellableStream` waits for the iterator to settle, so the wait must wake
 * on the signal (not on `peer.signal` alone) and run its cleanup `finally`
 * exactly once. Replacing a lease on the same (Peer, clientId), stream
 * cancellation, socket loss, Peer disposal and Host scope shutdown all
 * invalidate the exact lease synchronously; the cleanup compare-and-deletes so
 * a stale cleanup can never clear a newer lease.
 *
 * @module @xmoon76/dsh-pi-tui/app/host/features/remote-client
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
  TypertRemoteService,
  type PeerScope,
  type RemoteInvocation,
} from '@deepseek-ai/dsh-typert-protocol'
import {
  PI_TUI_REMOTE_CLIENT_NAMESPACE,
  parsePiTuiRemoteClientId,
} from '../../../runtime/remote/pi-tui-remote-client-contract.ts'

/**
 * The narrow Host-internal lease currentness capability consumed by the
 * Allocation, Presence and Draft services. It carries no Session/Agent
 * authority and is never a wire credential.
 */
export interface PiTuiRemoteLeaseAuthority {
  /** Whether `peer` is the EXACT PeerScope object that owns this currently
   *  active lease. A different Peer object never matches, even with the same
   *  Peer id. */
  isCurrent(peer: PeerScope, leaseId: string): boolean
  /** Subscribe to invalidation of this exact lease. The listener runs at most
   *  once, synchronously with the invalidation, and is then dropped. */
  onInvalidated(leaseId: string, listener: () => void): () => void
}

interface LeaseState {
  readonly leaseId: string
  readonly clientId: string
  readonly peer: PeerScope
  readonly listeners: Set<() => void>
  wake: (() => void) | undefined
  invalidated: boolean
}

/**
 * The Host endpoint. One instance per built-in Host Runtime; its records,
 * waits and listeners leave with the owning fiber.
 */
export class PiTuiRemoteClientHostService
  extends TypertRemoteService
  implements PiTuiRemoteLeaseAuthority {
  static readonly inject = ['typert']

  /** Exact Peer object -> clientId -> its current lease. */
  private readonly byPeer = new WeakMap<PeerScope, Map<string, LeaseState>>()
  /** Lease id -> the active lease state. */
  private readonly byLease = new Map<string, LeaseState>()
  private stopped = false

  constructor(ctx: Context) {
    super(ctx, PI_TUI_REMOTE_CLIENT_NAMESPACE)
    ctx.effect(() => () => this.shutdown(), 'pi-tui-remote-client')
  }

  /** Number of currently active leases (qualification/tests only). */
  activeLeaseCount(): number {
    return this.byLease.size
  }

  isCurrent(peer: PeerScope, leaseId: string): boolean {
    const state = this.byLease.get(leaseId)
    if (state === undefined || state.invalidated) return false
    if (state.peer !== peer) return false
    const byClient = this.byPeer.get(peer)
    return byClient !== undefined && byClient.get(state.clientId) === state
  }

  onInvalidated(leaseId: string, listener: () => void): () => void {
    const state = this.byLease.get(leaseId)
    if (state === undefined || state.invalidated) return () => {}
    state.listeners.add(listener)
    return () => { state.listeners.delete(listener) }
  }

  /**
   * The ONE private lifecycle stream. Yields exactly one Host-generated random
   * lease id and then waits until the exact invocation signal aborts or the
   * Host invalidates/replaces this lease.
   */
  async *open(clientId: string, signal: AbortSignal): AsyncGenerator<string> {
    parsePiTuiRemoteClientId(clientId)
    const invocation = this.requireOwner(signal)
    const peer = invocation.peer
    const leaseId = randomUUID()
    const state: LeaseState = {
      leaseId,
      clientId,
      peer,
      listeners: new Set(),
      wake: undefined,
      invalidated: false,
    }
    const previous = this.byPeer.get(peer)?.get(clientId)
    if (previous !== undefined) this.invalidate(previous)
    let byClient = this.byPeer.get(peer)
    if (byClient === undefined) {
      byClient = new Map()
      this.byPeer.set(peer, byClient)
    }
    byClient.set(clientId, state)
    this.byLease.set(leaseId, state)

    const onAbort = (): void => { state.wake?.() }
    try {
      yield leaseId
      await new Promise<void>(resolve => {
        if (state.invalidated || invocation.signal.aborted) {
          resolve()
          return
        }
        state.wake = resolve
        invocation.signal.addEventListener('abort', onAbort, { once: true })
      })
    } finally {
      invocation.signal.removeEventListener('abort', onAbort)
      // Compare-and-delete: a stale cleanup never clears a newer lease.
      this.invalidate(state)
    }
  }

  /** The authenticated Owner gate captured before any record mutation. */
  private requireOwner(signal: AbortSignal): RemoteInvocation {
    if (this.stopped) throw new Error('piTuiRemoteClient: the Host lease scope is stopping')
    const invocation = this.ctx.invocation
    if (invocation === undefined) throw new Error('piTuiRemoteClient: the call has no authenticated invocation')
    if (invocation.peer.principal.kind !== 'owner') {
      throw new Error('piTuiRemoteClient: the caller is not the authenticated Owner peer')
    }
    if (signal.aborted || invocation.signal.aborted || invocation.peer.signal.aborted) {
      throw new Error('piTuiRemoteClient: the caller lifetime ended')
    }
    return invocation
  }

  /** Invalidate exactly this lease once: remove its record, wake its wait and
   *  synchronously notify every subscriber. */
  private invalidate(state: LeaseState): void {
    if (state.invalidated) return
    state.invalidated = true
    const byClient = this.byPeer.get(state.peer)
    if (byClient !== undefined && byClient.get(state.clientId) === state) {
      byClient.delete(state.clientId)
      if (byClient.size === 0) this.byPeer.delete(state.peer)
    }
    if (this.byLease.get(state.leaseId) === state) this.byLease.delete(state.leaseId)
    state.wake?.()
    state.wake = undefined
    for (const listener of [...state.listeners]) {
      try {
        listener()
      } catch (error) {
        this.ctx.logger('pi-tui-remote-client').warn('lease invalidation listener failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    state.listeners.clear()
  }

  private shutdown(): void {
    if (this.stopped) return
    this.stopped = true
    for (const state of [...this.byLease.values()]) this.invalidate(state)
  }
}
