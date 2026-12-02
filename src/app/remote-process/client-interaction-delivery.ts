/**
 * The ONE Client-root interaction delivery owner for the split Client.
 *
 * The official Host Gateway forwards `user-questions/request` and
 * `approval/request` waterfalls to whichever authenticated Client currently
 * owns the Agent scope. The split Client must have exactly ONE listener pair
 * registered for the whole Client root: mounting a pair per surface revision
 * would (a) race the official event pump at startup and (b) let an HMR-retired
 * revision keep a stale answerer alive beside the new one.
 *
 * This owner therefore owns exactly:
 *
 * - the two official `remote.$on` registrations (once per Client root);
 * - the CURRENT surface revision's two presentation providers;
 * - an abort-aware wait for the current surface when a forwarded request
 *   arrives before the first revision has attached;
 * - the CURRENT committed Session binding of the application that hosts the
 *   surface, and a presentation-only navigation hold.
 *
 * It deliberately owns NO Host pending copy, no event-id map and no second
 * RPC: each official invocation is held only by its own async closure and is
 * settled through the SAME official `next`/return value the gateway supplied.
 * A local surface detach is not a Host decision: a result produced by a
 * revision that has already been detached is discarded while the official
 * request signal is still live, and a replacement revision takes over the
 * SAME invocation.
 *
 * Navigation-first admission is the SAME rule: a forwarded request is only
 * handed to a surface while the application has committed exactly the Session
 * that owns the request and no navigation hold is active. A local withdrawal
 * (the navigation hold, or a session subject change) invalidates the
 * presentation epoch, so its local cancellation can never be forwarded as a
 * human Host decision; the same official invocation is re-presented when its
 * Session becomes admissible again.
 *
 * @module app/remote-process/client-interaction-delivery
 */

import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions/types'
import type {
  ApprovalRequestLike,
  ApprovalRequestListener,
  ForwardedCommitAdmission,
  QuestionRequestView,
  UserQuestionProvider,
} from '../../runtime/interaction-port.ts'
import type {
  ForwardedAnswerEligibility,
  NavigationHoldRelease,
  SplitClientInteractionDelivery,
  SplitClientSurfaceInteraction,
} from '../../runtime/remote/interaction-remote.ts'
import type { RemoteConnectionGenerationSource } from '../../runtime/remote/session-reader-remote.ts'
import { questionIntentSubtype } from '../../runtime/interaction-port.ts'
import { runSyncDisposalSteps } from '../../runtime/process/disposal.ts'

export type { ForwardedAnswerEligibility, NavigationHoldRelease } from '../../runtime/remote/interaction-remote.ts'

/** The Client-root interaction delivery implementation adds its own dispose. */
export interface SplitClientInteractionDeliveryOwner extends SplitClientInteractionDelivery {
  /** Remove both official listeners and drop the local surface references. */
  dispose(): void
  /** SB-3: bind the ONE Client-root archive fact after its observation starts
   *  (the delivery owner is created before the first surface revision). */
  bindArchiveEligibility(eligibility: (sessionId: string) => import('../../runtime/session-workspace-facts-port.ts').SessionArchiveEligibility): void
}

/** One forwarded question request as the official gateway materializes it. */
interface ForwardedQuestionRequest {
  readonly questions: QuestionRequestView['questions']
  readonly wait?: { readonly callId?: unknown; readonly timed?: unknown }
  readonly signal?: AbortSignal
}

/** One forwarded approval request as the official gateway materializes it. */
interface ForwardedApprovalRequest {
  readonly signal?: AbortSignal
  readonly callId?: string
  readonly toolName: string
  readonly reason?: string
}

/** The narrow official-event seat this owner consumes. */
export interface SplitClientInteractionEventsSource {
  $on(
    event: 'user-questions/request',
    listener: (
      this: unknown,
      request: ForwardedQuestionRequest,
      next: () => Promise<AskUserQuestionAnswer>,
    ) => Promise<AskUserQuestionAnswer>,
  ): () => void
  $on(
    event: 'approval/request',
    listener: (this: unknown, request: ForwardedApprovalRequest, next: unknown) => unknown,
  ): () => void
}

