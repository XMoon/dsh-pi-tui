/**
 * Split-Client root interaction delivery contracts.
 *
 * Evidence level: L3 adapter composition over a structural official-event
 * seat. The real two-process question/approval handoff is proven by the
 * split-process smoke; this suite pins the local delivery semantics that make
 * that handoff safe: one listener pair per Client root, no early `next`, no
 * Host decision from a detached surface, a replacement revision taking over
 * the SAME official invocation, and navigation-first admission — a forwarded
 * request is presented only while its own Session is the committed subject,
 * the navigation hold withdraws the local seat without settling the Host, and
 * the SAME invocation is re-offered when that Session is current again.
 *
 * @module @xmoon76/dsh-pi-tui/remote-process-client-interaction-delivery.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions/types'
import {
  createSplitClientInteractionDelivery,
  type SplitClientInteractionEventsSource,
} from '../../src/app/remote-process/client-interaction-delivery.ts'
import type { ApprovalRequestListener, UserQuestionProvider } from '../../src/runtime/interaction-port.ts'

type QuestionListener = (
  this: unknown,
  request: { questions: readonly { id?: string; question: string; intent?: { readonly kind?: string }; options?: readonly { label: string }[] }[]; wait?: { callId?: unknown; timed?: unknown }; signal?: AbortSignal },
  next: () => Promise<AskUserQuestionAnswer>,
) => Promise<AskUserQuestionAnswer>

type ApprovalListener = (this: unknown, request: unknown, next: unknown) => unknown

/** One structural `remote.$on` seat that records every registration. */
class EventSeat {
  readonly questionListeners: QuestionListener[] = []
  readonly approvalListeners: ApprovalListener[] = []
  readonly offCalls: string[] = []

  $on(event: string, listener: QuestionListener | ApprovalListener): () => void {
    if (event === 'user-questions/request') {
      this.questionListeners.push(listener as QuestionListener)
      return () => { this.offCalls.push(event) }
    }
    this.approvalListeners.push(listener as ApprovalListener)
    return () => { this.offCalls.push(event) }
  }

  emitQuestion(request: Parameters<QuestionListener>[0], next: () => Promise<AskUserQuestionAnswer>): Promise<AskUserQuestionAnswer> {
    assert.equal(this.questionListeners.length, 1, 'exactly one root question listener must exist')
    return this.questionListeners[0].call({ scope: 'agent' }, request, next)
  }

  emitApproval(request: unknown, next: unknown): unknown {
    assert.equal(this.approvalListeners.length, 1, 'exactly one root approval listener must exist')
    return this.approvalListeners[0].call({ scope: 'agent' }, request, next)
  }
}

/** The official Session scope seat: every non-root `this` resolves to one Session. */
class SessionSeat {
  scopeOf(owner: unknown): string | undefined {
    return owner === undefined || owner === null ? undefined : 'session-1'
  }
}

const QUESTIONS = [{ id: 'q1', question: 'Continue?', options: [{ label: 'Proceed' }] }]

const PROCEED: AskUserQuestionAnswer = {
  answers: [{ id: 'q1', selected: ['Proceed'] }],
} as unknown as AskUserQuestionAnswer

const CANCEL: AskUserQuestionAnswer = {
  answers: [{ id: 'q1', selected: ['Cancel'] }],
} as unknown as AskUserQuestionAnswer

