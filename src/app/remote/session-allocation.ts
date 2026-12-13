/**
 * The ONE narrow Client-root Session-allocation adapter of the Daemon surface.
 *
 * It owns the exact Client process kernel identity, ONE monotonic acquisition
 * revision, the exact claim tokens this process still holds and their exact
 * retained `tuiMainView` reference wrappers. It is NOT a second current-Session
 * authority, a navigation gate, a Session lifetime owner or a persisted store:
 * the existing `SessionTransitionGate`/`SessionOperationBarrier` still own
 * navigation, and the official `ClientSessions` catalogue/reference remains the
 * only Client Session authority.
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
 *
 * @module @xmoon76/dsh-pi-tui/app/remote/session-allocation
 */

import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { createDiag, type Diag } from '../../runtime/process/diagnostics.ts'
import { runOwned } from '../../runtime/process/tasks.ts'
import {
  readKernelProcess,
  type KernelProcessIdentity,
} from '../../runtime/native-process/identity.ts'
import type {
  PiTuiSessionAllocationAllocateCall,
  PiTuiSessionAllocationNamespace,
  PiTuiSessionAllocationReserveCall,
  SessionAllocationClaimCut,
} from '../../runtime/remote/pi-tui-session-allocation-contract.ts'
import type { RemoteConnectionGenerationSource } from '../../runtime/remote/session-reader-remote.ts'
import type { MainSurfaceReference } from '../../runtime/remote/session-reference.ts'
import type {
  SessionAllocationAcquisition,
  SessionAllocationClientPort,
  SessionAllocationGrant,
  SessionAllocationIntent,
} from '../../runtime/remote/session-allocation-port.ts'

/** One local claim token and where it is in its lifecycle. */
interface ClaimRecord {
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

/** The ONE Client-root allocation adapter. */
export function createSessionAllocationClient(
  options: SessionAllocationClientOptions,
): SessionAllocationClientPort {
  const identity = options.identity ?? captureSelfIdentity()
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
  const syncLabel = 'session allocation sync'

  const nextRevision = (): number => {
    revision += 1
    return revision
  }

  const buildCut = (): SessionAllocationClaimCut => ({
    identity,
    revision: nextRevision(),
    keep: [...claims.keys()],
  })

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

  const finishSync = (): void => {
    syncing = undefined
    if (syncQueued) {
      syncQueued = false
      dispatchSync()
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

  function scheduleSync(): void {
    if (disposed) return
    if (pending > 0) {
      syncDeferred = true
      return
    }
    dispatchSync()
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
        if (pending === 0 && syncDeferred) {
          syncDeferred = false
          dispatchSync()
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

  const dispose = async (): Promise<void> => {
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

  return {
    beginAcquisition,
    hasBoundClaim,
    holdForHandoff,
    beginRevisionGap,
    endRevisionGap,
    dispose,
  }
}
