/**
 * The ONE narrow Client-root Session-allocation adapter of the Daemon surface.
 *
 * It owns the exact Client process kernel identity (local) or the exact remote
 * Lease (remote), ONE monotonic acquisition revision, the exact claim tokens
 * this process still holds and their exact retained `tuiMainView` reference
 * wrappers. It is NOT a second current-Session authority, a navigation gate,
 * a Session lifetime owner or a persisted store: the existing
 * `SessionTransitionGate`/`SessionOperationBarrier` still own navigation, and
 * the official `ClientSessions` catalogue/reference remains the only Client
 * Session authority.
 *
 * Coalescing rules (the load-bearing part):
 *
 * - ONE acquisition scope per lifecycle create/open. While it is pending, a
 *   sync is never dispatched (it could revoke a provisional token before the
 *   retained wrapper installs).
 * - Releases remove the exact wrapper's claim and schedule ONE coalesced sync;
 *   a sync in flight absorbs later local changes into its next cut.
 * - A release that THROWS keeps the claim conservatively (the reference was
 *   not proven retired); a lost sync ACK never claims the Host released.
 * - A reconnect to the same Host syncs the held cut once; an old revision's
 *   late response can never delete a newer acquisition (the Host refuses a
 *   non-newer revision).
 * - A cross-PID reexec holds the current Session's real claims across the
 *   parent teardown; a same-PID surface revision holds them across the gap.
 * - Remote: a stable Client claim key (root-monotonic revision) is separate
 *   from the optional Host wire claim token and its owning exact Lease. The
 *   lease invalidation only clears the token (never releases the retained
 *   reference); a new Lease recovers all still-held records sequentially via
 *   `reserveRemote`, and remote dispose never dispatches a terminal sync.
 *
 * @module @xmoon76/dsh-pi-tui/app/remote/session-allocation
 */

import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { createDiag, type Diag } from '../../runtime/process/diagnostics.ts'
import { runOwned } from '../../runtime/process/tasks.ts'
import {
  readKernelProcess,
  type KernelProcessIdentity,
} from '../../runtime/native-process/identity.ts'
import type {
  PiTuiSessionAllocationAllocateRemoteCall,
  PiTuiSessionAllocationAllocateCall,
  PiTuiSessionAllocationNamespace,
  PiTuiSessionAllocationReserveCall,
  PiTuiSessionAllocationReserveRemoteCall,
  SessionAllocationClaimCut,
  SessionAllocationRemoteAllocated,
  SessionAllocationRemoteClaimCut,
  SessionAllocationReserved,
} from '../../runtime/remote/pi-tui-session-allocation-contract.ts'
import type { RemoteConnectionGenerationSource } from '../../runtime/remote/session-reader-remote.ts'
import type { MainSurfaceReference } from '../../runtime/remote/session-reference.ts'
import type {
  ActiveRemoteLease,
  RemoteLeaseSource,
} from '../../runtime/remote/remote-lease-source.ts'
import type {
  SessionAllocationAcquisition,
  SessionAllocationClientPort,
  SessionAllocationGrant,
  SessionAllocationIntent,
} from '../../runtime/remote/session-allocation-port.ts'

/** One local claim record: a stable Client key plus its lifecycle state. */
interface ClaimRecord {
  /** Client-side opaque stable record key. Local = the Host wire token;
   *  remote = the root-monotonic acquisition revision. */
  readonly claimId: number
  readonly sessionId: string
  /** `pending` = allocated/reserved but not yet bound to a retained reference;
   *  `bound` = the exact wrapper owns the visible main surface;
   *  `handoff` = held across a reexec parent teardown;
   *  `gap` = held across a same-PID surface revision. */
  state: 'pending' | 'bound' | 'handoff' | 'gap'
  wrapper?: MainSurfaceReference
  /** The exact official reference was observed to release normally. */
  released: boolean
  /** Remote only: the Host wire claim token confirmed for `lease`. */
  wireClaimId?: number
  /** Remote only: the exact lease snapshot the wire token belongs to. */
  lease?: ActiveRemoteLease
  /** Remote only: an allocate receipt binds tokenless; an explicit reserve
   *  grant requires a still-current confirmed lease. */
  origin?: 'allocate' | 'reserve'
}

