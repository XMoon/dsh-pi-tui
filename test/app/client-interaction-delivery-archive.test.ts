import assert from 'node:assert/strict'
import test from 'node:test'
import { createSplitClientInteractionDelivery } from '../../src/app/remote-process/client-interaction-delivery.ts'

/** One event-loop turn: the delivery's admission continuation runs on the
 *  microtask queue, so the following macrotask observes its terminal state. */
const turn = (): Promise<void> => new Promise(resolve => { setImmediate(resolve) })

test('an archived Session clears the subject; Unarchive alone waits for an explicit reopen', async () => {
  let archive: 'current' | 'archived' | 'unknown' = 'archived'
  let questionListener: ((request: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const delivery = createSplitClientInteractionDelivery({
    remote: {
      $on(event: string, listener: never) {
        if (event === 'user-questions/request') questionListener = listener
        return () => {}
      },
    } as never,
    sessions: { scopeOf: () => 's1' },
    generation: { getSnapshot: () => 1 as never, subscribe: () => () => {} },
    archiveEligibility: () => archive,
  })
  let presented = 0
  let committed: string | undefined = 's1'
  let notifyCommitted: (() => void) | undefined
  delivery.bindCommittedSession(() => committed, (listener) => {
    notifyCommitted = listener
    return () => {}
  })
  delivery.attachSurface(1, {
    onQuestion: async () => {
      presented += 1
      return { answers: [{ id: 'q1', selected: ['Proceed'] }] }
    },
    onApproval: async () => 'cancelled',
  })
  const lifetime = new AbortController()
  const pending = questionListener!({
    sessionId: 's1', callId: 'c1', timed: false,
    questions: [{ id: 'q1', question: 'Proceed?', options: [{ label: 'Proceed' }] }],
    signal: lifetime.signal,
  }, async () => ({ answers: [] }))
  // The official invocation is held in the delivery ledger: no answer has been
  // fabricated, and the provider has not been presented.
  assert.equal(delivery.currentEligibleRequests().length, 1, 'the forwarded invocation is held')
  await turn()
  assert.equal(presented, 0, 'an archived Session never presents a forwarded form')

  // The ordinary live->none publication clears the committed subject.
  committed = undefined
  notifyCommitted?.()
  await turn()
  assert.equal(delivery.currentEligibleRequests().length, 1, 'the cleared subject keeps the invocation held')
  assert.equal(presented, 0, 'the cleared subject keeps the request un-presented')

  // Unarchive alone is a fact change, not a re-open: with no committed
  // subject it must not re-present the held request.
  archive = 'current'
  delivery.bindArchiveEligibility(() => archive)
  await turn()
  assert.equal(delivery.currentEligibleRequests().length, 1, 'the unarchived fact alone does not settle the request')
  assert.equal(presented, 0, 'Unarchive alone never re-presents without an explicit reopen')

  // The user explicitly re-opens the same exact Session: the provider settles
  // the held invocation, which is the real presentation checkpoint.
  committed = 's1'
  notifyCommitted?.()
  const result = await pending as { answers: readonly unknown[] }
  assert.equal(presented, 1, 'the explicit reopen admits the held forwarded Question')
  assert.equal(result.answers.length, 1, 'the real provider answer is forwarded after admission')
  lifetime.abort()
  delivery.dispose()
})

test('a pre-provider archive revoke re-enters the wait instead of presenting a stale form', async () => {
  let archive: 'current' | 'archived' | 'unknown' = 'current'
  let questionListener: ((request: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const delivery = createSplitClientInteractionDelivery({
    remote: {
      $on(event: string, listener: never) {
        if (event === 'user-questions/request') questionListener = listener
        return () => {}
      },
    } as never,
    sessions: { scopeOf: () => 's1' },
    generation: { getSnapshot: () => 1 as never, subscribe: () => () => {} },
    archiveEligibility: () => archive,
  })
  let presented = 0
  delivery.bindCommittedSession(() => 's1', () => () => {})
  delivery.attachSurface(1, {
    onQuestion: async () => {
      presented += 1
      return { answers: [{ id: 'q1', selected: ['Proceed'] }] }
    },
    onApproval: async () => 'cancelled',
  })
  const lifetime = new AbortController()
  const pending = questionListener!({
    sessionId: 's1', callId: 'c1', timed: false,
    questions: [{ id: 'q1', question: 'Proceed?', options: [{ label: 'Proceed' }] }],
    signal: lifetime.signal,
  }, async () => ({ answers: [] }))
  // The listener has reached its admission await; revoke BEFORE the provider
  // continuation. The pre-provider cut must re-enter the wait, not present.
  archive = 'archived'
  delivery.bindArchiveEligibility(() => archive)
  await turn()
  assert.equal(presented, 0, 'the newer archive fact wins before the provider entry')
  assert.equal(delivery.currentEligibleRequests().length, 1, 'the invocation stays held, not answered')

  archive = 'current'
  delivery.bindArchiveEligibility(() => archive)
  const result = await pending as { answers: readonly unknown[] }
  assert.equal(presented, 1, 'the legitimate current fact presents exactly once')
  assert.equal(result.answers.length, 1, 'the real provider result is forwarded once')
  lifetime.abort()
  delivery.dispose()
})

test('an unknown archive fact keeps a late forwarded Question un-presented', async () => {
  let archive: 'current' | 'archived' | 'unknown' = 'unknown'
  let questionListener: ((request: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const delivery = createSplitClientInteractionDelivery({
    remote: {
      $on(event: string, listener: never) {
        if (event === 'user-questions/request') questionListener = listener
        return () => {}
      },
    } as never,
    sessions: { scopeOf: () => 's1' },
    generation: { getSnapshot: () => 1 as never, subscribe: () => () => {} },
    archiveEligibility: () => archive,
  })
  let presented = 0
  delivery.bindCommittedSession(() => 's1', () => () => {})
  delivery.attachSurface(1, {
    onQuestion: async () => { presented += 1; return { answers: [] } },
    onApproval: async () => 'cancelled',
  })
  const lifetime = new AbortController()
  const pending = questionListener!({
    sessionId: 's1', callId: 'c1', timed: false,
    questions: [{ id: 'q1', question: 'Proceed?', options: [{ label: 'Proceed' }] }],
    signal: lifetime.signal,
  }, async () => ({ answers: [] }))
  assert.equal(delivery.currentEligibleRequests().length, 1, 'the unknown fact holds the invocation')
  await turn()
  assert.equal(presented, 0, 'unknown is not an admissible presentation fact')
  archive = 'current'
  delivery.bindArchiveEligibility(() => archive)
  await pending
  assert.equal(presented, 1, 'a proven-current revision presents the held Question')
  lifetime.abort()
  delivery.dispose()
})
