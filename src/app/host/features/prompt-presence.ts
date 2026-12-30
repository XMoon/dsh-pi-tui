/**
 * The private `piTuiPromptPresence` Host service (M6 PR-C C3): the ONE
 * authenticated per-Peer presence projection the Split Host folds into the
 * per-Turn TUI prompt decision.
 *
 * ```text
 * syncView(viewedSessionId|null, displayPreset, revision)
 *   -> the authenticated Owner Peer's CURRENT view is replaced atomically
 *      (one record per exact `RemoteInvocation.peer.id`) and the ACK is
 *      emitted AFTER that commit
 * snapshotVoters(session)
 *   -> { eligible, focus } folded over the records that currently show that
 *      EXACT Session object (any-Focus-wins)
 * ```
 *
 * Authority discipline:
 *
 * - The record key is the EXACT peer identity of the calling Peer. A
 *   Client-supplied id, a socket id or a Session id is never a key, so one
 *   Client can never speak for another.
 * - A viewed Session id must resolve FRESH to the live Host `Session` AND the
 *   live `Agent` of that Session (`agent.session === session`), and the
 *   Session must be ordinary (`header.origin !== 'subagent'` and
 *   `header.origin !== 'side'`). Without a live pair, the service first reads
 *   the official Host Session header without activating an Agent: a
 *   non-ordinary Session is refused BEFORE any cold resume. For an ordinary
 *   Session whose official Client history open has only started the Host's
 *   background Agent activation, the service awaits the official Host resolver
 *   before re-reading the live pair, so a resumed Session does not transiently
 *   reject its own view. An expected resolution refusal (absent, busy, or
 *   writer-held Session), or any non-live/non-ordinary pair, is a definite
 *   `session-not-live` refusal — a Subagent- or Side-origin Session can never
 *   acquire TUI prompt policy through presence; an internal resolution
 *   failure propagates instead of masquerading as that refusal.
 * - The record holds the EXACT Session/Agent objects accepted at commit; the
 *   per-Turn fold compares object identity against the CURRENT registries, so
 *   a same-id replacement invalidates the voter instead of voting.
 * - The display preset stays CLIENT-LOCAL. This service stores the reported
 *   preset as a detached fact and never becomes a second display authority;
 *   the service itself writes no Session event (any Agent activation belongs
 *   exclusively to the official Host Session resolver).
 * - A record is retired when its Peer's `peer.signal` aborts (Client exit,
 *   transport loss, Host teardown), so a dead Client can never keep a
 *   Session nominally Focus.
 * - A stale or duplicated revision is refused WITHOUT touching the committed
 *   record, so an out-of-order delivery cannot resurrect a withdrawn
 *   membership. A malformed/unauthorized call changes nothing.
 *
 * LAYER NOTE: the Host row lives in `app/host/features/**` (the built-in Host
 * Runtime owns it and its lifetime). The per-Turn LATCH stays a separate
 * neutral owner (`app/agent/turn-policy.ts`: sampled ONCE at the official
 * `turn/start`, frozen for the Turn) — this service only answers "who is
 * showing that Session right now".
 *
 * @module @xmoon76/dsh-pi-tui/app/host/features/prompt-presence
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  TypertRemoteService,
  type PeerScope,
  type RemoteInvocation,
} from '@deepseek-ai/dsh-typert-protocol'
import type { DisplayPreset } from '../../../domain/display/preset.ts'
import { isFocusDisplayPreset } from '../../../domain/display/preset.ts'
import {
  PI_TUI_PROMPT_PRESENCE_NAMESPACE,
  type PiTuiPromptPresenceRefusal,
  type PiTuiPromptPresenceRemoteSyncResult,
  type PiTuiPromptPresenceSyncResult,
  type PiTuiPromptVoterSnapshot,
} from '../../../runtime/remote/pi-tui-prompt-presence-contract.ts'
import type { PiTuiRemoteLeaseAuthority } from './remote-client.ts'

/** The official creation header facts that decide ordinary prompt eligibility. */
export interface PromptPresenceSessionHeaderLike {
  readonly origin?: string
}

/** The structural Host Session face this service validates and stores. */
export interface PromptPresenceSessionLike {
  readonly id: string
  /** The official creation header; subagent/Side origins are non-ordinary. */
  readonly header: PromptPresenceSessionHeaderLike
}

