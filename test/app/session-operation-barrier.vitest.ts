import assert from 'node:assert/strict'
import { test } from 'vitest'
import { SessionOperationBarrier, TransitionInProgressError } from '../../src/app/session/operation-barrier.ts'

test('navigation freezes new writes, checks admission before draining all admitted writers, then permits writes again', async () => {
  const barrier = new SessionOperationBarrier()
  const order: string[] = []
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const a = barrier.runWriter('session-a', async () => { await first.promise; order.push('first') })
  const b = barrier.runWriter('session-a', async () => { await second.promise; order.push('second') })
  const transition = barrier.runTransition(async () => { order.push('commit') }, async () => {
    assert.equal(barrier.inTransition, true)
    order.push('admission')
  })
  try {
    assert.deepEqual(order, ['admission'])
    assert.equal(barrier.activeWriters, 2)
    await assert.rejects(barrier.runWriter('session-a', async () => { assert.fail('frozen writer ran') }), TransitionInProgressError)
    second.resolve()
    await b
    assert.equal(barrier.activeWriters, 1)
    assert.deepEqual(order, ['admission', 'second'])
  } finally {
    first.resolve()
    second.resolve()
    await Promise.allSettled([a, b, transition])
  }
  await transition
  assert.deepEqual(order, ['admission', 'second', 'first', 'commit'])
  assert.equal(await barrier.runWriter('session-b', async () => 'new owner'), 'new owner')
})

test('a refused navigation admission aborts before writer drain and releases admission for a retry', async () => {
  const barrier = new SessionOperationBarrier()
  const held = Promise.withResolvers<void>()
  const writer = barrier.runWriter('session-a', () => held.promise)
  try {
    await assert.rejects(barrier.runTransition(
      async () => { assert.fail('a refused admission must never commit') },
      async () => { throw new Error('admission refused') },
    ), /admission refused/)
    assert.equal(barrier.inTransition, false)
    assert.equal(barrier.activeWriters, 1)
  } finally {
    held.resolve()
    await writer
  }
  assert.equal(await barrier.runTransition(async () => 'retry'), 'retry')
})

test('pending control does not occupy writer admission or hold a failed transition frozen', async () => {
  const barrier = new SessionOperationBarrier()
  const heldWriter = Promise.withResolvers<void>()
  const heldControl = Promise.withResolvers<void>()
  const writer = barrier.runWriter('session-a', () => heldWriter.promise)
  const transition = barrier.runTransition(async () => { throw new Error('transition failed') })
  const control = barrier.runControl(() => heldControl.promise)
  try {
    assert.equal(barrier.activeWriters, 1)
    await assert.rejects(barrier.runWriter('session-a', async () => { assert.fail('frozen writer ran') }), TransitionInProgressError)
    heldWriter.resolve()
    await writer
    await assert.rejects(transition, /transition failed/)
    assert.equal(barrier.inTransition, false)
    assert.equal(await barrier.runWriter('session-a', async () => 'recovered'), 'recovered')
  } finally {
    heldWriter.resolve()
    heldControl.resolve()
    await Promise.allSettled([writer, transition, control])
  }
})