export interface SessionAllocationClientOptions {
  /** The real generated private namespace of the ONE Client contribution. */
  readonly remote: PiTuiSessionAllocationNamespace
  /** The SAME official Connection generation source every adapter fences on. */
  readonly generation: RemoteConnectionGenerationSource
  /** The exact Client process identity. Production omits it: the adapter reads
   *  `process.pid` itself and fails closed when the kernel cannot prove it.
   *  A qualification composition may pass an independently captured identity
   *  (for example a test-owned helper process) so two Client roots can prove
   *  the real cross-process occupancy model in one OS test process. */
  readonly identity?: KernelProcessIdentity
  /** Optional diagnostic sink; an owned one is created when omitted. */
  readonly diag?: Diag
  /**
   * Remote-only: the Client-root exact lease source. When present the adapter
   * uses the lease-aware descriptors (`allocateRemote`/`reserveRemote`/
   * `syncRemote`) and never reads a local kernel identity.
   */
  readonly leaseSource?: RemoteLeaseSource
}

/** Read the Dev/TUI diagnostic identity of this Client process. */
function captureSelfIdentity(): KernelProcessIdentity {
  const observation = readKernelProcess(process.pid)
  if (observation.kind !== 'alive') {
    const reason = observation.kind === 'unknown' ? observation.code : observation.kind
    throw new Error(`session allocation: the Client kernel process identity is unavailable (${reason})`)
  }
  return observation.identity
}