const deferred = <T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } => {
  let resolve: (value: T) => void = () => {}
  let reject: (error: unknown) => void = () => {}
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

/** Build the one production delivery owner over a recording event seat and
 *  bind the committed-Session authority the runner installs. */
function createDelivery(initialSessionId: string | undefined = 'session-1'): {
  seat: EventSeat
  delivery: ReturnType<typeof createSplitClientInteractionDelivery>
  setSessionId(sessionId: string | undefined): void
  notifyCommittedSession(): void
  setGeneration(id: number | undefined): void
} {
  const seat = new EventSeat()
  let generation: { readonly id: number } | undefined = { id: 1 }
  const generationListeners = new Set<() => void>()
  const delivery = createSplitClientInteractionDelivery({
    remote: seat as unknown as SplitClientInteractionEventsSource,
    sessions: new SessionSeat(),
    generation: {
      getSnapshot: () => generation,
      subscribe: (listener) => {
        generationListeners.add(listener)
        return () => { generationListeners.delete(listener) }
      },
    },
  })
  let currentSessionId: string | undefined = initialSessionId
  const listeners = new Set<() => void>()
  delivery.bindCommittedSession(
    () => currentSessionId,
    (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  )
  return {
    seat,
    delivery,
    setSessionId: (sessionId: string | undefined) => { currentSessionId = sessionId },
    notifyCommittedSession: () => { for (const listener of [...listeners]) listener() },
    setGeneration: (id) => {
      generation = id === undefined ? undefined : { id }
      for (const listener of [...generationListeners]) listener()
    },
  }
}

test('a request that arrives before any surface attaches waits, then answers through the attached revision', async () => {
  const { seat, delivery } = createDelivery()
  let nextCalls = 0
  const result = seat.emitQuestion({ questions: QUESTIONS, wait: { callId: 'call-1' } }, async () => {
    nextCalls += 1
    return PROCEED
  })
  await tick()
  assert.equal(nextCalls, 0, 'an unattached delivery must never delegate the official request')
  delivery.attachSurface(1, {
    onQuestion: async request => {
      assert.equal(request.sessionId, 'session-1')
      assert.equal(request.callId, 'call-1')
      assert.equal(request.timed, false)
      return CANCEL
    },
    onApproval: () => 'rejected',
  })
  assert.deepEqual(await result, CANCEL)
  assert.equal(nextCalls, 0)
  delivery.dispose()
})

test('an aborted request lifetime settles without delegating or leaking a pending task', async () => {
  const { seat, delivery } = createDelivery()
  const controller = new AbortController()
  let nextCalls = 0
  const result = seat.emitQuestion(
    { questions: QUESTIONS, wait: { callId: 'call-2' }, signal: controller.signal },
    async () => { nextCalls += 1; return PROCEED },
  )
  controller.abort(new Error('host cancelled the question'))
  await assert.rejects(result, /host cancelled the question/u)
  assert.equal(nextCalls, 0, 'an aborted request must not delegate to the Host fallback')
  delivery.dispose()
})

test('an uncooperative provider is released by the official request abort', async () => {
  const { seat, delivery } = createDelivery()
  const controller = new AbortController()
  const result = seat.emitQuestion(
    { questions: QUESTIONS, wait: { callId: 'call-abort-provider' }, signal: controller.signal },
    async () => PROCEED,
  )
  delivery.attachSurface(1, {
    onQuestion: async () => await new Promise<never>(() => {}),
    onApproval: () => 'rejected',
  })
  await tick()
  controller.abort(new Error('host lifetime ended'))
  await assert.rejects(result, /host lifetime ended/u)
  delivery.dispose()
})

test('one root listener pair delivers independent Question and Approval invocations across surface replacement', async () => {
  const { seat, delivery } = createDelivery()
  const question = deferred<AskUserQuestionAnswer>()
  const approval = deferred<unknown>()
  let nextCalls = 0
  const detach = delivery.attachSurface(1, {
    onQuestion: () => question.promise,
    onApproval: () => approval.promise,
  })
  const q = seat.emitQuestion({ questions: QUESTIONS, wait: { callId: 'q-live' } }, async () => {
    nextCalls += 1
    return PROCEED
  })
  const a = Promise.resolve(seat.emitApproval({ toolName: 'bash', callId: 'a-live' }, async () => {
    nextCalls += 1
    return 'next'
  }))
  await tick()
  assert.deepEqual(delivery.currentEligibleRequests().map(token => token.kind), ['question', 'approval'])
  detach()
  const replacement = deferred<unknown>()
  let questionCalls = 0
  let approvalCalls = 0
  delivery.attachSurface(2, {
    onQuestion: async request => {
      questionCalls += 1
      assert.equal(request.sessionId, 'session-1')
      assert.equal(request.callId, 'q-live')
      return CANCEL
    },
    onApproval: request => {
      approvalCalls += 1
      assert.equal(request.sessionId, 'session-1')
      assert.equal(request.callId, 'a-live')
      return replacement.promise
    },
  })
  question.resolve(PROCEED)
  approval.resolve('allowed-once')
  assert.deepEqual(await q, CANCEL, 'only the current revision answers')
  assert.deepEqual(delivery.currentEligibleRequests().map(token => token.kind), ['approval'])
  replacement.resolve('rejected')
  assert.equal(await a, 'rejected', 'the stale approval never wins')
  assert.equal(questionCalls, 1)
  assert.equal(approvalCalls, 1)
  assert.equal(nextCalls, 0)
  assert.deepEqual(delivery.currentEligibleRequests(), [])
  assert.equal(seat.questionListeners.length, 1)
  assert.equal(seat.approvalListeners.length, 1)
  delivery.dispose()
  assert.deepEqual(seat.offCalls, ['user-questions/request', 'approval/request'])
})

test('an unbound delivery keeps the legacy immediate forward (TSP split)', async () => {
  const seat = new EventSeat()
  const delivery = createSplitClientInteractionDelivery({
    remote: seat as unknown as SplitClientInteractionEventsSource,
    sessions: new SessionSeat(),
    generation: { getSnapshot: () => ({ id: 1 }), subscribe: () => () => {} },
  })
  // No committed-Session authority is installed: this is the TSP split path,
  // whose native modal seat keeps its own admission. The root must forward
  // immediately (pre-G567 behavior), not hold the request.
  let providerCalls = 0
  delivery.attachSurface(1, {
    onQuestion: async () => { providerCalls += 1; return PROCEED },
    onApproval: () => 'rejected',
  })
  assert.deepEqual(await seat.emitQuestion({ questions: QUESTIONS, wait: { callId: 'legacy' } }, async () => CANCEL), PROCEED)
  assert.equal(providerCalls, 1)
  delivery.dispose()
})

test('a request whose owner has no Session takes the official fail-closed next path', async () => {
  const seat = new EventSeat()
  const delivery = createSplitClientInteractionDelivery({
    remote: seat as unknown as SplitClientInteractionEventsSource,
    sessions: { scopeOf: () => undefined },
    generation: { getSnapshot: () => ({ id: 1 }), subscribe: () => () => {} },
  })
  let nextCalls = 0
  const result = await seat.emitQuestion({ questions: QUESTIONS }, async () => {
    nextCalls += 1
    return PROCEED
  })
  assert.deepEqual(result, PROCEED)
  assert.equal(nextCalls, 1)
  delivery.dispose()
})

test('Question and Approval remain owned by their committed Session across a navigation hold', async () => {
  const { seat, delivery, setSessionId, notifyCommittedSession } = createDelivery('session-Y')
  const question = deferred<AskUserQuestionAnswer>()
  const approval = deferred<unknown>()
  let nextCalls = 0
  let qCalls = 0
  let aCalls = 0
  const q = seat.emitQuestion({ questions: QUESTIONS, wait: { callId: 'call-hold-q' } }, async () => {
    nextCalls += 1
    return PROCEED
  })
  const a = Promise.resolve(seat.emitApproval({ toolName: 'bash', callId: 'call-hold-a' }, async () => {
    nextCalls += 1
    return 'next'
  }))
  delivery.attachSurface(1, {
    onQuestion: request => {
      assert.equal(request.callId, 'call-hold-q')
      qCalls += 1
      return qCalls === 1 ? question.promise : Promise.resolve(CANCEL)
    },
    onApproval: request => {
      assert.equal(request.callId, 'call-hold-a')
      aCalls += 1
      return aCalls === 1 ? approval.promise : 'allowed-once'
    },
  })
  await tick()
  assert.deepEqual([qCalls, aCalls], [0, 0], 'Y cannot present X requests')
  assert.deepEqual(delivery.currentEligibleRequests(), [
    { sessionId: 'session-1', kind: 'question', live: true },
    { sessionId: 'session-1', kind: 'approval', live: true },
  ])
  setSessionId('session-1')
  notifyCommittedSession()
  await tick()
  assert.deepEqual([qCalls, aCalls], [1, 1])
  const hold = delivery.beginNavigationHold()
  question.reject(new Error('question flow cancelled'))
  approval.resolve('cancelled')
  await tick()
  assert.deepEqual([qCalls, aCalls], [1, 1], 'local cancellation cannot settle or re-present while held')
  setSessionId('session-Y')
  notifyCommittedSession()
  hold.release()
  await tick()
  assert.deepEqual([qCalls, aCalls], [1, 1], 'requests stay suspended while Y is committed')
  assert.equal(delivery.currentEligibleRequests().length, 2)
  setSessionId('session-1')
  notifyCommittedSession()
  assert.deepEqual(await q, CANCEL)
  assert.equal(await a, 'allowed-once')
  assert.deepEqual([qCalls, aCalls], [2, 2])
  assert.equal(nextCalls, 0)
  assert.deepEqual(delivery.currentEligibleRequests(), [])
  delivery.dispose()
})

test('a hold released before the withdrawn attempt settles still cannot forward its local cancellation', async () => {
  const { seat, delivery } = createDelivery()
  let providerCalls = 0
  const first = deferred<AskUserQuestionAnswer>()
  const result = seat.emitQuestion({ questions: QUESTIONS, wait: { callId: 'call-hold-early' } }, async () => PROCEED)
  delivery.attachSurface(1, {
    onQuestion: async () => { providerCalls += 1; return providerCalls === 1 ? first.promise : CANCEL },
    onApproval: () => 'rejected',
  })
  await tick()
  const hold = delivery.beginNavigationHold()
  hold.release()
  // The withdrawn local promise settles only AFTER the release: the epoch must
  // still classify it as stale (a release never makes an old attempt current).
  first.reject(new Error('question flow cancelled'))
  assert.deepEqual(await result, CANCEL)
  assert.equal(providerCalls, 2, 'the root re-offers the request after the stale cancellation')
  delivery.dispose()
})

test('Abort during a navigation hold terminates the wait without a second presentation', async () => {
  const { seat, delivery } = createDelivery()
  const controller = new AbortController()
  const first = deferred<AskUserQuestionAnswer>()
  let providerCalls = 0
  const result = seat.emitQuestion(
    { questions: QUESTIONS, wait: { callId: 'call-hold-abort' }, signal: controller.signal },
    async () => PROCEED,
  )
  delivery.attachSurface(1, {
    onQuestion: async () => { providerCalls += 1; return first.promise },
    onApproval: () => 'rejected',
  })
  await tick()
  const hold = delivery.beginNavigationHold()
  controller.abort(new Error('host withdrew the question during navigation'))
  await assert.rejects(result, /host withdrew the question during navigation/u)
  first.reject(new Error('question flow cancelled'))
  hold.release()
  await tick()
  await tick()
  assert.equal(providerCalls, 1, 'an aborted request must never be re-presented')
  delivery.dispose()
  assert.deepEqual(seat.offCalls, ['user-questions/request', 'approval/request'])
})

test('provider results racing official abort never escape either invocation', async () => {
  const { seat, delivery } = createDelivery()
  const qLifetime = new AbortController()
  const aLifetime = new AbortController()
  const question = deferred<AskUserQuestionAnswer>()
  const approval = deferred<unknown>()
  let qCalls = 0
  let aCalls = 0
  let nextCalls = 0
  delivery.attachSurface(1, {
    onQuestion: () => { qCalls += 1; return question.promise },
    onApproval: () => { aCalls += 1; return approval.promise },
  })
  const q = seat.emitQuestion({ questions: QUESTIONS, wait: { callId: 'call-race-q' }, signal: qLifetime.signal }, async () => {
    nextCalls += 1
    return PROCEED
  })
  const a = Promise.resolve(seat.emitApproval({ toolName: 'bash', callId: 'call-race-a', signal: aLifetime.signal }, async () => {
    nextCalls += 1
    return 'next'
  }))
  const qRejected = assert.rejects(q, /question was withdrawn/u)
  const aRejected = assert.rejects(a, /approval was withdrawn/u)
  await tick()
  assert.deepEqual([qCalls, aCalls], [1, 1])
  question.resolve(PROCEED)
  approval.resolve('allowed-once')
  qLifetime.abort(new Error('question was withdrawn by the Host'))
  aLifetime.abort(new Error('approval was withdrawn by the Host'))
  await Promise.all([qRejected, aRejected])
  assert.equal(nextCalls, 0)
  assert.deepEqual(delivery.currentEligibleRequests(), [])
  delivery.dispose()
})

test('the eligibility read view notifies on add and remove but never answers', async () => {
  const { seat, delivery } = createDelivery()
  const events: string[] = []
  const unsubscribe = delivery.subscribeEligibility(() => {
    const current = delivery.currentEligibleRequests().map(entry => `${entry.kind}:${entry.sessionId}`)
    events.push(current.join(','))
  })
  let providerCalls = 0
  const result = seat.emitQuestion({ questions: QUESTIONS, wait: { callId: 'call-eligible' } }, async () => PROCEED)
  delivery.attachSurface(1, {
    onQuestion: async () => { providerCalls += 1; return PROCEED },
    onApproval: () => 'rejected',
  })
  assert.deepEqual(await result, PROCEED)
  assert.equal(providerCalls, 1)
  assert.equal(events.length, 2, 'one notification when the invocation starts, one when it settles')
  assert.equal(events[0], 'question:session-1')
  assert.equal(events[1], '')
  unsubscribe()
  delivery.dispose()
})

test('root disposal withholds both active invocations and admission wait until official lifetime ends', async () => {
  const { seat, delivery } = createDelivery()
  const qLifetime = new AbortController()
  const waitingLifetime = new AbortController()
  let nextCalls = 0
  let presented = 0
  let settled = 0
  const detach = delivery.attachSurface(1, {
    onQuestion: async () => { presented += 1; return await new Promise<never>(() => {}) },
    onApproval: async () => { presented += 1; return await new Promise<never>(() => {}) },
  })
  const q = seat.emitQuestion({ questions: QUESTIONS, wait: { callId: 'q-active' }, signal: qLifetime.signal }, async () => {
    nextCalls += 1
    return PROCEED
  })
  const a = Promise.resolve(seat.emitApproval({ toolName: 'bash', callId: 'a-active' }, async () => {
    nextCalls += 1
    return 'next'
  }))
  for (const result of [q, a]) void result.then(() => { settled += 1 }, () => { settled += 1 })
  await tick()
  assert.equal(presented, 2)
  detach()
  const waiting = seat.emitQuestion({ questions: QUESTIONS, wait: { callId: 'q-waiting' }, signal: waitingLifetime.signal }, async () => {
    nextCalls += 1
    return PROCEED
  })
  void waiting.then(() => { settled += 1 }, () => { settled += 1 })
  const qRejected = assert.rejects(q, /official active lifetime ended/u)
  const waitingRejected = assert.rejects(waiting, /official waiting lifetime ended/u)
  await tick()
  assert.equal(presented, 2)
  delivery.dispose()
  await tick()
  assert.equal(settled, 0, 'local teardown must never answer the official invocation')
  qLifetime.abort(new Error('official active lifetime ended'))
  waitingLifetime.abort(new Error('official waiting lifetime ended'))
  await Promise.all([qRejected, waitingRejected])
  await tick()
  assert.equal(settled, 2, 'only requests with an ended official lifetime settle')
  assert.equal(nextCalls, 0)
  assert.deepEqual(seat.offCalls, ['user-questions/request', 'approval/request'])
})

test('request abort and generation loss retire eligibility synchronously without changing invocation settlement', async () => {
  const { seat, delivery, setGeneration } = createDelivery()
  const controller = new AbortController()
  const held = deferred<AskUserQuestionAnswer>()
  delivery.attachSurface(1, {
    onQuestion: async () => await held.promise,
    onApproval: () => 'rejected',
  })
  const result = seat.emitQuestion({ questions: QUESTIONS, wait: { callId: 'q-generation' }, signal: controller.signal }, async () => CANCEL)
  result.catch(() => {})
  await tick()
  assert.equal(delivery.currentEligibleRequests().length, 1)
  setGeneration(undefined)
  assert.deepEqual(delivery.currentEligibleRequests(), [], 'generation loss retires the token before the invocation finally')
  setGeneration(2)
  assert.deepEqual(delivery.currentEligibleRequests(), [])
  controller.abort(new Error('request aborted'))
  await assert.rejects(result, /request aborted/u)
  delivery.dispose()
})

test('only a non-empty wholly plan-review invocation carries the narrow subtype', async () => {
  const { seat, delivery } = createDelivery()
  const held = deferred<AskUserQuestionAnswer>()
  delivery.attachSurface(1, {
    onQuestion: async () => await held.promise,
    onApproval: () => 'rejected',
  })
  const result = seat.emitQuestion({
    questions: [
      { id: 'q1', question: 'Plan?', intent: { kind: 'plan-review' } },
      { id: 'q2', question: 'Also plan?', intent: { kind: 'plan-review' } },
    ],
    wait: { callId: 'q-plan' },
  }, async () => CANCEL)
  result.catch(() => {})
  await tick()
  assert.equal(delivery.currentEligibleRequests()[0]?.subtype, 'plan-review')
  held.resolve(PROCEED)
  await result
  delivery.dispose()
})

test('a committed human answer survives a hold that races the latch (C2a)', async () => {
  const { seat, delivery } = createDelivery()
  delivery.bindArchiveEligibility(() => 'current')
  delivery.attachSurface(1, {
    onQuestion: async (request) => {
      const commit = request.commit
      assert.ok(commit !== undefined, 'the live Remote request carries the commit admission')
      assert.equal(commit.commit(), true)
      assert.equal(commit.commit(), false, 'the invocation-local disposition latches once')
      // A synchronous reentrant hold AFTER the latch: the old presentation
      // epoch would drop the already-committed human result.
      const hold = delivery.beginNavigationHold()
      hold.release()
      return PROCEED
    },
    onApproval: () => 'rejected',
  })
  const result = await seat.emitQuestion({ questions: QUESTIONS, wait: { callId: 'call-1' } }, async () => CANCEL)
  assert.deepEqual(result, PROCEED, 'the committed result is forwarded even though the epoch moved')
  delivery.dispose()
})

test('an uncommitted attempt racing a hold is re-presented and never forwarded (C2r)', async () => {
  const { seat, delivery } = createDelivery()
  let attempts = 0
  delivery.attachSurface(1, {
    onQuestion: async (request) => {
      attempts += 1
      if (attempts === 1) {
        const hold = delivery.beginNavigationHold()
        hold.release()
        return CANCEL
      }
      assert.equal(request.commit?.commit(), true, 'the replacement attempt commits')
      return PROCEED
    },
    onApproval: () => 'rejected',
  })
  const result = await seat.emitQuestion({ questions: QUESTIONS, wait: { callId: 'call-2' } }, async () => CANCEL)
  assert.deepEqual(result, PROCEED)
  assert.equal(attempts, 2, 'the stale uncommitted attempt is dropped and re-presented')
  delivery.dispose()
})

test('the commit admission reads the LIVE archive fact and refuses an archived Session', async () => {
  const { seat, delivery } = createDelivery()
  let archive: 'current' | 'archived' = 'current'
  delivery.bindArchiveEligibility(() => archive)
  delivery.attachSurface(1, {
    onQuestion: async (request) => {
      // The form was admitted while current; the archive lands before the
      // human commit latch, so ONLY the commit gate can refuse it.
      archive = 'archived'
      assert.equal(request.commit?.commit(), false, 'an archived Session never latches a human answer')
      return CANCEL
    },
    onApproval: () => 'rejected',
  })
  const result = await seat.emitQuestion({ questions: QUESTIONS, wait: { callId: 'call-3' } }, async () => PROCEED)
  assert.deepEqual(result, CANCEL)
  delivery.dispose()
})

test('a committed human answer never escapes after its official generation is replaced', async () => {
  const { seat, delivery, setGeneration } = createDelivery()
  const lifetime = new AbortController()
  const answer = deferred<AskUserQuestionAnswer>()
  delivery.attachSurface(1, {
    onQuestion: async (request) => {
      assert.equal(request.commit?.commit(), true, 'the human latch is admitted on the original generation')
      return answer.promise
    },
    onApproval: () => 'rejected',
  })
  const pending = seat.emitQuestion(
    { questions: QUESTIONS, wait: { callId: 'call-generation' }, signal: lifetime.signal },
    async () => PROCEED,
  )
  let settled = false
  void pending.then(() => { settled = true }, () => { settled = true })
  await tick()
  // The display eligibility may be pruned, but the admitted responsibility
  // must NOT leave the ledger at that point.
  setGeneration(2)
  answer.resolve(PROCEED)
  await tick()
  await tick()
  assert.equal(settled, false, 'the stale local answer is never forwarded')
  lifetime.abort(new Error('the official invocation ended with the replaced generation'))
  await assert.rejects(pending, /replaced generation/u,
    'the official termination is the truthful settlement of the withheld invocation')
  await tick()
  delivery.dispose()
})

test('admitSession delegates non-target requests to next before eligibility or admission wait', async () => {
  const seat = new EventSeat()
  const delivery = createSplitClientInteractionDelivery({
    remote: seat as unknown as SplitClientInteractionEventsSource,
    sessions: { scopeOf: () => 'parent-session' },
    generation: { getSnapshot: () => ({ id: 1 }), subscribe: () => () => {} },
    admitSession: sessionId => sessionId === 'child-session',
  })
  const eligibilityChanges: number[] = []
  delivery.subscribeEligibility(() => { eligibilityChanges.push(1) })
  let questionNext = 0
  let approvalNext = 0
  const question = await seat.emitQuestion({ questions: QUESTIONS, wait: { callId: 'parent-q' } }, async () => {
    questionNext += 1
    return CANCEL
  })
  assert.deepEqual(question, CANCEL)
  const approval = await seat.emitApproval({ toolName: 'bash', callId: 'parent-a' }, () => {
    approvalNext += 1
    return 'parent-next'
  })
  assert.equal(approval, 'parent-next')
  assert.equal(questionNext, 1)
  assert.equal(approvalNext, 1)
  assert.deepEqual(eligibilityChanges, [], 'a delegated request never enters the local eligibility view')
  assert.deepEqual(delivery.currentEligibleRequests(), [])
  delivery.dispose()
})

test('admitSession admits the locked target and holds it until its surface is attached', async () => {
  const seat = new EventSeat()
  const generation = { id: 1 }
  const delivery = createSplitClientInteractionDelivery({
    remote: seat as unknown as SplitClientInteractionEventsSource,
    sessions: { scopeOf: () => 'child-session' },
    generation: { getSnapshot: () => generation, subscribe: () => () => {} },
    admitSession: sessionId => sessionId === 'child-session',
  })
  delivery.bindCommittedSession(() => 'child-session', () => () => {})
  let providerCalls = 0
  let nextCalls = 0
  const question = seat.emitQuestion({ questions: QUESTIONS, wait: { callId: 'child-q' } }, async () => {
    nextCalls += 1
    return CANCEL
  })
  await tick()
  assert.deepEqual(delivery.currentEligibleRequests().map(token => [token.sessionId, token.kind]), [
    ['child-session', 'question'],
  ])
  assert.equal(nextCalls, 0)
  delivery.attachSurface(1, {
    onQuestion: async request => {
      providerCalls += 1
      assert.equal(request.sessionId, 'child-session')
      return PROCEED
    },
    onApproval: () => 'rejected',
  })
  assert.deepEqual(await question, PROCEED)
  assert.equal(providerCalls, 1)
  assert.equal(nextCalls, 0)
  const approval = await seat.emitApproval({ toolName: 'bash', callId: 'child-a' }, async () => {
    nextCalls += 1
    return 'next'
  })
  assert.equal(approval, 'rejected')
  assert.equal(nextCalls, 0)
  delivery.dispose()
})

test('a readonly companion admitSession always delegates the target to next', async () => {
  const seat = new EventSeat()
  const delivery = createSplitClientInteractionDelivery({
    remote: seat as unknown as SplitClientInteractionEventsSource,
    sessions: { scopeOf: () => 'child-session' },
    generation: { getSnapshot: () => ({ id: 1 }), subscribe: () => () => {} },
    admitSession: () => false,
  })
  let nextCalls = 0
  const approval = await seat.emitApproval({ toolName: 'bash', callId: 'child-a' }, () => {
    nextCalls += 1
    return 'next'
  })
  assert.equal(approval, 'next')
  assert.equal(nextCalls, 1)
  assert.deepEqual(delivery.currentEligibleRequests(), [])
  delivery.dispose()
})
