/**
 * The private `piTuiCompanionDraft` Host service: an Owner-only, bounded,
 * non-persistent relay from a companion Side Client to one live main Client,
 * which remains the sole Composer draft authority.
 *
 * The Host keeps only in-memory watcher queues and in-flight request state;
 * it never stores or replays a draft. A relay succeeds only after the main
 * Client explicitly acknowledges `'inserted'`.
 *
 * @module @xmoon76/dsh-pi-tui/app/host/features/companion-draft
 */

import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService, type RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import {
  PI_TUI_COMPANION_DRAFT_ACK_TIMEOUT_MS,
  PI_TUI_COMPANION_DRAFT_NAMESPACE,
  parsePiTuiCompanionDraftAckOutcome,
  parsePiTuiCompanionDraftInsert,
  type CompanionDraftInsertAckOutcome,
  type CompanionDraftInsertDelivery,
  type CompanionDraftInsertRequest,
  type CompanionDraftInsertOutcome,
  type CompanionDraftInsertResult,
} from '../../../runtime/remote/pi-tui-companion-draft-contract.ts'
import type { WatcherTargetKey } from './prompt-presence.ts'
import type { PiTuiRemoteLeaseAuthority } from './remote-client.ts'

/** The narrow presence-routing face resolved live from the Host Context. */
export interface CompanionDraftPresenceRouting {
  watcherTargetsViewingSession(sessionId: string): readonly WatcherTargetKey[]
}

/** The Host facts the relay resolves per call (never captured). */
export interface PiTuiCompanionDraftHostDeps {
  readonly promptPresence: () => CompanionDraftPresenceRouting | undefined
  /** The Host-internal remote lease currentness authority. */
  readonly leases: PiTuiRemoteLeaseAuthority
}

interface QueuedDelivery {
  readonly delivery: CompanionDraftInsertDelivery
  readonly isLive: () => boolean
}

/** One watcher's ordered queue; closing is idempotent and drops unread items. */
class DraftWatcherQueue {
  private readonly items: QueuedDelivery[] = []
  private closed = false
  private wake: (() => void) | undefined

  push(item: QueuedDelivery): boolean {
    if (this.closed) return false
    this.items.push(item)
    const wake = this.wake
    this.wake = undefined
    wake?.()
    return true
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.items.length = 0
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }

  isClosed(): boolean {
    return this.closed
  }

  async next(): Promise<IteratorResult<CompanionDraftInsertDelivery>> {
    for (;;) {
      while (this.items.length > 0) {
        const item = this.items.shift()!
        if (item.isLive()) return { value: item.delivery, done: false }
      }
      if (this.closed) return { value: undefined, done: true }
      await new Promise<void>(resolve => { this.wake = resolve })
    }
  }
}

interface WatcherEntry {
  /** The exact routing key: `peer:<peerId>` (local) or `lease:<leaseId>`. */
  readonly targetKey: WatcherTargetKey
  readonly peerId: string
  readonly peerSignal: AbortSignal
  readonly queue: DraftWatcherQueue
  readonly leaseId?: string
}

interface PendingAck {
  readonly requestId: string
  readonly callerPeerId: string
  readonly delivery: CompanionDraftInsertDelivery
  readonly outcomes: Set<CompanionDraftInsertOutcome>
  target: WatcherEntry | undefined
  abortInvalid: () => void
  acknowledge: (outcome: CompanionDraftInsertAckOutcome) => void
  watcherGone: (entry: WatcherEntry) => void
}

function aggregateOutcome(outcomes: ReadonlySet<CompanionDraftInsertOutcome>): CompanionDraftInsertOutcome {
  if (outcomes.has('refused-busy')) return 'refused-busy'
  if (outcomes.has('timeout')) return 'timeout'
  if (outcomes.has('refused-not-viewing')) return 'refused-not-viewing'
  return 'no-watcher'
}

/**
 * The Host endpoint. One instance per built-in Host Runtime; all watcher and
 * pending-request state leaves with the owning fiber.
 */
export class PiTuiCompanionDraftHostService extends TypertRemoteService {
  static readonly inject = ['typert']

