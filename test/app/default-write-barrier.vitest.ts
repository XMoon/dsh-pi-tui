/**
 * Unit tests for the pure `DefaultWriteBarrier` (`app/command/model-default-write-barrier.ts`)
 * — the admission barrier a fresh create uses to wait for EVERY in-flight
 * sessionless `/model` default write (including a stale older one that is still
 * re-asserting the newest committed value).
 * @module @xmoon76/dsh-pi-tui/default-write-barrier.test
 */

import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { DefaultWriteBarrier, ModelDefaultWritePendingError } from '../../src/app/command/model-default-write-barrier.ts'

test('wait awaits an OLDER write still settling after a NEWER one resolved', async () => {
  const barrier = new DefaultWriteBarrier()
  const order: string[] = []
  let releaseOld!: () => void
  const oldWrite = new Promise<void>((resolve) => { releaseOld = resolve })
  // The newer write settles first; the older one is still in flight (and would
  // re-assert the newest committed value through its own correction).
  barrier.track(Promise.resolve().then(() => { order.push('new') }))
  barrier.track(oldWrite.then(() => { order.push('old') }))
  let waited = false
  const waiting = barrier.wait().then(() => { waited = true })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(waited, false, 'the barrier must not resolve while the older write is in flight')
  releaseOld()
  await waiting
  assert.deepEqual(order, ['new', 'old'])
  assert.equal(barrier.pending, false, 'settled writes prune themselves')
})

test('wait loops while a newer write starts during the wait', async () => {
  const barrier = new DefaultWriteBarrier()
  let releaseFirst!: () => void
  const first = new Promise<void>((resolve) => { releaseFirst = resolve })
  barrier.track(first)
  const waiting = barrier.wait()
  // A newer write starts AFTER the wait's first snapshot.
  let releaseSecond!: () => void
  const second = new Promise<void>((resolve) => { releaseSecond = resolve })
  barrier.track(second)
  let done = false
  const observer = waiting.then(() => { done = true })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(done, false)
  releaseFirst()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(done, false, 'the newer write is still in flight')
  releaseSecond()
  await observer
  assert.equal(done, true)
})

test('wait resolves immediately with no in-flight writes', async () => {
  const barrier = new DefaultWriteBarrier()
  await barrier.wait(undefined, 500)
  assert.equal(barrier.pending, false)
})

for (const budget of [undefined, 10_000]) {
  test(`lifetime abort refuses a hung write with budget ${budget}`, async () => {
    const barrier = new DefaultWriteBarrier()
    barrier.track(new Promise<void>(() => {}))
    const controller = new AbortController()
    const waiting = barrier.wait(controller.signal, budget)
    controller.abort()
    await assert.rejects(waiting, /aborted while waiting/)
    assert.equal(barrier.pending, true)
    await assert.rejects(barrier.wait(controller.signal, budget), (error: unknown) =>
      !(error instanceof ModelDefaultWritePendingError))
    await assert.rejects(new DefaultWriteBarrier().wait(controller.signal, budget), /abort/i)
  })
}

test('one total deadline refuses only its waiter, including writes arriving during the wait', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  try {
    const barrier = new DefaultWriteBarrier()
    const first = Promise.withResolvers<void>()
    const second = Promise.withResolvers<void>()
    barrier.track(first.promise)
    const waiting = barrier.wait(undefined, 500)
    const refusal = assert.rejects(waiting, ModelDefaultWritePendingError)
    barrier.track(second.promise)
    await vi.advanceTimersByTimeAsync(20)
    first.resolve()
    await vi.advanceTimersByTimeAsync(479)
    assert.equal(barrier.pending, true)
    await vi.advanceTimersByTimeAsync(1)
    await refusal
    assert.equal(barrier.pending, true, 'expiry never retires the raw second write')
    const retry = assert.rejects(barrier.wait(undefined, 10), ModelDefaultWritePendingError)
    await vi.advanceTimersByTimeAsync(10)
    await retry
    assert.equal(barrier.pending, true)
    second.resolve()
    await barrier.wait(undefined, 25)
    assert.equal(barrier.pending, false)
  } finally {
    vi.useRealTimers()
  }
})

test('a write that settles before the deadline resolves the bounded wait normally', async () => {
  const barrier = new DefaultWriteBarrier()
  let release!: () => void
  barrier.track(new Promise<void>((resolve) => { release = resolve }))
  const waiting = barrier.wait(undefined, 200)
  release()
  await waiting
  assert.equal(barrier.pending, false)
})