/** The official Client Sessions scope face. */
export interface SplitClientInteractionSessionsSource {
  scopeOf(owner: unknown): string | undefined
}

export interface SplitClientInteractionDeliveryOptions {
  readonly remote: SplitClientInteractionEventsSource
  readonly sessions: SplitClientInteractionSessionsSource
  readonly generation: RemoteConnectionGenerationSource
  /** SB-3: the Client-root archive fact. Late-bound by the Client composition
   *  (the root observation starts after this owner); absent = no archive
   *  feature, so the admission admits. */
  archiveEligibility?: (sessionId: string) => import('../../runtime/session-workspace-facts-port.ts').SessionArchiveEligibility
}

interface SurfaceAttachment extends SplitClientSurfaceInteraction {
  readonly revision: number
}

/** Wrap a waterfall `next` so one official invocation delegates AT MOST once. */
function onceNext<T>(next: () => T): () => T {
  let called = false
  let result: T
  return () => {
    if (!called) {
      called = true
      result = next()
    }
    return result
  }
}

/**
 * Race one provider result against the official request lifetime. A presenter
 * that never settles on local teardown must not keep the official Gateway's
 * delivery task alive; the abandoned provider promise gets a rejection
 * observer so its late settlement cannot become an unhandled rejection.
 */
function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(abortReason(signal))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      cleanup()
      promise.catch(() => {})
      reject(abortReason(signal))
    }
    const cleanup = (): void => { signal.removeEventListener('abort', onAbort) }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
  })
}

/** Build one abort error without inventing a Host decision. */
function abortReason(signal: AbortSignal | undefined): Error {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  return new Error('client interaction delivery: the request lifetime ended before a surface answered')
}

/** The root-disposal reason: no Host result is fabricated and no local cancel
 *  is forwarded after the owner is gone. */
function disposedReason(): Error {
  return new Error('client interaction delivery: disposed before the official request settled')
}

/**
 * Create the ONE root interaction delivery owner over the official Client
 * Remote event seat. The caller must have mounted the official Session client
 * (the Agent scope resolver) before the official event pump can start.
 */