/** The structural Host Agent face this service validates and stores. */
export interface PromptPresenceAgentLike {
  /** The exact durable Session this Agent drives (`agent.session`). */
  readonly session: PromptPresenceSessionLike
}

/** The official Host Session resolver result: a live Agent or typed failure. */
export type PromptPresenceAgentResolutionLike =
  | { readonly agent: PromptPresenceAgentLike }
  | { readonly error: Error & { readonly code: string } }

/**
 * The exact routing key a watcher target is known by (Host-internal, never a
 * wire value): a local watcher is `peer:<peerId>`, a remote lease watcher is
 * `lease:<leaseId>`. Presence records and Draft watcher entries use the SAME
 * real key, so two windows of the same Peer can never claim each other.
 */
export type WatcherTargetKey = `peer:${string}` | `lease:${string}`

/** The authoritative Host registries, resolved PER CALL (never captured). */
export interface PiTuiPromptPresenceHostDeps {
  sessions(): { get(sessionId: string): PromptPresenceSessionLike | undefined } | undefined
  agents(): { get(sessionId: string): PromptPresenceAgentLike | undefined } | undefined
  /** Read the authoritative Session header through the official Host query
   *  without activating an Agent, so non-ordinary cold Sessions are refused
   *  before any resume. Required whenever `resolveAgent` is provided. */
  observeSessionHeader?(sessionId: string, signal: AbortSignal): Promise<PromptPresenceSessionHeaderLike>
  /** Resolve the live ordinary Agent through the official Host Session
   *  resolver, joining any Agent activation already in flight. Absent in
   *  reduced fixtures without the official Session controller. */
  resolveAgent?(sessionId: string): Promise<PromptPresenceAgentResolutionLike>
  /** The Host-internal remote lease currentness authority. */
  readonly leases: PiTuiRemoteLeaseAuthority
}

/** One committed presence record: the accepted view and its exact objects. */
export interface PromptPresenceRecord {
  /** The exact routing key: `peer:<peerId>` (local) or `lease:<leaseId>`. */
  readonly targetKey: WatcherTargetKey
  /** The exact Peer identity that owns this record. */
  readonly peerId: string
  /** The EXACT PeerScope object captured at commit (lease currentness uses
   *  object identity, never a wire id). */
  readonly peer: PeerScope
  /** The exact remote lease this record belongs to, when lease-scoped. */
  readonly leaseId?: string
  /** The exact Session object accepted at commit (`null` = no viewed Session). */
  readonly session: PromptPresenceSessionLike | null
  /** The exact Agent object accepted at commit (`null` = no viewed Session). */
  readonly agent: PromptPresenceAgentLike | null
  /** The exact Session this Peer currently shows, or `null` (surface with none). */
  readonly viewedSessionId: string | null
  /** The Client-local display preset this Peer reported. */
  readonly displayPreset: DisplayPreset
  /** The monotonic Client revision of this record. */
  readonly revision: number
  /** Host-monotonic acceptance order (later accepted views rank first). */
  readonly lastActivitySeq: number
  /** The Peer lifetime; an aborted signal removes the record's vote. */
  readonly peerSignal: AbortSignal
}

/**
 * The Host endpoint. One instance per built-in Host Runtime; its records and
 * its subscriptions leave with the owning fiber.
 */
export class PiTuiPromptPresenceHostService extends TypertRemoteService {
  /** The Typert registry owns the explicit invocation definitions. */
  static readonly inject = ['typert']

  /** The committed records, keyed by the EXACT routing target key. */
  private readonly records = new Map<WatcherTargetKey, PromptPresenceRecord>()
  /** Monotonic accepted-update order across all Peers on this Host. */
  private activitySeq = 0
  /** The row lifetime: a disposed scope refuses instead of committing. */
  private readonly lifecycle = new AbortController()
  private readonly deps: PiTuiPromptPresenceHostDeps
  private readonly watchedPeers = new WeakSet<PeerScope>()
  private readonly watchedLeases = new Set<string>()

  /**
   * @param ctx - the Host context this row is mounted in.
   * @param deps - the authoritative Session/Agent registries, per call.
   */
  constructor(ctx: Context, deps: PiTuiPromptPresenceHostDeps) {
    super(ctx, PI_TUI_PROMPT_PRESENCE_NAMESPACE)
    this.deps = deps
    ctx.effect(() => () => {
      this.lifecycle.abort()
      this.records.clear()
      this.watchedLeases.clear()
    }, 'pi-tui-prompt-presence')
  }

