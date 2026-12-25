/**
 * The Client-local `piTuiPromptPresence` owner (M6 PR-C C3).
 *
 * A Split Client's display preset and its currently viewed Session are
 * CLIENT-LOCAL facts — the Host must never read a Client's terminal or its
 * local preference file. This owner is the ONE place a Client declares those
 * facts to the Host, so the Host's per-Turn Focus decision can be sampled from
 * authenticated presence instead of guessed.
 *
 * What it owns:
 *
 * ```text
 * a monotonic Client revision (never reset within one owner lifetime)
 * the last COMMITTED view (applied ACK only; a lost/stale ACK is unconfirmed)
 * one serialized, coalesced sync chain, so two rapid local changes cannot
 * reorder, and a superseded desired view is never replayed
 * ```
 *
 * Semantics:
 *
 * - The local desired view is COALESCED: when the chain finishes a call it
 *   sends the LATEST desired view and drops the intermediate ones. Presence is
 *   a projection of the current fact, never a replay log. A stale late ACK
 *   never marks the current revision accepted (the ACK's revision must match
 *   the dispatch that produced it), and an ACK carried by a SUPERSEDED
 *   transport generation/binding is `unconfirmed` — the record lives on the
 *   connection it was acknowledged on. An unconfirmed outcome retires the
 *   local commitment.
 * - The committed view is only what the Host acknowledged. A refused call
 *   leaves the DESIRED view intact for the next attempt but never claims it
 *   committed.
 * - `ackCurrentView()` is the submission prerequisite: it dispatches the
 *   CURRENT local view and confirms only when the committed view IS the
 *   current local view — a display change or navigation during the await
 *   re-syncs (bounded) before the Client submits its own new Turn. Every
 *   submission re-projects presence onto the CURRENT connection, so a silent
 *   transport reconnect self-heals. Staleness of the submission's own scope
 *   stays the ordinary fence's business. Nothing is ever replayed.
 * - The resolved Session id is always the exact durable id the Client actually
 *   shows, or `null`. An empty string is never sent: the two are distinct wire
 *   facts.
 * - A withdraw (`null` view) is what a closed surface sends. On teardown the
 *   withdraw is BEST-EFFORT: the authoritative removal is the old Peer's
 *   `peer.signal` abort on the Host.
 *
 * The capability is the ONE narrow structural Remote seam
 * (`RemoteApplicationOverride.promptPresence`); this owner never touches the
 * transport, the Client Context or a Host service directly.
 *
 * @module @xmoon76/dsh-pi-tui/app/remote/prompt-presence-client
 */

import type { DisplayPreset } from '../../domain/display/preset.ts'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import { runDetached } from '../../runtime/process/tasks.ts'
import type { ActiveRemoteLease, RemoteLeaseSource } from '../../runtime/remote/remote-lease-source.ts'
import type {
  RemotePromptPresenceAck,
  RemotePromptPresenceCapability,
} from '../application-runtime.ts'

/** The closed refusal vocabulary the wire ACK carries (structural mirror). */
export type PromptPresenceRefusal = Extract<
  RemotePromptPresenceAck,
  { readonly kind: 'refused' }
>['reason']

/** The committed/unconfirmed outcome of one Client-side sync attempt. */
export type PromptPresenceSyncOutcome =
  /** The Host committed the exact latest view at this revision. */
  | { readonly kind: 'applied'; readonly revision: number }
  /** The Host refused BEFORE committing (a definite pre-commit answer). */
  | { readonly kind: 'refused'; readonly reason: PromptPresenceRefusal }
  /**
   * The call was dispatched and its authoritative answer never arrived or was
   * invalidated (a lost ACK, cancellation, transport failure or a superseded
   * transport generation/binding). The Host may or may not have committed the
   * view: this Client must NOT claim it did.
   */
  | { readonly kind: 'unconfirmed' }

/** What the Client currently shows, observed at call time. */
export interface PromptPresenceLocalView {
  /** The exact Session the surface shows, or `null` when it shows none. */
  readonly viewedSessionId: string | null
  /** The live display preset (Client-local authority). */
  readonly displayPreset: DisplayPreset
}