export function createSplitClientInteractionDelivery(
  options: SplitClientInteractionDeliveryOptions,
): SplitClientInteractionDeliveryOwner {
  let current: SurfaceAttachment | undefined
  let disposed = false
  let archiveEligibility = options.archiveEligibility
  /**
   * Marks every PRESENTATION attempt made before a navigation hold / committed
   * subject change as stale. This is a presentation fence only: it never
   * settles or answers the official invocation, and it survives a hold release
   * so a local cancellation produced by the withdrawal can never be mistaken
   * for a late human answer.
   */
  let presentationEpoch = 0
  let navigationHold: NavigationHoldRelease | undefined
  /** Wake-ups for a delivery wait (surface attach, subject change, hold, dispose). */
  const waiters = new Set<() => void>()
  /**
   * The committed-Session authority of the CURRENT surface revision's
   * application. `undefined` means "not bound yet": a forwarded request waits
   * rather than presenting into a surface that has no committed subject.
   */
  let committedSessionId: (() => string | undefined) | undefined
  let bindingToken: object | undefined
  let bindingDisposal: (() => void) | undefined
  /**
   * The official invocations this root currently holds. Each entry is created
   * by its own callback stack and removed when that SAME invocation settles,
   * aborts or the root disposes — never a Host pending copy.
   */
  interface EligibleEntry {
    readonly token: ForwardedAnswerEligibility
    readonly generation: unknown
    readonly signal: AbortSignal | undefined
    offAbort: (() => void) | undefined
    /** SB-3: the ONE human decision this exact invocation already committed.
     *  An attempt-bound disposition, never a UI/global epoch fact. */
    committed: boolean
  }
  const eligibleRequests = new Map<ForwardedAnswerEligibility, EligibleEntry>()
  /**
   * SB-3: committed human dispositions whose OFFICIAL invocation has not
   * returned/aborted yet. Display eligibility may be pruned by a generation
   * change, but the admitted settlement responsibility retires ONLY at that
   * invocation's own return/abort (or root disposal) — never from an
   * eligibility prune, a UI close or a local epoch.
   */
  const committedPending = new Map<ForwardedAnswerEligibility, EligibleEntry>()
  const eligibilityListeners = new Set<() => void>()
  const rootLifetime = new AbortController()

  const wakeWaiters = (): void => {
    for (const waiter of [...waiters]) {
      waiters.delete(waiter)
      waiter()
    }
  }

  const notifyEligibility = (): void => {
    for (const listener of [...eligibilityListeners]) {
      try {
        listener()
      } catch {
        // A UI invalidation listener must never break the official delivery
        // owner; the next eligibility change re-invalidates it.
      }
    }
  }

  const removeEligible = (token: ForwardedAnswerEligibility): void => {
    const entry = eligibleRequests.get(token)
    if (entry === undefined) return
    eligibleRequests.delete(token)
    entry.offAbort?.()
    notifyEligibility()
  }

  /** Retire the admitted responsibility of ONE invocation at its own official
   *  settlement. Called from the invocation's `finally` only. */
  const retireInvocation = (entry: EligibleEntry): void => {
    if (committedPending.get(entry.token) !== entry) return
    committedPending.delete(entry.token)
    notifyEligibility()
  }

  const addEligible = (
    sessionId: string,
    kind: 'question' | 'approval',
    subtype: 'plan-review' | undefined,
    signal: AbortSignal | undefined,
  ): EligibleEntry => {
    const token: ForwardedAnswerEligibility = {
      sessionId,
      kind,
      ...(subtype === undefined ? {} : { subtype }),
      live: true,
    }
    const generation = options.generation.getSnapshot()
    const entry: EligibleEntry = {
      token,
      generation,
      signal,
      offAbort: undefined,
      committed: false,
    }
    if (generation === undefined || signal?.aborted === true) return entry
    eligibleRequests.set(token, entry)
    if (signal !== undefined && !signal.aborted) {
      const onAbort = (): void => { removeEligible(token) }
      signal.addEventListener('abort', onAbort, { once: true })
      entry.offAbort = () => { signal.removeEventListener('abort', onAbort) }
    }
    notifyEligibility()
    return entry
  }

  /** The getter and notification view always use the LIVE official generation
   *  and request signal. A lost/replaced generation retires its tokens even if
   *  the original invocation's finally has not run yet. */
  const pruneEligible = (): void => {
    const generation = options.generation.getSnapshot()
    let changed = false
    for (const [token, entry] of [...eligibleRequests]) {
      if (generation !== undefined
        && Object.is(entry.generation, generation)
        && entry.signal?.aborted !== true) continue
      eligibleRequests.delete(token)
      entry.offAbort?.()
      changed = true
    }
    if (changed) notifyEligibility()
  }

  /** The combined official lifetime plus the root lifetime. */
  const lifetimeOf = (signal: AbortSignal | undefined): AbortSignal =>
    signal === undefined ? rootLifetime.signal : AbortSignal.any([signal, rootLifetime.signal])

  /**
   * Whether the application has committed exactly the request's Session.
   * An UNBOUND delivery is the legacy path (TSP split / a composition that
   * never installs the PiTUI split authority): it keeps the pre-G567 forward
   * behavior, and the surface's own admission still applies. The PiTUI split
   * runner binds BEFORE the surface's interaction providers attach.
   */
  const isCommittedSubject = (sessionId: string): boolean =>
    committedSessionId === undefined || committedSessionId() === sessionId

  /** Wake on any state change, then re-check admission. */
  const waitForWake = (lifetime: AbortSignal): Promise<void> => new Promise<void>((resolve, reject) => {
    if (lifetime.aborted) {
      reject(abortReason(lifetime))
      return
    }
    const cleanup = (): void => {
      waiters.delete(onWake)
      lifetime.removeEventListener('abort', onAbort)
    }
    const onWake = (): void => { cleanup(); resolve() }
    const onAbort = (): void => { cleanup(); reject(abortReason(lifetime)) }
    waiters.add(onWake)
    lifetime.addEventListener('abort', onAbort, { once: true })
  })

  /**
   * Wait until the ONE admissible presentation state holds: a surface is
   * attached, no navigation hold is active, and the request's own Session is
   * the committed subject. Aborts on the official request lifetime/root
   * disposal; it never settles the invocation itself.
   */
  const waitForAdmission = async (sessionId: string, lifetime: AbortSignal): Promise<void> => {
    for (;;) {
      if (disposed) throw disposedReason()
      if (lifetime.aborted) throw abortReason(lifetime)
      if (current !== undefined && navigationHold === undefined && isCommittedSubject(sessionId)
        && (archiveEligibility?.(sessionId) ?? 'current') === 'current') return
      await waitForWake(lifetime)
    }
  }

  /**
   * Run ONE presentation attempt of the SAME official invocation. A local
   * result is accepted only while the attempt still belongs to the CURRENT
   * attachment, the SAME presentation epoch, the SAME (absent) hold and the
   * request's committed Session; otherwise it is dropped and the loop waits for
   * the next admissible presentation. The official `next` is never called here.
   */
  const presentWhenAdmissible = async <T>(
    entry: EligibleEntry,
    requestSignal: AbortSignal | undefined,
    invoke: (attachment: SurfaceAttachment, commit: ForwardedCommitAdmission) => Promise<T> | T,
  ): Promise<T> => {
    const sessionId = entry.token.sessionId
    const lifetime = lifetimeOf(requestSignal)
    /**
     * SB-3: ONE attempt-bound human-commit admission. It is the ONLY latch
     * that turns a local decision into the invocation's committed disposition;
     * the UI calls it in the SAME synchronous stack as its own settled latch,
     * before any reentrant draft/focus/seat/activity callback.
     */
    const makeCommit = (
      attachment: SurfaceAttachment,
      hold: NavigationHoldRelease | undefined,
      epoch: number,
    ): ForwardedCommitAdmission => ({
      commit: (): boolean => {
        if (entry.committed) return false
        if (disposed) return false
        if (entry.signal?.aborted === true) return false
        if (!Object.is(entry.generation, options.generation.getSnapshot())) return false
        if (current !== attachment || navigationHold !== hold || presentationEpoch !== epoch) return false
        if (!isCommittedSubject(sessionId)) return false
        if ((archiveEligibility?.(sessionId) ?? 'current') !== 'current') return false
        entry.committed = true
        committedPending.set(entry.token, entry)
        // A committed disposition is a presentation responsibility change: the
        // archived-current detach proof re-reads it.
        notifyEligibility()
        return true
      },
    })
    /**
     * The ROOT is gone while the official invocation is still pending: the
     * request lifetime (or another delegate of the same invocation) still owns
     * it. A local teardown is never a Host decision, so the disposed root stops
     * presenting and does NOT answer with the disposal error. The request's OWN
     * lifetime remains the authority: when it ends (the Gateway releases its
     * delivery task through its own generation signal, which is what lets the
     * Client's transport disposal drain), settle exactly like every other
     * abort — the Gateway classifies by its own abort, not by a local answer.
     * The disposed root merely stops presenting; it never wins a race.
     */
    const withholdForDisposedRoot = async (): Promise<T> => {
      if (requestSignal !== undefined) {
        await new Promise<never>((_resolve, reject) => {
          if (requestSignal.aborted) {
            reject(abortReason(requestSignal))
            return
          }
          requestSignal.addEventListener('abort', () => { reject(abortReason(requestSignal)) }, { once: true })
        })
      }
      // No official request lifetime to wait for: nothing can answer now.
      return await new Promise<T>(() => {})
    }
    const committedDispositionCurrent = (): boolean =>
      !disposed
      && lifetime.aborted !== true
      && Object.is(entry.generation, options.generation.getSnapshot())
    /**
     * The official invocation no longer belongs to this Client generation. Its
     * OWN lifetime is the authority: a replaced generation aborts the Gateway
     * delivery (the same fact that withdrew the presentation). The stale local
     * decision is never forwarded; this waits for the real official
     * termination, exactly like a disposed root withholds.
     */
    const withholdForStaleDisposition = async (): Promise<never> => {
      if (requestSignal !== undefined) {
        await new Promise<never>((_resolve, reject) => {
          if (requestSignal.aborted) {
            reject(abortReason(requestSignal))
            return
          }
          requestSignal.addEventListener('abort', () => { reject(abortReason(requestSignal)) }, { once: true })
        })
      }
      // No official request lifetime to wait for: nothing can answer now.
      return await new Promise<never>(() => {})
    }
    for (;;) {
      if (disposed) return await withholdForDisposedRoot()
      try {
        await waitForAdmission(sessionId, lifetime)
      } catch (error) {
        if (disposed) return await withholdForDisposedRoot()
        throw error
      }
      const attachment = current
      if (attachment === undefined) continue
      const hold = navigationHold
      const epoch = presentationEpoch
      let presentation: Promise<T>
      try {
        // Call the CURRENT provider synchronously after the admission check:
        // no extra microtask may let a session commit land between the proof
        // and the provider's own admission.
        presentation = Promise.resolve(invoke(attachment, makeCommit(attachment, hold, epoch)))
      } catch (error) {
        presentation = Promise.reject(error)
      }
      try {
        const result = await raceWithAbort(presentation, lifetime)
        // A result whose official lifetime already ended (the provider resolved
        // and the abort fired before this continuation ran) must NEVER be
        // forwarded: the invocation is dead and the Gateway classifies it by
        // its own abort, not by a stale local answer.
        if (lifetime.aborted) throw abortReason(lifetime)
        // SB-3: the committed disposition keeps the ACTUAL human result even
        // when a hold/epoch/subject change raced the local latch; the official
        // lifetime above already proved the invocation is still real. The
        // ORIGINAL official generation must still be current: a token prune or
        // local epoch is not a substitute for the invocation's generation.
        if (entry.committed) {
          if (committedDispositionCurrent()) return result
          return await withholdForStaleDisposition()
        }
        if (current === attachment
          && navigationHold === hold
          && presentationEpoch === epoch
          && isCommittedSubject(sessionId)) {
          return result
        }
      } catch (error) {
        if (disposed) return await withholdForDisposedRoot()
        if (lifetime.aborted) throw abortReason(lifetime)
        // A committed invocation forwards the REAL failure too: a business
        // error is never rewritten into a successful answer. The same original
        // generation/lifetime proof applies before forwarding it.
        if (entry.committed) {
          if (committedDispositionCurrent()) throw error
          return await withholdForStaleDisposition()
        }
        if (current === attachment
          && navigationHold === hold
          && presentationEpoch === epoch
          && isCommittedSubject(sessionId)) {
          throw error
        }
      }
    }
  }

  const deliverQuestion = async function (
    this: unknown,
    request: ForwardedQuestionRequest,
    next: () => Promise<AskUserQuestionAnswer>,
  ): Promise<AskUserQuestionAnswer> {
    // The official Agent scope is the ONLY Session identity source. A request
    // whose owner cannot be resolved follows the official fail-closed path.
    const sessionId = options.sessions.scopeOf(this)
    if (sessionId === undefined) return next()
    const callId = request.wait?.callId
    const nextOnce = onceNext(next)
    const eligible = addEligible(
      sessionId,
      'question',
      questionIntentSubtype(request.questions) === 'plan-review' ? 'plan-review' : undefined,
      request.signal,
    )
    const view: QuestionRequestView = {
      sessionId,
      callId: typeof callId === 'string' ? callId : undefined,
      timed: request.wait?.timed === true,
      questions: request.questions,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    }
    try {
      return await presentWhenAdmissible(eligible, request.signal, (attachment, commit) =>
        attachment.onQuestion({ ...view, commit }, nextOnce))
    } finally {
      removeEligible(eligible.token)
      retireInvocation(eligible)
    }
  }

  const deliverApproval = async function (
    this: unknown,
    request: ForwardedApprovalRequest,
    next: unknown,
  ): Promise<unknown> {
    const sessionId = options.sessions.scopeOf(this)
    if (sessionId === undefined) return (next as () => unknown)()
    const nextOnce = onceNext(next as () => unknown)
    const eligible = addEligible(sessionId, 'approval', undefined, request.signal)
    const view: ApprovalRequestLike = {
      toolName: request.toolName,
      ...(request.reason === undefined ? {} : { reason: request.reason }),
      ...(request.callId === undefined ? {} : { callId: request.callId }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      sessionId,
    }
    try {
      return await presentWhenAdmissible(eligible, request.signal, (attachment, commit) =>
        attachment.onApproval({ ...view, commit }, nextOnce))
    } finally {
      removeEligible(eligible.token)
      retireInvocation(eligible)
    }
  }

  const owned: Array<() => void> = []
  owned.push(options.generation.subscribe(pruneEligible))
  owned.push(options.remote.$on('user-questions/request', deliverQuestion))
  owned.push(options.remote.$on('approval/request', deliverApproval))

  return {
    hasCommittedPending(sessionId): boolean {
      for (const entry of committedPending.values()) {
        if (entry.token.sessionId === sessionId) return true
      }
      return false
    },
    bindArchiveEligibility(eligibility): void {
      archiveEligibility = eligibility
      // An archive fact change is a presentation-admission change: wake every
      // held forwarded request so a newly-current Session can present and a
      // newly-archived/unknown one keeps waiting (never presented answerless).
      wakeWaiters()
    },
    attachSurface(revision, input): () => void {
      if (disposed) throw new Error('client interaction delivery: disposed')
      const attachment: SurfaceAttachment = { revision, ...input }
      current = attachment
      wakeWaiters()
      return () => {
        if (current !== attachment) return
        current = undefined
        wakeWaiters()
      }
    },
    currentEligibleRequests(): readonly ForwardedAnswerEligibility[] {
      pruneEligible()
      return [...eligibleRequests.values()].map(entry => entry.token)
    },
    subscribeEligibility(listener): () => void {
      eligibilityListeners.add(listener)
      return () => { eligibilityListeners.delete(listener) }
    },
    bindCommittedSession(currentSessionId, subscribeCommittedSession): () => void {
      if (disposed) throw new Error('client interaction delivery: disposed')
      // A replacement surface revision REPLACES the previous binding; only the
      // newest binding may wake waiters or clear the subject authority.
      bindingDisposal?.()
      bindingDisposal = undefined
      bindingToken = undefined
      committedSessionId = undefined
      const token = {}
      const off = subscribeCommittedSession(() => {
        if (bindingToken !== token) return
        presentationEpoch += 1
        wakeWaiters()
      })
      bindingToken = token
      committedSessionId = currentSessionId
      bindingDisposal = off
      presentationEpoch += 1
      wakeWaiters()
      return () => {
        if (bindingToken !== token) return
        bindingToken = undefined
        bindingDisposal = undefined
        committedSessionId = undefined
        presentationEpoch += 1
        off()
        wakeWaiters()
      }
    },
    beginNavigationHold(): NavigationHoldRelease {
      if (disposed) throw new Error('client interaction delivery: disposed')
      if (navigationHold !== undefined) throw new Error('client interaction delivery: a navigation hold is already active')
      presentationEpoch += 1
      let released = false
      const handle: NavigationHoldRelease = {
        release: (): void => {
          if (released) return
          released = true
          if (navigationHold !== handle) return
          navigationHold = undefined
          wakeWaiters()
        },
      }
      navigationHold = handle
      wakeWaiters()
      return handle
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      current = undefined
      navigationHold = undefined
      committedSessionId = undefined
      bindingToken = undefined
      const binding = bindingDisposal
      bindingDisposal = undefined
      for (const entry of eligibleRequests.values()) entry.offAbort?.()
      eligibleRequests.clear()
      committedPending.clear()
      notifyEligibility()
      rootLifetime.abort(disposedReason())
      wakeWaiters()
      runSyncDisposalSteps('client interaction delivery disposal', [
        () => binding?.(),
        ...owned.splice(0).map(off => () => { off() }),
      ])
    },
  }
}
