/**
 * Main-session Schedule badge observer: count filtering, event-driven refresh,
 * failure retention and disposed-result fencing.
 *
 * @module @xmoon76/dsh-pi-tui/session-schedule-observer.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  countActiveSchedulesBySession,
  createSessionScheduleObserver,
  type SessionScheduleObserver,
} from '../../src/app/schedule/session-observer.ts'
import type { Diag } from '../../src/runtime/process/diagnostics.ts'
import type { ScheduleCatalogEntry, SchedulePort } from '../../src/runtime/schedule-port.ts'

function entry(
  id: string,
  status: ScheduleCatalogEntry['status'],
  target: {
    readonly kind: 'session' | 'new_once' | 'new'
    readonly sessionId?: string
    readonly create?: Record<string, never>
  },
): ScheduleCatalogEntry {
  return {
    id,
    kind: 'daily',
    title: id,
    prompt: 'prompt',
    time: '09:00:00',
    timeZone: 'UTC',
    scheduledAt: '2026-01-01T09:00:00.000Z',
    involvedSessionIds: [],
    status,
    target,
  } as unknown as ScheduleCatalogEntry
}

function deferred<T>(): {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (reason?: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function diagWith(warnings: Array<{ message: string; fields: Record<string, unknown> | undefined }>): Diag {
  return {
    warn: (message: string, fields?: Record<string, unknown>) => { warnings.push({ message, fields }) },
  } as unknown as Diag
}

test('countActiveSchedulesBySession counts active existing-session targets, including bound new_once targets', () => {
  const counts = countActiveSchedulesBySession([
    entry('active-session', 'active', { kind: 'session', sessionId: 's1' }),
    entry('active-new-once', 'active', { kind: 'new_once', sessionId: 's2', create: {} }),
    entry('active-new', 'active', { kind: 'new', create: {} }),
    entry('paused-session', 'paused', { kind: 'session', sessionId: 's1' }),
    entry('ended-session', 'ended', { kind: 'session', sessionId: 's1' }),
    entry('second-session', 'active', { kind: 'session', sessionId: 's2' }),
  ])
  assert.equal(counts.get('s1'), 1)
  assert.equal(counts.get('s2'), 2)
  assert.equal(counts.has('new'), false)
})

test('onChanged refreshes the catalog and publishes the latest counts for the current session', async () => {
  const results = [
    Promise.resolve([entry('one', 'active', { kind: 'session', sessionId: 's1' })]),
    Promise.resolve([
      entry('one', 'active', { kind: 'session', sessionId: 's1' }),
      entry('two', 'active', { kind: 'session', sessionId: 's2' }),
    ]),
  ]
  let reads = 0
  const listeners = new Set<() => void>()
  const port = {
    catalog: () => results[reads++]!,
    onChanged: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  } as unknown as SchedulePort
  const owned: Promise<void>[] = []
  const changes: number[] = []
  let observer!: SessionScheduleObserver
  observer = createSessionScheduleObserver({
    port,
    runOwned: (_label, task) => { owned.push(task()) },
    onChange: () => { changes.push(observer.countForSession('s1')) },
  })
  observer.start()
  await owned[0]
  assert.equal(reads, 1)
  assert.deepEqual(changes, [1])
  assert.equal(observer.countForSession('s2'), 0)

  for (const listener of listeners) listener()
  await owned[1]
  assert.equal(reads, 2)
  assert.equal(observer.countForSession('s1'), 1)
  assert.equal(observer.countForSession('s2'), 1)
  assert.deepEqual(changes, [1, 1])
  assert.equal(listeners.size, 1)
  observer.dispose()
  assert.equal(listeners.size, 0)
})

test('catalog failures keep the last counts and an initial failure stays zero', async () => {
  const warnings: Array<{ message: string; fields: Record<string, unknown> | undefined }> = []
  let fail = true
  const entries = [
    entry('a', 'active', { kind: 'session', sessionId: 's1' }),
    entry('b', 'active', { kind: 'session', sessionId: 's1' }),
  ]
  const listeners = new Set<() => void>()
  const port = {
    catalog: () => fail ? Promise.reject(new Error('schedule down')) : Promise.resolve(entries),
    onChanged: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  } as unknown as SchedulePort
  const owned: Promise<void>[] = []
  const changes: number[] = []
  const observer = createSessionScheduleObserver({
    port,
    runOwned: (_label, task) => { owned.push(task()) },
    diag: diagWith(warnings),
    onChange: () => { changes.push(observer.countForSession('s1')) },
  })
  observer.start()
  await owned[0]
  assert.equal(observer.countForSession('s1'), 0)
  assert.equal(warnings[0]?.message, 'session schedule badge catalog failed')
  assert.equal(warnings[0]?.fields?.error, 'schedule down')

  fail = false
  for (const listener of listeners) listener()
  await owned[1]
  assert.equal(observer.countForSession('s1'), 2)
  assert.deepEqual(changes, [2])

  fail = true
  for (const listener of listeners) listener()
  await owned[2]
  assert.equal(observer.countForSession('s1'), 2, 'a transient failure keeps the last known count')
  assert.deepEqual(changes, [2])
  assert.equal(warnings.length, 2)
  assert.equal(warnings[1]?.message, 'session schedule badge catalog failed')
  observer.dispose()
})

test('a synchronous subscription throw is fail-soft and the initial catalog read still runs', async () => {
  const warnings: Array<{ message: string; fields: Record<string, unknown> | undefined }> = []
  const port = {
    catalog: () => Promise.resolve([entry('a', 'active', { kind: 'session', sessionId: 's1' })]),
    onChanged: () => { throw new Error('subscribe exploded') },
  } as unknown as SchedulePort
  const owned: Promise<void>[] = []
  const observer = createSessionScheduleObserver({
    port,
    runOwned: (_label, task) => { owned.push(task()) },
    diag: diagWith(warnings),
  })
  observer.start()
  await owned[0]
  assert.equal(observer.countForSession('s1'), 1)
  assert.equal(warnings[0]?.message, 'session schedule observer subscribe failed')
  assert.equal(warnings[0]?.fields?.error, 'subscribe exploded')
  observer.dispose()
})

test('dispose aborts the in-flight read and drops its late result', async () => {
  const pending = deferred<readonly ScheduleCatalogEntry[]>()
  let signal: AbortSignal | undefined
  let unsubscribes = 0
  const port = {
    catalog: (next?: AbortSignal) => {
      signal = next
      return pending.promise
    },
    onChanged: () => () => { unsubscribes += 1 },
  } as unknown as SchedulePort
  const owned: Promise<void>[] = []
  const changes: number[] = []
  const observer = createSessionScheduleObserver({
    port,
    runOwned: (_label, task) => { owned.push(task()) },
    onChange: () => { changes.push(observer.countForSession('s1')) },
  })
  observer.start()
  observer.dispose()
  observer.dispose()
  assert.equal(signal?.aborted, true)
  assert.equal(unsubscribes, 1)
  pending.resolve([entry('late', 'active', { kind: 'session', sessionId: 's1' })])
  await owned[0]
  assert.equal(observer.countForSession('s1'), 0)
  assert.deepEqual(changes, [])
})

test('a newer invalidation aborts the previous catalog read and wins over its late result', async () => {
  const first = deferred<readonly ScheduleCatalogEntry[]>()
  const second = deferred<readonly ScheduleCatalogEntry[]>()
  const signals: AbortSignal[] = []
  let read = 0
  const listeners = new Set<() => void>()
  const port = {
    catalog: (signal?: AbortSignal) => {
      if (signal !== undefined) signals.push(signal)
      read += 1
      return read === 1 ? first.promise : second.promise
    },
    onChanged: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  } as unknown as SchedulePort
  const owned: Promise<void>[] = []
  const changes: number[] = []
  const observer = createSessionScheduleObserver({
    port,
    runOwned: (_label, task) => { owned.push(task()) },
    onChange: () => { changes.push(observer.countForSession('s1')) },
  })
  observer.start()
  for (const listener of listeners) listener()
  assert.equal(signals[0]?.aborted, true)
  second.resolve([
    entry('two', 'active', { kind: 'session', sessionId: 's1' }),
    entry('three', 'active', { kind: 'session', sessionId: 's1' }),
  ])
  await owned[1]
  assert.equal(observer.countForSession('s1'), 2)
  first.resolve([entry('late', 'active', { kind: 'session', sessionId: 's1' })])
  await owned[0]
  assert.equal(observer.countForSession('s1'), 2)
  assert.deepEqual(changes, [2])
})