  /** The live record count (qualification/tests; never a policy input). */
  recordCount(): number {
    return this.records.size
  }

  /** The local committed record of one exact Peer id, or undefined. */
  recordOf(peerId: string): PromptPresenceRecord | undefined {
    return this.records.get(`peer:${peerId}` as WatcherTargetKey)
  }

  /** The committed record of one exact remote lease, or undefined. */
  leaseRecordOf(leaseId: string): PromptPresenceRecord | undefined {
    return this.records.get(`lease:${leaseId}` as WatcherTargetKey)
  }

  /**
   * Replace the calling Peer's current view. Owner-only and fail-closed BEFORE
   * any state change; the ACK is returned only AFTER the map commit, so a
   * Client that lost the ACK knows its presence is unconfirmed.
   */
  async syncView(
    viewedSessionId: string | null,
    displayPreset: DisplayPreset,
    revision: number,
    signal: AbortSignal,
  ): Promise<PiTuiPromptPresenceSyncResult> {
    signal.throwIfAborted()
    const refusal = this.refusalOf(this.ctx.invocation, signal)
    if (refusal !== undefined) return { kind: 'refused', reason: refusal }
    const invocation = this.ctx.invocation!
    const peerId = invocation.peer.id
    const targetKey = `peer:${peerId}` as WatcherTargetKey
    const current = this.records.get(targetKey)
    if (current !== undefined && revision <= current.revision) {
      return { kind: 'refused', reason: 'stale-revision' }
    }
    // A `null` view is always acceptable (a surface with no Session carries no
    // vote); a Session id must resolve to the LIVE ordinary pair right now.
    let pair = viewedSessionId === null ? undefined : this.livePair(viewedSessionId)
    if (viewedSessionId !== null && pair === undefined) {
      await this.awaitLivePair(viewedSessionId, signal, invocation.peer.signal)
      const lateRefusal = this.refusalOf(invocation, signal)
      if (lateRefusal !== undefined) return { kind: 'refused', reason: lateRefusal }
      const latest = this.records.get(targetKey)
      if (latest !== undefined && revision <= latest.revision) {
        return { kind: 'refused', reason: 'stale-revision' }
      }
      pair = this.livePair(viewedSessionId)
    }
    if (viewedSessionId !== null
      && (pair === undefined || !isOrdinarySessionHeader(pair.session.header))) {
      return { kind: 'refused', reason: 'session-not-live' }
    }
    const record: PromptPresenceRecord = {
      targetKey,
      peerId,
      peer: invocation.peer,
      session: pair?.session ?? null,
      agent: pair?.agent ?? null,
      viewedSessionId,
      displayPreset,
      revision,
      lastActivitySeq: ++this.activitySeq,
      peerSignal: invocation.peer.signal,
    }
    this.records.set(targetKey, record)
    // ONE retirement observer per Peer lifetime (never per sync): the record
    // is replaced on every later revision, but the observer is installed
    // exactly once per Peer.
    this.watchPeerLifetime(invocation)
    return { kind: 'applied', revision }
  }