/** The submission-gate answer of one `ackCurrentView` prerequisite. */
export type PromptPresenceAckOutcome =
  /** The current view's revision is Host-ACKed on this connection. */
  | { readonly kind: 'confirmed' }
  /** The Host refused the presence: the submission must not be sent. */
  | { readonly kind: 'refused' }
  /** No ACK evidence: the submission must not be sent (unknown outcome). */
  | { readonly kind: 'unconfirmed' }

/**
 * The transport identity probe (the existing `sessionFacts` capture/compare
 * pair): a view has NO authority until its Session's official retained
 * main-view binding EXISTS on the current Connection generation, and an ACK
 * carried by a superseded generation/binding must never confirm presence.
 */
export interface PromptPresenceTransportProbe {
  /** The current retained binding + Connection generation for one Session
   *  (the capture pair's token shape); both parts must exist. */
  capture(sessionId: string): { readonly generation: unknown; readonly binding: unknown } | undefined
  /** Whether the captured identity is still the current one. */
  isCurrent(sessionId: string, token: unknown): boolean
  /** The exact current official main-view retain fact of one Session: a
   *  generic binding kept alive by another source (operation/child) or a
   *  released main-view reference is NOT a view and never votes. */
  mainViewRetained(sessionId: string): boolean
}

export interface PromptPresenceClientOptions {
  /** The mounted private presence capability (never undefined here). */
  readonly capability: RemotePromptPresenceCapability
  /** The CURRENT local view, read at each sync (never captured once). */
  readonly localView: () => PromptPresenceLocalView
  /** The owner lifetime (the runner lifecycle). */
  readonly signal: AbortSignal
  /**
   * An identity object that lives exactly as long as the authenticated
   * Peer/Connection — the shared Client Context across Surface revisions.
   * The Host stores ONE strictly increasing revision per Peer, so the counter
   * must SURVIVE a same-Peer Surface replacement (the qualification-only HMR
   * path recreates the Runner/owner over the same Context and transport): a
   * per-owner reset would be refused `stale-revision` and block every later
   * prompt.
   */
  readonly peerScope: object
  /** The transport identity probe (absent = no generation fencing). */
  readonly transport?: PromptPresenceTransportProbe
  /** The runner diagnostics channel (the owned-task sink). */
  readonly diag: Diag
  /** Remote-only: the exact Client-root lease source. When present, every
   *  vote, revision and commitment is fenced by the exact (generation, leaseId)
   *  snapshot (never by the shared Peer alone). */
  readonly leaseSource?: RemoteLeaseSource
}

/** One per-Peer presence revision scope (keyed by the Peer-lifetime identity). */
interface PresenceRevisionScope {
  next: number
}
const presenceRevisionScopes = new WeakMap<object, PresenceRevisionScope>()
function presenceRevisionScopeOf(peerScope: object): PresenceRevisionScope {
  const existing = presenceRevisionScopes.get(peerScope)
  if (existing !== undefined) return existing
  const scope: PresenceRevisionScope = { next: 1 }
  presenceRevisionScopes.set(peerScope, scope)
  return scope
}

/** One latest-wins presence owner over the private wire capability. */
export interface PromptPresenceClient {
  /** The last Host-committed view, or `undefined` before any applied ACK. */
  committed(): (PromptPresenceLocalView & { readonly revision: number }) | undefined
  /** The Peer scope's highest assigned revision (shared across the Peer's
   *  Surface revisions). */
  revision(): number
  /**
   * Declare the CURRENT local view to the Host. Coalesced: concurrent calls
   * share one chain and the last desired view always wins.
   */
  sync(): Promise<PromptPresenceSyncOutcome>
  /** Withdraw this Client's presence (a closed surface carries no view). */
  withdraw(): Promise<PromptPresenceSyncOutcome>
  /**
   * The submission prerequisite: dispatch the CURRENT view and await the
   * authoritative ACK for the exact currently committed Session before this
   * Client submits its own new Turn. A local change during the await re-syncs
   * (bounded); nothing is ever replayed automatically.
   */
  ackCurrentView(): Promise<PromptPresenceAckOutcome>
  /**
   * Re-project the CURRENT view after a synchronous local change (a
   * navigation commit or a display mutation). Owned fire-and-forget: the
   * dispatch never throws, and any unconfirmed outcome is re-projected at the
   * next `ackCurrentView` gate.
   */
  resample(): void
  /** Whether a sync is currently in flight (the reload/exit gate reads it). */
  inFlight(): boolean
  /** Dispose: stop the chain and never dispatch again. */
  dispose(): void
}

