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
  barrier.track(new Promise<void>(() => {})) // never settles
  const started = performance.now()
  const waiting = barrier.wait(undefined, 60)
  // A newer write starts while the first snapshot is awaited: the loop must
  // not restart the budget for it.
  setTimeout(() => { barrier.track(new Promise<void>(() => {})) }, 20)
  await assert.rejects(waiting, ModelDefaultWritePendingError)
  const elapsed = performance.now() - started
  assert.ok(elapsed < 140, `the deadline is one total budget, got ${elapsed.toFixed(0)}ms`)
  assert.equal(barrier.size, 2, 'both raw writes remain owned after the waiter expires')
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

test('an empty bounded wait returns immediately without starting a timer', async () => {
  const barrier = new DefaultWriteBarrier()
  const started = performance.now()
  await barrier.wait(undefined, 10_000)
  assert.ok(performance.now() - started < 250, 'an empty wait never waits for the production budget')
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