  /**
   * Replace the calling remote Lease's current view. The exact Lease (and
   * the EXACT invocation Peer object) is re-verified before any state change;
   * a stale or foreign lease is refused without touching the record.
   */
  async syncRemoteView(
    leaseId: string,
    viewedSessionId: string | null,
    displayPreset: DisplayPreset,
    revision: number,
    signal: AbortSignal,
  ): Promise<PiTuiPromptPresenceRemoteSyncResult> {
    signal.throwIfAborted()
    const refusal = this.refusalOf(this.ctx.invocation, signal)
    if (refusal !== undefined) return { kind: 'refused', reason: refusal }
    const invocation = this.ctx.invocation!
    if (!this.deps.leases.isCurrent(invocation.peer, leaseId)) {
      return { kind: 'refused', reason: 'lease-invalid' }
    }
    const peerId = invocation.peer.id
    const targetKey = `lease:${leaseId}` as WatcherTargetKey
    const current = this.records.get(targetKey)
    if (current !== undefined && revision <= current.revision) {
      return { kind: 'refused', reason: 'stale-revision' }
    }
    let pair = viewedSessionId === null ? undefined : this.livePair(viewedSessionId)
    if (viewedSessionId !== null && pair === undefined) {
      await this.awaitLivePair(viewedSessionId, signal, invocation.peer.signal)
      const lateRefusal = this.refusalOf(invocation, signal)
      if (lateRefusal !== undefined) return { kind: 'refused', reason: lateRefusal }
      if (!this.deps.leases.isCurrent(invocation.peer, leaseId)) {
        return { kind: 'refused', reason: 'lease-invalid' }
      }
      const latest = this.records.get(targetKey)
      if (latest !== undefined && revision <= latest.revision) {
        return { kind: 'refused', reason: 'stale-revision' }
      }
      pair = this.livePair(viewedSessionId)
    }
    if (viewedSessionId !== null
      && (pair === undefined || !isOrdinarySessionHeader(pair.session.header))) {
      return { kind: 'refused', reason: 'session-not-live' }
    }
    const record: PromptPresenceRecord = {
      targetKey,
      peerId,
      peer: invocation.peer,
      leaseId,
      session: pair?.session ?? null,
      agent: pair?.agent ?? null,
      viewedSessionId,
      displayPreset,
      revision,
      lastActivitySeq: ++this.activitySeq,
      peerSignal: invocation.peer.signal,
    }
    this.records.set(targetKey, record)
    this.watchPeerLifetime(invocation)
    this.watchLeaseLifetime(leaseId)
    return { kind: 'applied', revision }
  }

  private livePair(sessionId: string): { session: PromptPresenceSessionLike; agent: PromptPresenceAgentLike } | undefined {
    const session = this.deps.sessions()?.get(sessionId)
    const agent = session === undefined ? undefined : this.deps.agents()?.get(sessionId)
    return session !== undefined && agent !== undefined && agent.session === session ? { session, agent } : undefined
  }

  /** Await the official Host resolver for an ordinary viewed Session without
   *  letting a cancelled invocation wait for a long activation. Expected
   *  Session refusals fall through to the live-pair check (session-not-live);
   *  an internal resolution failure propagates. */
  private async awaitLivePair(
    sessionId: string,
    signal: AbortSignal,
    peerSignal: AbortSignal,
  ): Promise<void> {
    const resolveAgent = this.deps.resolveAgent
    if (resolveAgent === undefined) return
    const observeSessionHeader = this.deps.observeSessionHeader
    if (observeSessionHeader === undefined) {
      throw new Error('pi-tui-prompt-presence: the official Host Session observation is not available')
    }
    const abort = AbortSignal.any([signal, peerSignal, this.lifecycle.signal])
    if (abort.aborted) return
    let onAbort: (() => void) | undefined
    const aborted = new Promise<{ readonly kind: 'aborted' }>(resolve => {
      onAbort = () => resolve({ kind: 'aborted' })
      abort.addEventListener('abort', onAbort, { once: true })
    })
    try {
      const observed = await Promise.race([
        observeSessionHeader(sessionId, abort).then(
          header => ({ kind: 'observed' as const, header }),
          (error: unknown) => ({ kind: 'observe-failed' as const, error }),
        ),
        aborted,
      ])
      if (observed.kind === 'aborted') return
      if (observed.kind === 'observe-failed') {
        if (abort.aborted) return
        if (typeof observed.error === 'object' && observed.error !== null
          && (observed.error as { readonly code?: unknown }).code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
          return
        }
        throw observed.error
      }
      if (!isOrdinarySessionHeader(observed.header)) return
      if (abort.aborted) return
      // Promise.race observes every input rejection, so a resolver rejection
      // arriving after abort wins cannot become an unhandled rejection.
      const resolved = resolveAgent(sessionId).then(
        resolution => ({ kind: 'resolved' as const, resolution }),
      )
      const outcome = await Promise.race([resolved, aborted])
      if (outcome.kind === 'resolved' && 'error' in outcome.resolution) {
        const { error } = outcome.resolution
        if (error.code !== 'session/not-found'
          && error.code !== 'session/agent-busy'
          && error.code !== 'session/writer-held') {
          throw error
        }
      }
    } finally {
      if (onAbort !== undefined) abort.removeEventListener('abort', onAbort)
    }
  }