/** The bounded settle of one `ackCurrentView` (a rapidly-changing view is
 *  reported unconfirmed instead of spinning). */
const ACK_SETTLE_ROUNDS = 3

/**
 * Build the Client-local presence owner over the mounted capability.
 */
export function createPromptPresenceClient(options: PromptPresenceClientOptions): PromptPresenceClient {
  const { capability, localView, signal, peerScope, transport, diag, leaseSource } = options
  const lifetime = new AbortController()
  /** The exact lease snapshot the current commitment was acknowledged on. */
  let committedLease: ActiveRemoteLease | undefined
  /** Whether the committed ACK still belongs to the CURRENT live lease. */
  const committedLeaseIsCurrent = (): boolean =>
    leaseSource === undefined
    || (committedLease !== undefined && Object.is(leaseSource.getSnapshot(), committedLease))
  /** The Peer-lifetime revision scope (survives a same-Peer Surface replacement). */
  const revisions = presenceRevisionScopeOf(peerScope)
  let committed: (PromptPresenceLocalView & { revision: number }) | undefined
  /** The transport identity the committed ACK rode on (retired with it). */
  let committedToken: unknown
  /** Re-prove the committed ACK's transport identity for this view. A null
   *  view carries no binding token and is fenced by the exact lease only. */
  const committedTokenIsCurrent = (view: PromptPresenceLocalView): boolean =>
    transport === undefined || view.viewedSessionId === null
    || (committedToken !== undefined
      && transport.isCurrent(view.viewedSessionId, committedToken)
      && transport.mainViewRetained(view.viewedSessionId))
  /** One coalesced desired dispatch; `undefined` = nothing pending. */
  let desired: { readonly view: PromptPresenceLocalView; readonly revision: number } | undefined
  /** One chain step awaiting its start; concurrent enqueues coalesce into it. */
  let queued = false
  let chain: Promise<unknown> = Promise.resolve()
  let queuedAttempt: Promise<PromptPresenceSyncOutcome> | undefined
  let disposed = false
  let active = 0

  /** The transport identity of one view's connection (absent when sessionless). */
  const tokenFor = (view: PromptPresenceLocalView): { sessionId: string; token: { readonly generation: unknown; readonly binding: unknown } } | undefined => {
    if (transport === undefined || view.viewedSessionId === null) return undefined
    const token = transport.capture(view.viewedSessionId)
    return token === undefined ? undefined : { sessionId: view.viewedSessionId, token }
  }

  /** Make ONE dispatch for one exact desired view (never throws). */
  const dispatch = async (item: { readonly view: PromptPresenceLocalView; readonly revision: number }): Promise<PromptPresenceSyncOutcome> => {
    const { view, revision } = item
    active += 1
    try {
      // Remote-only: capture the exact lease snapshot at dispatch. Without a
      // live lease the view has no authority and is not dispatched at all.
      const capturedLease = leaseSource === undefined ? undefined : leaseSource.getSnapshot()
      if (leaseSource !== undefined && capturedLease === undefined) {
        committed = undefined
        committedToken = undefined
        committedLease = undefined
        return { kind: 'unconfirmed' }
      }
      const captured = tokenFor(view)
      // BEFORE any projection: a view has no authority until its Session's
      // official retained main-view binding exists on the current generation.
      // An absent generation or binding is never a vacuous match, and a
      // generic binding kept alive by another source (operation/child) is not
      // a view either.
      if (view.viewedSessionId !== null && transport !== undefined
        && (captured === undefined || captured.token.generation === undefined || captured.token.binding === undefined
          || !transport.mainViewRetained(view.viewedSessionId))) {
        committed = undefined
        committedToken = undefined
        return { kind: 'unconfirmed' }
      }
      let answer: Awaited<ReturnType<RemotePromptPresenceCapability['syncView']>>
      try {
        if (leaseSource !== undefined) {
          const syncRemoteView = capability.syncRemoteView
          if (syncRemoteView === undefined) {
            committed = undefined
            committedToken = undefined
            committedLease = undefined
            return { kind: 'unconfirmed' }
          }
          answer = await syncRemoteView.call(
            capability,
            capturedLease!.leaseId,
            view.viewedSessionId,
            view.displayPreset,
            revision,
            lifetime.signal,
          )
        } else {
          answer = await capability.syncView(view.viewedSessionId, view.displayPreset, revision, lifetime.signal)
        }
      } catch {
        // A transport failure, cancellation or thrown boundary validation:
        // no ACK evidence exists, so the outcome is the truthful UNKNOWN.
        committed = undefined
        committedToken = undefined
        committedLease = undefined
        return { kind: 'unconfirmed' }
      }
      if (answer.ok === false) {
        committed = undefined
        committedToken = undefined
        committedLease = undefined
        return { kind: 'unconfirmed' }
      }
      const value = answer.value
      if (value.kind === 'refused') return { kind: 'refused', reason: value.reason }
      // The ACK carries the Host's committed revision; it must be the one this
      // call sent, otherwise the wire answered about another call (a stale late
      // ACK must never mark the current revision accepted).
      if (value.revision !== revision) {
        committed = undefined
        committedToken = undefined
        committedLease = undefined
        return { kind: 'unconfirmed' }
      }
      // Remote-only: the exact lease captured before dispatch must still be
      // the current snapshot; a lease change during the round trip makes the
      // ACK unconfirmed (it was recorded for a dead lease generation).
      if (leaseSource !== undefined && !Object.is(leaseSource.getSnapshot(), capturedLease)) {
        committed = undefined
        committedToken = undefined
        committedLease = undefined
        return { kind: 'unconfirmed' }
      }
      // The record lives on the connection that acknowledged it: an ACK carried
      // by a superseded Connection generation or a replaced binding is UNKNOWN,
      // and the exact main-view ownership is re-proven AFTER the ACK (the
      // main-view reference may have been released during the round trip).
      if (captured !== undefined && transport !== undefined
        && (!transport.isCurrent(captured.sessionId, captured.token)
          || !transport.mainViewRetained(captured.sessionId))) {
        committed = undefined
        committedToken = undefined
        committedLease = undefined
        return { kind: 'unconfirmed' }
      }
      committed = { viewedSessionId: view.viewedSessionId, displayPreset: view.displayPreset, revision }
      committedToken = captured?.token
      committedLease = capturedLease
      return { kind: 'applied', revision }
    } finally {
      active -= 1
    }
  }

  /**
   * The coalescing chain: dispatch the LATEST desired view and drop the
   * intermediate ones. A waiter's promise resolves with the outcome of the
   * dispatch that carried its own or a SUPERSEDING view — never a stale one.
   * New enqueues during a dispatch chain ONE serialized step after it, so two
   * local changes can never reorder on the wire.
   */
  const enqueue = (view: PromptPresenceLocalView): Promise<PromptPresenceSyncOutcome> => {
    // The revision is assigned in ENQUEUE order on the Peer scope: the
    // numbers always follow local intent order (a same-Peer Surface
    // replacement continues the scope), so even a late reordering on the
    // wire can never make a superseded view outrank a newer one — the Host
    // applies the highest revision and refuses lower ones.
    const revision = revisions.next
    revisions.next += 1
    desired = { view, revision }
    if (queued && queuedAttempt !== undefined) return queuedAttempt
    queued = true
    const attempt = chain.then(() => {
      queued = false
      const next = desired
      desired = undefined
      if (next === undefined || disposed || lifetime.signal.aborted) return { kind: 'unconfirmed' } as const
      return dispatch(next)
    })
    chain = attempt.then(() => undefined, () => undefined)
    queuedAttempt = attempt
    return attempt
  }

  let unsubscribeLease: (() => void) | undefined
  const resampleNow = (): void => {
    runDetached('prompt presence resample', () => enqueue(localView()).then(() => undefined), { diag })
  }
  if (leaseSource !== undefined) {
    let observed = leaseSource.getSnapshot()
    unsubscribeLease = leaseSource.subscribe(() => {
      const next = leaseSource.getSnapshot()
      if (Object.is(next, observed)) return
      observed = next
      // A lease invalidation/changed snapshot IMMEDIATELY clears the old
      // commitment. A ready lease resamples the CURRENT view through the
      // existing coalescing chain; never an ensureLease loop.
      committed = undefined
      committedToken = undefined
      committedLease = undefined
      if (next !== undefined && !disposed) resampleNow()
    })
  }

  /** Stop the chain and never dispatch again (idempotent). */
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    desired = undefined
    lifetime.abort()
    signal.removeEventListener('abort', retire)
    unsubscribeLease?.()
    unsubscribeLease = undefined
  }

  /** The teardown sequence: best-effort withdraw, then the local retirement. */
  function retire(): void {
    runDetached('prompt presence withdraw', async () => {
      try {
        await enqueue({ viewedSessionId: null, displayPreset: localView().displayPreset })
      } finally {
        dispose()
      }
    }, { diag })
  }
  if (signal.aborted) retire()
  else signal.addEventListener('abort', retire, { once: true })

  return {
    committed: () => committed,
    revision: () => revisions.next - 1,
    sync: () => enqueue(localView()),
    withdraw: () => enqueue({ viewedSessionId: null, displayPreset: localView().displayPreset }),
    ackCurrentView: async (): Promise<PromptPresenceAckOutcome> => {
      // Fast path: the committed view IS the current local view on the SAME
      // transport identity AND the chain is fully settled (no newer revision
      // in flight or queued — an in-flight superseding dispatch may still
      // commit a different view before the prompt goes out). A superseded
      // generation or a released binding falls through to the settle loop and
      // re-projects on the current connection.
      if (leaseSource !== undefined) {
        // The explicit presence submit is the ONE demand path that may open a
        // lease after a same-generation logical cancel.
        try {
          await leaseSource.ensureLease(lifetime.signal)
        } catch {
          return { kind: 'unconfirmed' }
        }
      }
      const currentView = localView()
      const committedCurrent = committed !== undefined
        && committed.viewedSessionId === currentView.viewedSessionId
        && committed.displayPreset === currentView.displayPreset
        && committedLeaseIsCurrent()
      const tokenStillCurrent = committedTokenIsCurrent(currentView)
      const settled = active === 0 && !queued && desired === undefined
      if (committedCurrent && tokenStillCurrent && settled) return { kind: 'confirmed' }
      for (let round = 0; round < ACK_SETTLE_ROUNDS; round += 1) {
        const outcome = await enqueue(localView())
        if (outcome.kind === 'refused') return { kind: 'refused' }
        if (outcome.kind === 'unconfirmed') return { kind: 'unconfirmed' }
        // Applied: confirm only when the committed view IS the current local
        // view — a display change or navigation during the await re-syncs
        // before this Client submits its own new Turn.
        const now = localView()
        if (committed !== undefined
          && committed.viewedSessionId === now.viewedSessionId
          && committed.displayPreset === now.displayPreset
          && committedLeaseIsCurrent()
          && committedTokenIsCurrent(now)) {
          return { kind: 'confirmed' }
        }
      }
      return { kind: 'unconfirmed' }
    },
    resample: () => { resampleNow() },
    inFlight: () => active > 0,
    dispose,
  }
}
