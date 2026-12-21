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

/** The narrow presence-routing face resolved live from the Host Context. */
export interface CompanionDraftPresenceRouting {
  peersViewingSession(sessionId: string): readonly string[]
}

/** The Host facts the relay resolves per call (never captured). */
export interface PiTuiCompanionDraftHostDeps {
  readonly promptPresence: () => CompanionDraftPresenceRouting | undefined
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
  readonly peerId: string
  readonly peerSignal: AbortSignal
  readonly queue: DraftWatcherQueue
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

  /**
   * Main-Client watcher stream. Only Owner peers may subscribe; replacing a
   * same-Peer watch closes the previous queue without touching the new map
   * entry, and abort/disconnect removes state only by exact entry identity.
   */
  async *watch(signal: AbortSignal): AsyncGenerator<CompanionDraftInsertDelivery> {
    const invocation = this.ctx.invocation
    if (!this.isOwnerCurrent(invocation, signal) || invocation === undefined) return
    const peerId = invocation.peer.id
    const entry: WatcherEntry = {
      peerId,
      peerSignal: invocation.peer.signal,
      queue: new DraftWatcherQueue(),
    }
    const previous = this.watchers.get(peerId)
    if (previous !== undefined) this.closeWatcher(previous)
    if (this.disposed || invocation.peer.signal.aborted || signal.aborted) return
    this.watchers.set(peerId, entry)
    this.observePeer(invocation)
    const onAbort = (): void => { entry.queue.close() }
    signal.addEventListener('abort', onAbort, { once: true })
    invocation.peer.signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted || invocation.peer.signal.aborted) onAbort()
    try {
      for (;;) {
        const next = await entry.queue.next()
        if (next.done === true) return
        yield next.value
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      invocation.peer.signal.removeEventListener('abort', onAbort)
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
    if (pending === undefined || pending.target?.peerId !== invocation.peer.id) return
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
          if (next.peerSignal.aborted || next.queue.isClosed() || this.watchers.get(next.peerId) !== next) continue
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
    const viewing = this.deps.promptPresence()?.peersViewingSession(targetSessionId) ?? []
    for (const peerId of viewing) {
      if (peerId === callerPeerId || seen.has(peerId)) continue
      const entry = this.watchers.get(peerId)
      if (entry === undefined || entry.peerSignal.aborted || entry.queue.isClosed()) continue
      ordered.push(entry)
      seen.add(peerId)
    }
    for (const [peerId, entry] of this.watchers) {
      if (peerId === callerPeerId || seen.has(peerId) || entry.peerSignal.aborted || entry.queue.isClosed()) continue
      ordered.push(entry)
      seen.add(peerId)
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
    const current = this.watchers.get(peerId)
    if (current !== undefined) this.closeWatcher(current)
    for (const pending of [...this.pendingAcks.values()]) {
      if (pending.callerPeerId === peerId) pending.abortInvalid()
    }
  }

  /** Close one watcher by exact identity and wake its waiting callers. */
  private closeWatcher(entry: WatcherEntry): void {
    entry.queue.close()
    if (this.watchers.get(entry.peerId) !== entry) return
    this.watchers.delete(entry.peerId)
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