  private readonly deps: PiTuiCompanionDraftHostDeps
  private readonly lifecycle = new AbortController()
  private readonly watchers = new Map<string, WatcherEntry>()
  private readonly pendingAcks = new Map<string, PendingAck>()
  private readonly observedPeers = new Set<string>()
  private disposed = false

  constructor(ctx: Context, deps: PiTuiCompanionDraftHostDeps) {
    super(ctx, PI_TUI_COMPANION_DRAFT_NAMESPACE)
    this.deps = deps
    ctx.effect(() => () => { this.shutdown() }, 'pi-tui-companion-draft')
  }

  /** The live watcher count (qualification/tests; never a policy input). */
  watcherCount(): number {
    return this.watchers.size
  }

  /**
   * Main-Client watcher stream. Only Owner peers may subscribe; replacing a
   * same-Peer watch closes the previous queue without touching the new map
   * entry, and abort/disconnect removes state only by exact entry identity.
   */
  async *watch(signal: AbortSignal): AsyncGenerator<CompanionDraftInsertDelivery> {
    const invocation = this.ctx.invocation
    if (!this.isOwnerCurrent(invocation, signal) || invocation === undefined) return
    const peerId = invocation.peer.id
    const targetKey = `peer:${peerId}` as WatcherTargetKey
    yield* this.watchTarget(targetKey, invocation, signal)
  }

  /**
   * Lease-aware main-Client watcher stream. The exact Lease (and the exact
   * invocation Peer object) is verified; the watcher target key is the
   * lease's own `lease:<leaseId>`, never the shared Peer id.
   */
  async *watchRemote(leaseId: string, signal: AbortSignal): AsyncGenerator<CompanionDraftInsertDelivery> {
    const invocation = this.ctx.invocation
    if (!this.isOwnerCurrent(invocation, signal) || invocation === undefined) return
    if (!this.deps.leases.isCurrent(invocation.peer, leaseId)) return
    yield* this.watchTarget(`lease:${leaseId}` as WatcherTargetKey, invocation, signal, leaseId)
  }

