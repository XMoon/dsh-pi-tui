import assert from 'node:assert/strict'
import test from 'node:test'
import { createSplitClientInteractionDelivery } from '../../src/app/remote-process/client-interaction-delivery.ts'

const tick = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 5) })
const until = async (predicate: () => boolean, label: string): Promise<void> => {
  for (let step = 0; step < 200; step += 1) {
    if (predicate()) return
    await tick()
  }
  assert.fail(label)
}

test('an archived/unknown Session never presents a late forwarded Question until Unarchive wakes it', async () => {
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
  delivery.bindCommittedSession(() => 's1', () => () => {})
  delivery.attachSurface(1, {
    onQuestion: async () => {
      presented += 1
      return { answers: [{ id: 'q1', selected: ['Proceed'] }] }
    },
    onApproval: async () => 'cancelled',
  })
  const lifetime = new AbortController()
  const request = {
    sessionId: 's1', callId: 'c1', timed: false,
    questions: [{ id: 'q1', question: 'Proceed?', options: [{ label: 'Proceed' }] }],
    signal: lifetime.signal,
  }
  const pending = questionListener!(request, async () => ({ answers: [] }))
  await tick()
  await tick()
  assert.equal(presented, 0, 'an archived Session never presents a forwarded form')

  archive = 'current'
  // The production archive revision rebinds the SAME live read and wakes the
  // held admission; no answer is fabricated by the wake.
  delivery.bindArchiveEligibility(() => archive)
  await until(() => presented === 1, 'Unarchive must present the held forwarded Question')
  const result = await pending as { answers: readonly unknown[] }
  assert.equal(result.answers.length, 1, 'the real provider answer is forwarded after admission')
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
  await tick()
  assert.equal(presented, 0, 'unknown is not an admissible presentation fact')
  archive = 'current'
  delivery.bindArchiveEligibility(() => archive)
  await until(() => presented === 1, 'a proven-current revision presents the held Question')
  await pending
  lifetime.abort()
  delivery.dispose()
})

test('the held official invocation settlement is observable: its entry leaves and the hold can release', async () => {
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
    archiveEligibility: () => 'current',
  })
  let presented = 0
  delivery.bindCommittedSession(() => 's1', () => () => {})
  delivery.attachSurface(1, {
    onQuestion: () => {
      presented += 1
      // The official request never answers locally: only its lifetime ends.
      return new Promise(() => {})
    },
    onApproval: async () => 'cancelled',
  })
  const lifetime = new AbortController()
  void questionListener!({
    sessionId: 's1', callId: 'c1', timed: false,
    questions: [{ id: 'q1', question: 'Proceed?', options: [{ label: 'Proceed' }] }],
    signal: lifetime.signal,
  }, async () => ({ answers: [] })).catch(() => {})
  await until(() => presented === 1, 'the current Session presents the form')
  const hold = delivery.beginNavigationHold()
  let released = false
  delivery.subscribeEligibility(() => {
    if (delivery.currentEligibleRequests().length > 0) return
    hold.release()
    released = true
  })
  assert.equal(delivery.currentEligibleRequests().length, 1, 'the held invocation is live before its lifetime ends')
  lifetime.abort()
  await until(() => released, 'the official settlement removes the entry and releases the hold')
  assert.equal(delivery.currentEligibleRequests().length, 0)
  delivery.dispose()
})
