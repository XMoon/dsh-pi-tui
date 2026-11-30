/**
 * Unit tests for the pure `DefaultWriteBarrier` (`app/command/model-default-write-barrier.ts`)
 * — the admission barrier a fresh create uses to wait for EVERY in-flight
 * sessionless `/model` default write (including a stale older one that is still
 * re-asserting the newest committed value).
 * @module @xmoon76/dsh-pi-tui/default-write-barrier.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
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
  assert.equal(barrier.size, 0, 'settled writes prune themselves')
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
  await barrier.wait()
  assert.equal(barrier.size, 0)
})

test('wait aborts on the lifetime signal without waiting for a hung write', async () => {
  const barrier = new DefaultWriteBarrier()
  barrier.track(new Promise<void>(() => {})) // never settles
  const controller = new AbortController()
  const waiting = barrier.wait(controller.signal)
  controller.abort()
  await assert.rejects(waiting, /aborted while waiting/)
})

test('wait throws immediately when the signal is already aborted', async () => {
  const barrier = new DefaultWriteBarrier()
  barrier.track(new Promise<void>(() => {}))
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(barrier.wait(controller.signal), /abort/i)
})

test('wait throws for an already-aborted signal even with NO in-flight write', async () => {
  const barrier = new DefaultWriteBarrier()
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(barrier.wait(controller.signal), /abort/i)
})

test('the bounded wait refuses only the waiter: the raw entry and its write stay pending', async () => {
  const barrier = new DefaultWriteBarrier()
  let release!: () => void
  const write = new Promise<void>((resolve) => { release = resolve })
  barrier.track(write)
  assert.equal(barrier.pending, true, 'the raw write is really in flight')
  await assert.rejects(barrier.wait(undefined, 25), ModelDefaultWritePendingError)
  assert.equal(barrier.pending, true, 'the deadline never removes the raw write')
  assert.equal(barrier.size, 1, 'the barrier entry is retained until the write really settles')
  // A second waiter still observes the SAME pending fact (no optimistic clear).
  await assert.rejects(barrier.wait(undefined, 10), ModelDefaultWritePendingError)
  release()
  await barrier.wait(undefined, 25)
  assert.equal(barrier.pending, false)
  assert.equal(barrier.size, 0)
})

test('the bounded wait keeps ONE total budget across a newer write', async () => {
  const barrier = new DefaultWriteBarrier()
  let releaseFirst!: () => void
  const first = new Promise<void>((resolve) => { releaseFirst = resolve })
  barrier.track(first)
  // Record the timer delays the barrier actually requests. A per-write/per-loop
  // budget reset would ask for the FULL budget again after the first write
  // settled and the newer write was observed; the contract asks only for the
  // remaining part of the ONE total budget.
  const delays: number[] = []
  const original = globalThis.setTimeout
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const ms = args[1]
    if (typeof ms === 'number' && ms >= 100) delays.push(ms)
    return original(...args)
  }) as typeof setTimeout
  try {
    const waiting = barrier.wait(undefined, 500)
    // The newer write joins while the first snapshot is awaited; the first
    // write then settles, so the loop MUST observe the newer one and re-arm
    // only the remaining budget.
    barrier.track(new Promise<void>(() => {}))
    const release = original(() => { releaseFirst() }, 20)
    await assert.rejects(waiting, ModelDefaultWritePendingError)
    clearTimeout(release)
    assert.ok(delays.length >= 2, `the loop re-armed its deadline, got ${JSON.stringify(delays)}`)
    assert.ok(delays[1]! < delays[0]!, `the second wait is the REMAINING budget, not a reset: ${JSON.stringify(delays)}`)
    assert.equal(barrier.size, 1, 'the never-settling raw write stays owned after the waiter expires')
  } finally {
    globalThis.setTimeout = original
  }
})

test('a write that settles before the deadline resolves the bounded wait normally', async () => {
  const barrier = new DefaultWriteBarrier()
  let release!: () => void
  barrier.track(new Promise<void>((resolve) => { release = resolve }))
  const waiting = barrier.wait(undefined, 200)
  release()
  await waiting
  assert.equal(barrier.size, 0)
})

test('an empty bounded wait starts NO timer at all', async () => {
  const barrier = new DefaultWriteBarrier()
  const original = globalThis.setTimeout
  let timers = 0
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    timers += 1
    return original(...args)
  }) as typeof setTimeout
  try {
    await barrier.wait(undefined, 10_000)
  } finally {
    globalThis.setTimeout = original
  }
  assert.equal(timers, 0, 'an empty bounded wait never arms the production budget timer')
})

test('the lifetime abort wins over the bounded deadline', async () => {
  const barrier = new DefaultWriteBarrier()
  barrier.track(new Promise<void>(() => {}))
  const controller = new AbortController()
  const waiting = barrier.wait(controller.signal, 10_000)
  controller.abort()
  await assert.rejects(waiting, /aborted while waiting/)
  // The already-aborted caller never receives the pending-refusal wording.
  await assert.rejects(barrier.wait(controller.signal, 10_000), (error: unknown) =>
    !(error instanceof ModelDefaultWritePendingError))
})