/** Wait for a shared operation but let THIS caller's signal stop its own wait. */
function awaitWithOwnSignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('session allocation: aborted'))
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(signal.reason instanceof Error ? signal.reason : new Error('session allocation: aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    operation.then(
      value => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/** The ONE Client-root allocation adapter. */
export function createSessionAllocationClient(
  options: SessionAllocationClientOptions,
): SessionAllocationClientPort {
  const leaseSource = options.leaseSource
  const remoteMode = leaseSource !== undefined
  const identity = remoteMode ? undefined : (options.identity ?? captureSelfIdentity())
  const diag = options.diag ?? createDiag({ stderrLevel: 'off' })
  const ownsDiag = options.diag === undefined
  const claims = new Map<number, ClaimRecord>()
  const lifetime = new AbortController()
  let revision = 0
  let pending = 0
  let disposed = false
  let everUsed = false
  let dirty = false
  /** Monotonic local occupancy-mutation epoch. A sync may clear `dirty` only
   *  when NO release/abort/gap/reconnect happened while its cut was in flight;
   *  otherwise the coalesced follow-up cut must still dispatch. */
  let mutationEpoch = 0
  let syncDeferred = false
  let syncQueued = false
  let syncing: Promise<void> | undefined
  let lastGenerationId: string | number | undefined = options.generation.getSnapshot()?.id
  /** Whether a Connection generation was ever observed (the initial connect is
   *  not a reconnect; a later undefined→id transition is). */
  let sawGeneration = lastGenerationId !== undefined
  let unsubscribeGeneration: (() => void) | undefined
  let unsubscribeLease: (() => void) | undefined
  const syncLabel = 'session allocation sync'

  /** Remote-only recovery state for the currently observed lease. */
  let observedLease: ActiveRemoteLease | undefined = leaseSource?.getSnapshot()
  let recoveryFailedLeaseId: string | undefined
  let preDispatchRecovery: Promise<void> | undefined

  const nextRevision = (): number => {
    revision += 1
    return revision
  }

  const buildCut = (): SessionAllocationClaimCut => ({
    identity: identity!,
    revision: nextRevision(),
    keep: [...claims.keys()],
  })

  /** Remote: the exact confirmed still-held wire tokens for THIS lease only. */
  const confirmedWireTokens = (lease: ActiveRemoteLease): number[] => {
    const tokens: number[] = []
    for (const claim of claims.values()) {
      if (claim.released) continue
      if (claim.wireClaimId === undefined) continue
      if (!Object.is(claim.lease, lease)) continue
      tokens.push(claim.wireClaimId)
    }
    return tokens
  }

  const buildRemoteCut = (lease: ActiveRemoteLease): SessionAllocationRemoteClaimCut => ({
    leaseId: lease.leaseId,
    revision: nextRevision(),
    keep: confirmedWireTokens(lease),
  })

  /**
   * Remote: whether any still-held non-pending record lacks a confirmed wire
   * token for the EXACT lease. Derived from `claims` on every check — never a
   * separately tracked shadow flag — so a tokenless receipt that is bound
   * after an earlier empty reconcile can never miss recovery.
   */
  const hasUnrecoveredHeldClaims = (lease: ActiveRemoteLease): boolean => {
    for (const claim of claims.values()) {
      if (claim.released || claim.state === 'pending') continue
      if (claim.wireClaimId === undefined || !Object.is(claim.lease, lease)) return true
    }
    return false
  }

  const rpcSignal = (scopeSignal: AbortSignal | undefined): AbortSignal =>
    scopeSignal === undefined
      ? lifetime.signal
      : AbortSignal.any([scopeSignal, lifetime.signal])

  const recordAcquired = (grant: SessionAllocationGrant): SessionAllocationGrant => {
    if (!Number.isSafeInteger(grant.claimId) || grant.claimId <= 0) {
      throw new Error('session allocation: the Host returned an invalid claim id')
    }
    claims.set(grant.claimId, {
      claimId: grant.claimId,
      sessionId: grant.sessionId,
      state: 'pending',
      released: false,
    })
    everUsed = true
    return grant
  }

  /** Remote: record an allocate receipt. `claimId` (the wire token) is
   *  optional and is installed ONLY when the exact captured lease is still
   *  current; the stable Client record key is always the acquisition revision. */
  const recordRemoteAllocated = (
    value: SessionAllocationRemoteAllocated,
    stableKey: number,
    lease: ActiveRemoteLease,
  ): SessionAllocationGrant => {
    const leaseNow = leaseSource!.getSnapshot()
    const wireClaimId = value.claimId !== undefined && Object.is(leaseNow, lease)
      ? value.claimId
      : undefined
    claims.set(stableKey, {
      claimId: stableKey,
      sessionId: value.sessionId,
      state: 'pending',
      released: false,
      origin: 'allocate',
      ...(wireClaimId === undefined ? {} : { wireClaimId, lease }),
    })
    everUsed = true
    return {
      sessionId: value.sessionId,
      claimId: stableKey,
      ...(value.requestedSessionId === undefined ? {} : { requestedSessionId: value.requestedSessionId }),
    }
  }

  /** Remote: record an explicit reserve grant. A stale-lease reply yields NO
   *  usable grant for a new open (never binds an unconfirmed reservation). */
  const recordRemoteReserved = (
    value: SessionAllocationReserved,
    stableKey: number,
    lease: ActiveRemoteLease,
  ): SessionAllocationGrant => {
    if (!Object.is(leaseSource!.getSnapshot(), lease)) {
      throw new Error('session allocation: the reserved lease was invalidated before the grant was confirmed')
    }
    claims.set(stableKey, {
      claimId: stableKey,
      sessionId: value.sessionId,
      state: 'pending',
      released: false,
      origin: 'reserve',
      wireClaimId: value.claimId,
      lease,
    })
    everUsed = true
    return { sessionId: value.sessionId, claimId: stableKey }
  }

  const onReferenceReleased = (claim: ClaimRecord): void => {
    claim.wrapper = undefined
    claim.released = true
    if (claim.state === 'handoff' || claim.state === 'gap') return
    claims.delete(claim.claimId)
    markMutation()
    scheduleSync()
  }

  /** One real local occupancy change (or a reconnect reason) that must produce
   *  a newer cut, including when one sync is already in flight. */
  function markMutation(): void {
    mutationEpoch += 1
    dirty = true
  }

  const bind = (grant: SessionAllocationGrant, reference: MainSurfaceReference): MainSurfaceReference => {
    const claim = claims.get(grant.claimId)
    if (claim === undefined || claim.sessionId !== grant.sessionId) {
      throw new Error('session allocation: the claim to bind is not pending')
    }
    if (claim.state !== 'pending') {
      throw new Error('session allocation: the claim to bind is already bound')
    }
    if (remoteMode && claim.origin === 'reserve') {
      // Explicit new open: an unbound reserve grant whose lease dropped while
      // the official history was opening must NOT bind as a confirmed main view.
      const leaseNow = leaseSource!.getSnapshot()
      if (claim.wireClaimId === undefined || !Object.is(claim.lease, leaseNow)) {
        throw new Error('session allocation: the reserved lease was invalidated before the main view could bind')
      }
    }
    let wrapped!: MainSurfaceReference
    wrapped = {
      sessionId: reference.sessionId,
      bindingIdentity: reference.bindingIdentity,
      ready: reference.ready,
      openState: () => reference.openState(),
      release: () => {
        let released = false
        let failure: unknown
        try {
          reference.release()
          released = true
        } catch (error) {
          failure = error
        }
        if (released) {
          if (claim.wrapper === wrapped) onReferenceReleased(claim)
          return
        }
        // The real reference was NOT proven retired: keep the exact claim
        // conservatively (a later retry or process death reclaims it). A
        // thrown non-Error (including `undefined`) is still a failure; never
        // use a sentinel value to distinguish it from a normal return.
        diag.error('session allocation: reference release failed; claim kept', {
          claimId: claim.claimId,
          sessionId: claim.sessionId,
          error: safeErrorMessage(failure),
        })
        throw failure
      },
    }
    claim.state = 'bound'
    claim.wrapper = wrapped
    if (remoteMode) {
      const leaseNow = leaseSource!.getSnapshot()
      if (claim.wireClaimId === undefined || !Object.is(claim.lease, leaseNow)) {
        // A tokenless allocate receipt (or a record bound after the lease
        // changed under it) still needs recovery on the CURRENT live lease.
        // Mark the shared dirty/epoch state AND schedule the coalesced
        // reconcile, so bind/end never depend on a second ready notification.
        markMutation()
        scheduleSync()
      }
    }
    return wrapped
  }

  const performSync = async (): Promise<void> => {
    if (lifetime.signal.aborted) return
    if (options.generation.getSnapshot() === undefined) {
      // A disconnected root keeps every held token; the same-Host reconnect
      // subscription schedules the next cut.
      diag.debug('session allocation sync deferred: disconnected')
      return
    }
    const epochAtSend = mutationEpoch
    const cut = buildCut()
    const result = await options.remote.sync(cut, lifetime.signal)
    if (!result.ok) throw result.error
    // A release/abort/gap/reconnect that landed while this cut was in flight
    // makes the sent cut stale: keep `dirty` so the coalesced next cut runs.
    if (mutationEpoch === epochAtSend) dirty = false
  }

  /** Remote: one lease-aware sync cut (`syncRemote`). */
  const performRemoteSync = async (lease: ActiveRemoteLease): Promise<void> => {
    if (lifetime.signal.aborted) return
    const epochAtSend = mutationEpoch
    const cut = buildRemoteCut(lease)
    const result = await options.remote.syncRemote(cut, lifetime.signal)
    if (!result.ok) throw result.error
    if (mutationEpoch === epochAtSend) dirty = false
  }

  /** Remote: recover every still-held record for the exact lease, sequentially.
   *  The first cut has `keep: []`, later cuts carry already-confirmed tokens. */
  const recoverHeld = async (lease: ActiveRemoteLease): Promise<void> => {
    for (;;) {
      if (!Object.is(leaseSource!.getSnapshot(), lease)) return
      const record = [...claims.values()].find(claim =>
        !claim.released
        && claim.state !== 'pending'
        && (claim.wireClaimId === undefined || !Object.is(claim.lease, lease)))
      if (record === undefined) return
      const cut = buildRemoteCut(lease)
      const result: PiTuiSessionAllocationReserveRemoteCall = await options.remote.reserveRemote({
        ...cut,
        sessionId: record.sessionId,
      }, lifetime.signal)
      if (!result.ok) throw result.error
      if (!Object.is(leaseSource!.getSnapshot(), lease)) return
      if (claims.get(record.claimId) === record && !record.released && record.state !== 'pending') {
        record.wireClaimId = result.value.claimId
        record.lease = lease
      } else {
        // The record was released or aborted during the await: never install
        // the returned token. The coalesced current cut drops this stale claim.
        markMutation()
      }
    }
  }

  const performRemoteReconcile = async (): Promise<void> => {
    const lease = leaseSource!.getSnapshot()
    if (lease === undefined) return
    if (hasUnrecoveredHeldClaims(lease) && recoveryFailedLeaseId !== lease.leaseId) {
      try {
        await recoverHeld(lease)
      } catch (error) {
        if (Object.is(leaseSource!.getSnapshot(), lease)) recoveryFailedLeaseId = lease.leaseId
        throw error
      }
      if (!Object.is(leaseSource!.getSnapshot(), lease)) return
      recoveryFailedLeaseId = undefined
    }
    if (dirty) await performRemoteSync(lease)
  }

  const finishSync = (): void => {
    syncing = undefined
    if (syncQueued) {
      syncQueued = false
      if (remoteMode) dispatchRemoteReconcile()
      else dispatchSync()
    }
    if (disposed) disposeDiag()
  }

  const dispatchSync = (): void => {
    if (disposed) return
    if (pending > 0) {
      syncDeferred = true
      return
    }
    if (syncing !== undefined) {
      syncQueued = true
      return
    }
    if (!dirty) return
    let task!: Promise<void>
    runOwned(syncLabel, () => (task = performSync()), {
      diag,
      onResult: () => finishSync(),
      // A cancelled RPC (for example during close) must free the single-flight
      // slot; runOwned classifies cancellation separately from onError.
      onCancel: () => finishSync(),
      onError: error => {
        // A lost/refused ACK never proves the Host released anything: the held
        // claims stay, and a later real change/reconnect/acquisition retries.
        diag.warn('session allocation sync unconfirmed', {
          error: safeErrorMessage(error),
        })
        finishSync()
      },
    })
    syncing = task
  }

  /** Remote: the ONE coalesced reconcile slot (recovery then syncRemote). */
  const dispatchRemoteReconcile = (): void => {
    if (disposed) return
    if (pending > 0 || preDispatchRecovery !== undefined) {
      syncDeferred = true
      return
    }
    if (syncing !== undefined) {
      syncQueued = true
      return
    }
    const lease = leaseSource!.getSnapshot()
    if (lease === undefined) return
    const unrecovered = hasUnrecoveredHeldClaims(lease)
    if (!unrecovered && !dirty) return
    if (unrecovered && recoveryFailedLeaseId === lease.leaseId && !dirty) return
    let task!: Promise<void>
    runOwned('session allocation reconcile', () => (task = performRemoteReconcile()), {
      diag,
      onResult: () => finishSync(),
      onCancel: () => finishSync(),
      onError: error => {
        diag.warn('session allocation reconcile unconfirmed', {
          error: safeErrorMessage(error),
        })
        finishSync()
      },
    })
    syncing = task
  }

  function scheduleSync(): void {
    if (disposed) return
    if (pending > 0) {
      syncDeferred = true
      return
    }
    if (remoteMode) dispatchRemoteReconcile()
    else dispatchSync()
  }

  /** Remote pre-dispatch preparation: settle any shared cut, ensure the lease,
   *  confirm/produce the held recovery, and only then return the exact lease. */
  const prepareRemoteLease = async (signal: AbortSignal): Promise<ActiveRemoteLease> => {
    const ownerInvalid = (reason: string): RemoteError<'session/allocation-owner-invalid'> =>
      new RemoteError(
        'session/allocation-owner-invalid',
        'Session allocation refused: the remote lease is not available',
        { reason },
      )
    for (;;) {
      if (disposed) throw ownerInvalid('client-disposed')
      if (signal.aborted) throw ownerInvalid('caller-aborted')
      if (preDispatchRecovery !== undefined) {
        try {
          await awaitWithOwnSignal(preDispatchRecovery, signal)
        } catch {
          // The shared recovery settles independently; re-evaluate the state.
        }
        continue
      }
      if (syncing !== undefined) {
        try {
          await awaitWithOwnSignal(syncing, signal)
        } catch {
          // A failed shared reconcile is classified on the next pass.
        }
        continue
      }
      let lease: ActiveRemoteLease
      try {
        lease = await leaseSource!.ensureLease(signal)
      } catch {
        throw ownerInvalid('lease-unavailable')
      }
      if (signal.aborted) throw ownerInvalid('caller-aborted')
      if (!Object.is(leaseSource!.getSnapshot(), lease)) continue
      if (recoveryFailedLeaseId === lease.leaseId) {
        // A same-lease recovery failure is never automatically replayed: a
        // real acquisition first proves the unknown occupation cleaned with
        // the existing cut. A failed cut refuses this zero-dispatch attempt.
        try {
          const cut = buildRemoteCut(lease)
          const result = await options.remote.syncRemote(cut, signal)
          if (!result.ok) throw result.error
        } catch {
          throw ownerInvalid('recovery-cut-unconfirmed')
        }
        if (!Object.is(leaseSource!.getSnapshot(), lease)) continue
        recoveryFailedLeaseId = undefined
      }
      if (hasUnrecoveredHeldClaims(lease)) {
        const recovery = recoverHeld(lease)
        recovery.then(
          () => {
            if (Object.is(leaseSource!.getSnapshot(), lease)) recoveryFailedLeaseId = undefined
          },
          () => {
            if (Object.is(leaseSource!.getSnapshot(), lease)) recoveryFailedLeaseId = lease.leaseId
          },
        )
        let tracked!: Promise<void>
        tracked = recovery.finally(() => {
          if (preDispatchRecovery === tracked) preDispatchRecovery = undefined
          const latestLease = leaseSource?.getSnapshot()
          if (!disposed && pending === 0
            && (syncDeferred || dirty || (latestLease !== undefined && hasUnrecoveredHeldClaims(latestLease)))) {
            syncDeferred = false
            dispatchRemoteReconcile()
          }
        })
        tracked.catch(() => {})
        preDispatchRecovery = tracked
        try {
          await awaitWithOwnSignal(tracked, signal)
        } catch {
          if (signal.aborted) throw ownerInvalid('caller-aborted')
          throw ownerInvalid('recovery-failed')
        }
        if (!Object.is(leaseSource!.getSnapshot(), lease)) continue
        if (hasUnrecoveredHeldClaims(lease)) throw ownerInvalid('recovery-failed')
      }
      if (signal.aborted) throw ownerInvalid('caller-aborted')
      if (!Object.is(leaseSource!.getSnapshot(), lease)) continue
      return lease
    }
  }

  const beginAcquisition = (scopeSignal?: AbortSignal): SessionAllocationAcquisition => {
    if (disposed) throw new Error('session allocation: the Client root is already disposed')
    if (pending > 0) {
      // The existing SessionRuntime navigation admission serializes create/open;
      // overlapping scopes would let a later keep cut revoke an earlier
      // provisional token, so this is a composition defect, never a queue.
      throw new Error('session allocation: overlapping acquisition scopes are not allowed')
    }
    pending += 1
    let ended = false
    let dispatched = false
    const signal = rpcSignal(scopeSignal)

    const runAcquire = async (
      dispatch: () => Promise<SessionAllocationGrant>,
    ): Promise<SessionAllocationGrant> => {
      if (ended) throw new Error('session allocation: the acquisition scope already ended')
      if (dispatched) throw new Error('session allocation: one acquisition dispatches exactly one private request')
      dispatched = true
      everUsed = true
      return await dispatch()
    }

    return {
      allocate: (intent: SessionAllocationIntent): Promise<SessionAllocationGrant> => {
        if (remoteMode) {
          return runAcquire(async () => {
            const lease = await prepareRemoteLease(signal)
            const cut = buildRemoteCut(lease)
            const stableKey = cut.revision
            const request = intent.kind === 'workspace-new'
              ? { ...cut, kind: 'workspace-new' as const, workspaceId: intent.workspaceId, ...(intent.agentPreset === undefined ? {} : { agentPreset: intent.agentPreset }), candidateIds: intent.candidateIds }
              : { ...cut, kind: 'fresh' as const, workspaceId: intent.workspaceId, ...(intent.agentPreset === undefined ? {} : { agentPreset: intent.agentPreset }), sessionId: intent.sessionId }
            const result: PiTuiSessionAllocationAllocateRemoteCall = await options.remote.allocateRemote(request, signal)
            if (!result.ok) {
              // A dispatched unknown/refusal may have left a Host claim: one
              // coalesced current cut reconciles it; the create is never retried.
              markMutation()
              scheduleSync()
              throw result.error
            }
            return recordRemoteAllocated(result.value, stableKey, lease)
          })
        }
        const cut = buildCut()
        return runAcquire(async () => {
          const request = intent.kind === 'workspace-new'
            ? {
                ...cut,
                kind: 'workspace-new' as const,
                workspaceId: intent.workspaceId,
                ...(intent.agentPreset === undefined ? {} : { agentPreset: intent.agentPreset }),
                candidateIds: intent.candidateIds,
              }
            : {
                ...cut,
                kind: 'fresh' as const,
                workspaceId: intent.workspaceId,
                ...(intent.agentPreset === undefined ? {} : { agentPreset: intent.agentPreset }),
                sessionId: intent.sessionId,
              }
          const result: PiTuiSessionAllocationAllocateCall = await options.remote.allocate(request, signal)
          if (!result.ok) throw result.error
          return recordAcquired(result.value)
        })
      },
      reserve: (sessionId: string, reserveOptions?: { readonly handoff?: true }): Promise<SessionAllocationGrant> => {
        if (remoteMode) {
          return runAcquire(async () => {
            if (reserveOptions?.handoff === true) {
              throw new Error('session allocation: remote handoff is not available')
            }
            const lease = await prepareRemoteLease(signal)
            const cut = buildRemoteCut(lease)
            const stableKey = cut.revision
            const result: PiTuiSessionAllocationReserveRemoteCall = await options.remote.reserveRemote({
              ...cut,
              sessionId,
            }, signal)
            if (!result.ok) {
              markMutation()
              scheduleSync()
              throw result.error
            }
            return recordRemoteReserved(result.value, stableKey, lease)
          })
        }
        const cut = buildCut()
        return runAcquire(async () => {
          const result: PiTuiSessionAllocationReserveCall = await options.remote.reserve({
            ...cut,
            sessionId,
            ...(reserveOptions?.handoff === true ? { handoff: true as const } : {}),
          }, signal)
          if (!result.ok) throw result.error
          return recordAcquired(result.value)
        })
      },
      bind,
      abort: (grant?: SessionAllocationGrant): void => {
        if (grant === undefined) return
        const claim = claims.get(grant.claimId)
        if (claim === undefined || claim.state !== 'pending') return
        claims.delete(claim.claimId)
        markMutation()
        scheduleSync()
      },
      end: (): void => {
        if (ended) return
        ended = true
        pending -= 1
        if (pending === 0) {
          const deferred = syncDeferred
          syncDeferred = false
          if (remoteMode) {
            const lease = leaseSource!.getSnapshot()
            if (deferred || dirty || (lease !== undefined && hasUnrecoveredHeldClaims(lease))) {
              dispatchRemoteReconcile()
            }
          } else if (deferred) {
            dispatchSync()
          }
        }
      },
    }
  }

  const hasBoundClaim = (sessionId: string): boolean => {
    for (const claim of claims.values()) {
      if (claim.sessionId === sessionId && claim.state === 'bound' && claim.wrapper !== undefined) return true
    }
    return false
  }

  const holdForHandoff = (sessionId: string): boolean => {
    let held = false
    for (const claim of claims.values()) {
      if (claim.sessionId !== sessionId || claim.state !== 'bound') continue
      claim.state = 'handoff'
      held = true
    }
    return held
  }

  const beginRevisionGap = (sessionId: string | undefined): void => {
    if (sessionId === undefined) return
    for (const claim of claims.values()) {
      if (claim.sessionId === sessionId && claim.state === 'bound') claim.state = 'gap'
    }
  }

  const endRevisionGap = (): void => {
    let removed = false
    for (const [claimId, claim] of [...claims]) {
      if (claim.state !== 'gap') continue
      if (claim.released) {
        claims.delete(claimId)
        removed = true
      } else {
        // The old retained reference was not proven released. Keep the exact
        // claim under an ordinary bound state; only a later successful release
        // (or process death) may revoke it.
        claim.state = 'bound'
      }
    }
    if (removed) {
      markMutation()
      scheduleSync()
    }
  }

  let diagDisposed = false
  function disposeDiag(): void {
    if (!ownsDiag || diagDisposed) return
    diagDisposed = true
    diag.dispose()
  }

  const disposeRemote = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    unsubscribeLease?.()
    unsubscribeLease = undefined
    // Stop new scopes/recovery/subscriptions and settle in-flight work. The
    // exact lease invalidation is the release authority: no terminal
    // syncRemote is dispatched and no new lease is ever opened.
    lifetime.abort(new Error('session allocation: disposed'))
    const task = syncing
    if (task !== undefined) {
      try { await task } catch { /* runOwned already classified it */ }
    }
    const recovery = preDispatchRecovery
    if (recovery !== undefined) {
      try { await recovery } catch { /* shared recovery settled */ }
    }
    disposeDiag()
  }

  const dispose = async (): Promise<void> => {
    if (remoteMode) {
      await disposeRemote()
      return
    }
    if (disposed) return
    disposed = true
    unsubscribeGeneration?.()
    unsubscribeGeneration = undefined
    // Close is a best-effort tail, not an unbounded network cleanup. The root
    // disposes the official transport immediately after this call; a sync
    // queued behind a pending official create must not block the exit. When no
    // cut is in flight, dispatch ONE final owned cut and return; the transport
    // teardown aborts it if the Host FIFO has not settled. Never clear an
    // unproven token here: process death remains the Host's lazy reclaim path.
    if (syncing === undefined
      && options.generation.getSnapshot() !== undefined
      && (everUsed || claims.size > 0)) {
      runOwned('session allocation final sync', () => performSync(), {
        diag,
        onResult: () => disposeDiag(),
        onCancel: () => disposeDiag(),
        onError: () => disposeDiag(),
      })
      return
    }
    // An in-flight cut is the last legal attempt; its own settlement handler
    // frees the slot and disposes the owned diagnostics. Do not await it.
    if (syncing !== undefined) return
    disposeDiag()
  }

  if (remoteMode) {
    const onLeaseChange = (): void => {
      const next = leaseSource!.getSnapshot()
      if (Object.is(next, observedLease)) return
      observedLease = next
      // A lease change is a real epoch boundary: an old response must never
      // clear the new generation's dirty state.
      mutationEpoch += 1
      for (const claim of claims.values()) {
        if (claim.lease !== next) {
          claim.wireClaimId = undefined
          claim.lease = undefined
        }
      }
      if (disposed) return
      if (next === undefined) return
      recoveryFailedLeaseId = undefined
      if (pending === 0) dispatchRemoteReconcile()
    }
    unsubscribeLease = leaseSource!.subscribe(onLeaseChange)
  } else {
    unsubscribeGeneration = options.generation.subscribe(() => {
      const current = options.generation.getSnapshot()
      if (current === undefined) {
        lastGenerationId = undefined
        return
      }
      const reconnect = sawGeneration && (lastGenerationId === undefined || current.id !== lastGenerationId)
      lastGenerationId = current.id
      sawGeneration = true
      if (reconnect && (everUsed || claims.size > 0)) {
        // Same-Host reconnect: sync the EXISTING held cut once. Never re-acquire
        // or create; a different Host instance is refused by the transport.
        markMutation()
        scheduleSync()
      }
    })
  }

  return {
    beginAcquisition,
    hasBoundClaim,
    holdForHandoff,
    beginRevisionGap,
    endRevisionGap,
    dispose,
  }
}