  /**
   * Fold the current voters of one EXACT Session object. The Host-internal
   * per-Turn sampler: it compares object identity with the CURRENT live
   * Session and Agent, filters signal-aborted/mismatched records, and ORs the
   * presets (any Focus wins). Never throws: a degraded registry is the honest
   * ineligible answer, never a guessed vote.
   */
  snapshotVoters(session: PromptPresenceSessionLike): PiTuiPromptVoterSnapshot {
    const sessions = this.deps.sessions()
    const agents = this.deps.agents()
    if (sessions === undefined || agents === undefined) return { eligible: false, focus: false }
    if (sessions.get(session.id) !== session) return { eligible: false, focus: false }
    let eligible = false
    let focus = false
    for (const record of this.records.values()) {
      if (record.viewedSessionId !== session.id) continue
      if (record.session !== session) continue
      if (record.agent !== agents.get(session.id)) continue
      if (record.peerSignal.aborted) continue
      if (record.leaseId !== undefined && !this.deps.leases.isCurrent(record.peer, record.leaseId)) continue
      eligible = true
      if (isFocusDisplayPreset(record.displayPreset)) focus = true
    }
    return { eligible, focus: eligible && focus }
  }

  /**
   * The exact watcher target keys currently showing one exact live Session
   * (local `peer:` keys and remote `lease:` keys alike), most recently
   * accepted first. Identity, liveness, lease currentness and Peer lifetime
   * are re-proven on every call; this is a routing hint, never Session
   * authority.
   */
  watcherTargetsViewingSession(sessionId: string): readonly WatcherTargetKey[] {
    const sessions = this.deps.sessions()
    const agents = this.deps.agents()
    if (sessions === undefined || agents === undefined) return []
    const session = sessions.get(sessionId)
    const agent = session === undefined ? undefined : agents.get(sessionId)
    if (session === undefined || agent === undefined || agent.session !== session) return []
    const records: PromptPresenceRecord[] = []
    for (const record of this.records.values()) {
      if (record.viewedSessionId !== sessionId) continue
      if (record.session !== session || record.agent !== agent) continue
      if (record.peerSignal.aborted) continue
      if (record.leaseId !== undefined && !this.deps.leases.isCurrent(record.peer, record.leaseId)) continue
      records.push(record)
    }
    records.sort((left, right) => right.lastActivitySeq - left.lastActivitySeq)
    return records.map(record => record.targetKey)
  }

  /** The exact authenticated-Owner gate, run before any state access. */
  private refusalOf(
    invocation: RemoteInvocation | undefined,
    signal: AbortSignal,
  ): PiTuiPromptPresenceRefusal | undefined {
    if (this.lifecycle.signal.aborted) return 'scope-unavailable'
    if (invocation === undefined) return 'owner-required'
    if (invocation.peer.principal.kind !== 'owner') return 'owner-required'
    if (signal.aborted || invocation.signal.aborted || invocation.peer.signal.aborted) return 'owner-required'
    return undefined
  }

  /**
   * Retire every record of one exact PeerScope object when its lifetime ends.
   * The registration is installed ONCE per PeerScope OBJECT (never by the
   * shared wire Peer id: two distinct scopes can carry the same id), and the
   * cleanup deletes only records whose exact peer object is this scope.
   */
  private watchPeerLifetime(invocation: RemoteInvocation): void {
    const peer = invocation.peer
    if (this.watchedPeers.has(peer)) return
    this.watchedPeers.add(peer)
    // Presence is per-Peer, so the observation must outlive one invocation:
    // register through the peer's own connection-lifetime Context.
    peer.ctx.effect(() => () => {
      this.watchedPeers.delete(peer)
      for (const [key, record] of [...this.records]) {
        if (record.peer === peer) this.records.delete(key)
      }
    }, 'pi-tui-prompt-presence peer record')
  }

  /** Retire one remote Lease's record on its exact invalidation. */
  private watchLeaseLifetime(leaseId: string): void {
    if (this.watchedLeases.has(leaseId)) return
    this.watchedLeases.add(leaseId)
    this.deps.leases.onInvalidated(leaseId, () => {
      this.watchedLeases.delete(leaseId)
      const key = `lease:${leaseId}` as WatcherTargetKey
      const record = this.records.get(key)
      if (record !== undefined && record.leaseId === leaseId) this.records.delete(key)
    })
  }
}

/** The Host prompt policy is for ordinary main Sessions only. */
function isOrdinarySessionHeader(header: PromptPresenceSessionHeaderLike): boolean {
  return header.origin !== 'subagent' && header.origin !== 'side'
}
