import assert from 'node:assert/strict'
import { test } from 'vitest'
import { SessionTransitionGate } from '../../src/app/session/transition-gate.ts'

test('queued navigation is pending before entry, serializes and recovers after a failed predecessor', async () => {
  const gate = new SessionTransitionGate()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const order: string[] = []
  const first = gate.run(async () => {
    order.push('first')
    entered.resolve()
    await release.promise
    throw new Error('first failed')
  })
  assert.equal(gate.pending, true)
  assert.equal(gate.busy, false)
  const enteredSecond = Promise.withResolvers<void>()
  const releaseSecond = Promise.withResolvers<void>()
  const second = gate.run(async () => {
    order.push('second')
    enteredSecond.resolve()
    await releaseSecond.promise
    return 'committed'
  })
  let settled = false
  const waiting = gate.whenSettled().then(() => { settled = true })
  const failed = assert.rejects(first, /first failed/)
  try {
    await entered.promise
    assert.equal(gate.busy, true)
    assert.deepEqual(order, ['first'])
    assert.equal(settled, false)
    release.resolve()
    await failed
    await enteredSecond.promise
    assert.equal(settled, false)
    assert.equal(gate.pending, true)
  } finally {
    release.resolve()
    releaseSecond.resolve()
    await Promise.allSettled([failed, second, waiting])
  }
  await failed
  assert.equal(await second, 'committed')
  await waiting
  assert.equal(settled, true)
  assert.deepEqual(order, ['first', 'second'])
  assert.equal(gate.pending, false)
  assert.equal(gate.busy, false)
})

test('a reentrant task is refused, while a detached notification joins the FIFO after publication', async () => {
  const gate = new SessionTransitionGate()
  const order: string[] = []
  let external: Promise<void> | undefined
  await gate.run(async () => {
    await new Promise<void>(resolve => queueMicrotask(resolve))
    assert.throws(() => gate.run(() => {}), /re-entered/)
    external = gate.runOutside(() => gate.run(() => { order.push('external') }))
    order.push('published')
  })
  await external
  assert.deepEqual(order, ['published', 'external'])
})

test('a preflight intent keeps the settled observation open without owning the FIFO or another intent’s recalls', async () => {
  const gate = new SessionTransitionGate()
  const releaseA = gate.beginIntent()
  assert.equal(gate.pending, true)
  assert.equal(gate.busy, false)
  assert.equal(gate.canSettleIntentRecalls(), true)
  const releaseB = gate.beginIntent()
  assert.equal(gate.canSettleIntentRecalls(), false)
  const entered = Promise.withResolvers<void>()
  const releaseTask = Promise.withResolvers<void>()
  let settled = false
  const waiting = gate.whenSettled().then(() => { settled = true })
  const task = gate.run(async () => { entered.resolve(); await releaseTask.promise })
  try {
    await entered.promise
    releaseB()
    assert.equal(gate.canSettleIntentRecalls(), false)
    assert.equal(settled, false)
    releaseTask.resolve()
    await task
    assert.equal(gate.canSettleIntentRecalls(), true)
    assert.equal(settled, false)
    assert.equal(gate.pending, true)
  } finally {
    releaseTask.resolve()
    releaseB()
    releaseA()
    await Promise.allSettled([task, waiting])
  }
  await waiting
  assert.equal(settled, true)
  assert.equal(gate.pending, false)
  assert.equal(gate.canSettleIntentRecalls(), false)
})