  /** The ONE shared watcher target registration and queue pump. */
  private async *watchTarget(
    targetKey: WatcherTargetKey,
    invocation: RemoteInvocation,
    signal: AbortSignal,
    leaseId?: string,
  ): AsyncGenerator<CompanionDraftInsertDelivery> {
    const peerId = invocation.peer.id
    const entry: WatcherEntry = {
      targetKey,
      peerId,
      peerSignal: invocation.peer.signal,
      queue: new DraftWatcherQueue(),
      ...(leaseId === undefined ? {} : { leaseId }),
    }
    const previous = this.watchers.get(targetKey)
    if (previous !== undefined) this.closeWatcher(previous)
    if (this.disposed || invocation.peer.signal.aborted || signal.aborted) return
    this.watchers.set(targetKey, entry)
    this.observePeer(invocation)
    const onAbort = (): void => { entry.queue.close() }
    signal.addEventListener('abort', onAbort, { once: true })
    invocation.peer.signal.addEventListener('abort', onAbort, { once: true })
    const leaseUnsubscribe = leaseId === undefined
      ? undefined
      : this.deps.leases.onInvalidated(leaseId, () => { this.closeWatcher(entry) })
    if (signal.aborted || invocation.peer.signal.aborted) onAbort()
    try {
      for (;;) {
        const next = await entry.queue.next()
        if (next.done === true) return
        if (leaseId !== undefined && !this.deps.leases.isCurrent(invocation.peer, leaseId)) return
        yield next.value
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      invocation.peer.signal.removeEventListener('abort', onAbort)
      leaseUnsubscribe?.()
      this.closeWatcher(entry)
    }
  }

  /** A main Client's explicit outcome for the exact delivery it received. */
  async ack(
    requestId: string,
    outcome: CompanionDraftInsertAckOutcome,
    signal: AbortSignal,
  ): Promise<void> {
    const invocation = this.ctx.invocation
    if (!this.isOwnerCurrent(invocation, signal) || invocation === undefined) return
    let parsed: CompanionDraftInsertAckOutcome
    try {
      parsed = parsePiTuiCompanionDraftAckOutcome(outcome)
    } catch {
      return
    }
    const pending = this.pendingAcks.get(requestId)
    const target = pending?.target
    if (pending === undefined || target === undefined) return
    // Local ack may only claim the local peer-key target, never a lease target.
    if (target.targetKey !== `peer:${invocation.peer.id}`) return
    if (this.watchers.get(target.targetKey) !== target) return
    pending.acknowledge(parsed)
  }

  /**
   * A lease-aware main Client's explicit outcome for the exact delivery it
   * received. The exact lease, the exact invocation Peer object and the exact
   * live watcher entry must all still agree: a same-Peer second window can
   * never claim another window's acknowledgement.
   */
  async ackRemote(
    leaseId: string,
    requestId: string,
    outcome: CompanionDraftInsertAckOutcome,
    signal: AbortSignal,
  ): Promise<void> {
    const invocation = this.ctx.invocation
    if (!this.isOwnerCurrent(invocation, signal) || invocation === undefined) return
    if (!this.deps.leases.isCurrent(invocation.peer, leaseId)) return
    let parsed: CompanionDraftInsertAckOutcome
    try {
      parsed = parsePiTuiCompanionDraftAckOutcome(outcome)
    } catch {
      return
    }
    const pending = this.pendingAcks.get(requestId)
    const target = pending?.target
    if (pending === undefined || target === undefined) return
    if (target.targetKey !== `lease:${leaseId}` || target.peerId !== invocation.peer.id) return
    if (this.watchers.get(target.targetKey) !== target) return
    pending.acknowledge(parsed)
  }

  /**
   * Relay one quote to a live main Client watcher and await its explicit
   * outcome inside the shared total deadline. Refusals move to the next
   * watcher; `'inserted'` short-circuits immediately.
   */
  async insertQuote(
    request: CompanionDraftInsertRequest,
    signal: AbortSignal,
  ): Promise<CompanionDraftInsertResult> {
    const invocation = this.ctx.invocation
    if (!this.isOwnerCurrent(invocation, signal) || invocation === undefined) {
      return { outcome: 'invalid' }
    }
    let parsed: CompanionDraftInsertRequest
    try {
      parsed = parsePiTuiCompanionDraftInsert(request)
    } catch {
      return { outcome: 'invalid' }
    }
    const expiresAt = Date.now() + PI_TUI_COMPANION_DRAFT_ACK_TIMEOUT_MS
    const delivery: CompanionDraftInsertDelivery = { ...parsed, expiresAt }
    if (this.pendingAcks.has(delivery.requestId)) return { outcome: 'invalid' }
    const candidates = this.candidateWatchers(delivery.targetSessionId, invocation.peer.id)
    if (candidates.length === 0) return { outcome: 'no-watcher' }

    const combined = AbortSignal.any([
      signal,
      invocation.signal,
      invocation.peer.signal,
      this.lifecycle.signal,
    ])
    return await new Promise<CompanionDraftInsertResult>(resolve => {
      const outcomes = new Set<CompanionDraftInsertOutcome>()
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let onAbort: (() => void) | undefined

      const finish = (outcome: CompanionDraftInsertOutcome): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        if (onAbort !== undefined) combined.removeEventListener('abort', onAbort)
        pending.target = undefined
        if (this.pendingAcks.get(delivery.requestId) === pending) {
          this.pendingAcks.delete(delivery.requestId)
        }
        resolve({ outcome })
      }

      const tryNext = (): void => {
        if (settled) return
        while (candidates.length > 0) {
          const next = candidates.shift()!
          if (next.peerSignal.aborted || next.queue.isClosed() || this.watchers.get(next.targetKey) !== next) continue
          pending.target = next
          const accepted = next.queue.push({
            delivery,
            isLive: () => !settled
              && pending.target === next
              && this.pendingAcks.get(delivery.requestId) === pending,
          })
          if (accepted) return
          outcomes.add('refused-not-viewing')
          pending.target = undefined
        }
        finish(aggregateOutcome(outcomes))
      }

      const pending: PendingAck = {
        requestId: delivery.requestId,
        callerPeerId: invocation.peer.id,
        delivery,
        outcomes,
        target: undefined,
        abortInvalid: () => { finish('invalid') },
        acknowledge: outcome => {
          if (settled) return
          if (outcome === 'inserted') {
            finish('inserted')
            return
          }
          outcomes.add(outcome)
          pending.target = undefined
          tryNext()
        },
        watcherGone: entry => {
          if (settled || pending.target !== entry) return
          outcomes.add('refused-not-viewing')
          pending.target = undefined
          tryNext()
        },
      }
      this.pendingAcks.set(delivery.requestId, pending)
      if (combined.aborted) {
        finish('invalid')
        return
      }
      onAbort = () => { finish('invalid') }
      combined.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        outcomes.add('timeout')
        finish(aggregateOutcome(outcomes))
      }, Math.max(0, expiresAt - Date.now()))
      tryNext()
    })
  }

  /**
   * Candidate ordering: live main-Client watchers currently showing the
   * target Session (most recently active first), then all remaining watchers.
   * The calling Side Peer is always excluded.
   */
  private candidateWatchers(targetSessionId: string, callerPeerId: string): WatcherEntry[] {
    const ordered: WatcherEntry[] = []
    const seen = new Set<string>()
    const viewing = this.deps.promptPresence()?.watcherTargetsViewingSession(targetSessionId) ?? []
    for (const targetKey of viewing) {
      if (seen.has(targetKey)) continue
      const entry = this.watchers.get(targetKey)
      if (entry === undefined || entry.peerSignal.aborted || entry.queue.isClosed()) continue
      if (entry.peerId === callerPeerId) continue
      ordered.push(entry)
      seen.add(targetKey)
    }
    for (const [targetKey, entry] of this.watchers) {
      if (seen.has(targetKey) || entry.peerSignal.aborted || entry.queue.isClosed()) continue
      if (entry.peerId === callerPeerId) continue
      ordered.push(entry)
      seen.add(targetKey)
    }
    return ordered
  }

  private isOwnerCurrent(
    invocation: RemoteInvocation | undefined,
    signal: AbortSignal,
  ): boolean {
    if (this.disposed || this.lifecycle.signal.aborted) return false
    if (invocation === undefined) return false
    if (invocation.peer.principal.kind !== 'owner') return false
    return !signal.aborted && !invocation.signal.aborted && !invocation.peer.signal.aborted
  }

  /** Register one disconnect cleanup per connected Owner Peer. */
  private observePeer(invocation: RemoteInvocation): void {
    const peerId = invocation.peer.id
    if (this.observedPeers.has(peerId)) return
    this.observedPeers.add(peerId)
    invocation.peer.ctx.effect(() => () => {
      this.observedPeers.delete(peerId)
      this.disconnectPeer(peerId)
    }, 'pi-tui-companion-draft-peer')
  }

  private disconnectPeer(peerId: string): void {
    for (const entry of [...this.watchers.values()]) {
      if (entry.peerId === peerId) this.closeWatcher(entry)
    }
    for (const pending of [...this.pendingAcks.values()]) {
      if (pending.callerPeerId === peerId) pending.abortInvalid()
    }
  }

  /** Close one watcher by exact identity and wake its waiting callers. */
  private closeWatcher(entry: WatcherEntry): void {
    entry.queue.close()
    if (this.watchers.get(entry.targetKey) !== entry) return
    this.watchers.delete(entry.targetKey)
    for (const pending of [...this.pendingAcks.values()]) pending.watcherGone(entry)
  }

  private shutdown(): void {
    if (this.disposed) return
    this.disposed = true
    this.lifecycle.abort()
    for (const entry of [...this.watchers.values()]) this.closeWatcher(entry)
    this.watchers.clear()
    for (const pending of [...this.pendingAcks.values()]) pending.abortInvalid()
    this.pendingAcks.clear()
    this.observedPeers.clear()
  }
}
