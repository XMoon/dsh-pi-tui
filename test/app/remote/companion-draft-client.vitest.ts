/**
 * Main-Client `piTuiCompanionDraft` watcher contract: explicit frame
 * validation, target-Session refusal, generation-fenced single-flight
 * reconnect, handle disposal, and older-Host endpoint absence.
 *
 * @module @xmoon76/dsh-pi-tui/app/remote/companion-draft-client.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { startCompanionDraftWatcher } from '../../../src/app/remote/companion-draft-client.ts'
import type {
  RemoteCompanionDraftAckOutcome,
  RemoteCompanionDraftCapability,
  RemoteCompanionDraftDelivery,
  RemoteCompanionDraftWatchHandle,
} from '../../../src/app/application-runtime.ts'
import type { Diag } from '../../../src/runtime/process/diagnostics.ts'

function diagRecorder(): {
  readonly diag: Diag
  readonly warnings: string[]
  readonly debug: string[]
  readonly errors: string[]
} {
  const warnings: string[] = []
  const debug: string[] = []
  const errors: string[] = []
  return {
    warnings,
    debug,
    errors,
    diag: {
      debug: (message: string) => { debug.push(message) },
      info: () => {},
      warn: (message: string) => { warnings.push(message) },
      error: (message: string) => { errors.push(message) },
      dispose: () => {},
    },
  }
}

async function waitUntil(label: string, predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return
    await new Promise(resolveWait => setImmediate(resolveWait))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function generationSource(initial: { readonly id: string } | undefined) {
  let current = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => current,
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next: { readonly id: string } | undefined): void {
      current = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

interface FakeWatch {
  readonly handle: RemoteCompanionDraftWatchHandle
  readonly signal: AbortSignal | undefined
  readonly disposed: () => number
}

function fakeWatch(
  signal: AbortSignal | undefined,
  onDispose?: () => void,
): {
  readonly watch: FakeWatch
  readonly push: (value: unknown) => void
  readonly fail: (error: unknown) => void
} {
  const queue: unknown[] = []
  let wakeResolve: ((result: IteratorResult<RemoteCompanionDraftDelivery>) => void) | undefined
  let wakeReject: ((error: unknown) => void) | undefined
  let failure: unknown
  let closed = false
  let disposeCalls = 0
  let pending: Promise<unknown> | undefined
  const deliver = (value: unknown): void => {
    if (wakeResolve !== undefined) {
      const resolve = wakeResolve
      wakeResolve = undefined
      wakeReject = undefined
      resolve({ value: value as RemoteCompanionDraftDelivery, done: false })
    } else {
      queue.push(value)
    }
  }
  const rejectWith = (error: unknown): void => {
    if (wakeReject !== undefined) {
      const reject = wakeReject
      wakeResolve = undefined
      wakeReject = undefined
      reject(error)
    } else {
      failure = error
    }
  }
  const handle: RemoteCompanionDraftWatchHandle = {
    dispose(): void {
      if (disposeCalls > 0) return
      disposeCalls += 1
      closed = true
      onDispose?.()
    },
    [Symbol.asyncIterator]() {
      return this
    },
    next(): Promise<IteratorResult<RemoteCompanionDraftDelivery>> {
      if (queue.length > 0) {
        return Promise.resolve({ value: queue.shift() as RemoteCompanionDraftDelivery, done: false })
      }
      if (failure !== undefined) {
        const error = failure
        failure = undefined
        return Promise.reject(error)
      }
      if (closed || signal?.aborted === true) {
        return Promise.resolve({ value: undefined, done: true })
      }
      if (pending !== undefined) return pending as Promise<IteratorResult<RemoteCompanionDraftDelivery>>
      pending = new Promise<IteratorResult<RemoteCompanionDraftDelivery>>((resolve, reject) => {
        wakeResolve = resolve
        wakeReject = reject
      }).finally(() => { pending = undefined })
      return pending as Promise<IteratorResult<RemoteCompanionDraftDelivery>>
    },
  }
  signal?.addEventListener('abort', () => {
    closed = true
    rejectWith(Object.assign(new Error('watch aborted'), { name: 'AbortError' }))
  }, { once: true })
  return {
    watch: { handle, signal, disposed: () => disposeCalls },
    push: deliver,
    fail: rejectWith,
  }
}

function delivery(requestId: string, targetSessionId: string, text: string): RemoteCompanionDraftDelivery {
  return { requestId, targetSessionId, sourceSessionId: 'side-source', text, expiresAt: Date.now() + 60_000 }
}

test('validates frames, refuses a non-target view, and acknowledges the real insertion outcome', async () => {
  const generation = generationSource({ id: 'gen-1' })
  const record = diagRecorder()
  const injected = fakeWatch(undefined)
  const acks: Array<{ requestId: string; outcome: RemoteCompanionDraftAckOutcome }> = []
  const inserted: string[] = []
  const viewSession = 'target-session'
  const capability: RemoteCompanionDraftCapability = {
    watch: signal => {
      // Bind the fake stream's own abort handling to this invocation's signal.
      signal?.addEventListener('abort', () => {
        injected.fail(Object.assign(new Error('watch aborted'), { name: 'AbortError' }))
      }, { once: true })
      return injected.watch.handle
    },
    ack: async (requestId, outcome) => {
      acks.push({ requestId, outcome })
      return { ok: true, value: undefined }
    },
    insertQuote: async () => ({ ok: true, value: { outcome: 'inserted' } }),
  }
  const dispose = startCompanionDraftWatcher({
    capability,
    generation,
    currentSessionId: () => viewSession,
    insertIntoLiveMainDraft: text => {
      inserted.push(text)
      return text === 'busy text' ? 'refused-busy' : 'inserted'
    },
    diag: record.diag,
  })
  try {
    injected.push({ requestId: '', targetSessionId: 'target-session', sourceSessionId: 's', text: 'malformed' })
    injected.push(delivery('req-wrong', 'other-session', 'wrong target'))
    injected.push(delivery('req-busy', 'target-session', 'busy text'))
    injected.push({ ...delivery('req-expired', 'target-session', 'expired quote'), expiresAt: Date.now() - 1 })
    injected.push(delivery('req-ok', 'target-session', 'quoted text'))
    await waitUntil('all three acknowledgements', () => acks.length === 3)
    assert.equal(record.warnings.length, 1, 'the invalid frame is reported without exposing its payload')
    assert.deepEqual(acks, [
      { requestId: 'req-wrong', outcome: 'refused-not-viewing' },
      { requestId: 'req-busy', outcome: 'refused-busy' },
      { requestId: 'req-ok', outcome: 'inserted' },
    ])
    assert.deepEqual(inserted, ['busy text', 'quoted text'],
      'only live frames for the currently viewed target session reach the Composer')
    assert.equal(acks.some(ack => ack.requestId === 'req-expired'), false,
      'an expired frame is skipped without a late ack or draft mutation')
  } finally {
    dispose()
  }
  assert.equal(generation.listenerCount(), 0)
  await waitUntil('handle disposal', () => injected.watch.disposed() === 1)
})

test('reconnects single-flight on generation change and never retries after dispose', async () => {
  const generation = generationSource({ id: 'gen-1' })
  const record = diagRecorder()
  const streams: Array<ReturnType<typeof fakeWatch>> = []
  const events: string[] = []
  const acks: string[] = []
  let capSignal: AbortSignal | undefined
  const capability: RemoteCompanionDraftCapability = {
    watch: signal => {
      capSignal = signal
      let stream!: ReturnType<typeof fakeWatch>
      stream = fakeWatch(signal, () => {
        events.push(`dispose-${streams.length}`)
      })
      streams.push(stream)
      events.push(`open-${streams.length}`)
      signal?.addEventListener('abort', () => {
        stream.fail(Object.assign(new Error('watch aborted'), { name: 'AbortError' }))
      }, { once: true })
      return stream.watch.handle
    },
    ack: async requestId => {
      acks.push(requestId)
      return { ok: true, value: undefined }
    },
    insertQuote: async () => ({ ok: true, value: { outcome: 'inserted' } }),
  }
  const dispose = startCompanionDraftWatcher({
    capability,
    generation,
    currentSessionId: () => 'target-session',
    insertIntoLiveMainDraft: () => 'inserted',
    diag: record.diag,
  })
  try {
    assert.equal(streams.length, 1)
    assert.equal(events.join(','), 'open-1')
    const secondGeneration = { id: 'gen-2' }
    generation.set(secondGeneration)
    await waitUntil('second generation watch', () => streams.length === 2)
    assert.deepEqual(events, ['open-1', 'dispose-1', 'open-2'], 'the old handle is disposed before the replacement opens')
    assert.equal(streams[0]?.watch.signal?.aborted, true)
    assert.equal(streams[1]?.watch.signal?.aborted, false)
    assert.equal(capSignal, streams[1]?.watch.signal)
    // Redundant notifications for the same generation do not churn the watch.
    generation.set(secondGeneration)
    await new Promise(resolveWait => setImmediate(resolveWait))
    assert.equal(streams.length, 2)
    streams[1]?.push(delivery('req-gen2', 'target-session', 'after reconnect'))
    await waitUntil('generation-two acknowledgement', () => acks.length === 1)
    assert.deepEqual(acks, ['req-gen2'])
    generation.set({ id: 'gen-3' })
    await waitUntil('third generation watch', () => streams.length === 3)
    assert.equal(streams[1]?.watch.disposed(), 1)
    assert.equal(streams[2]?.watch.signal?.aborted, false)
    assert.equal(record.warnings.length, 0)
    dispose()
    assert.equal(streams[2]?.watch.signal?.aborted, true)
    generation.set({ id: 'gen-4' })
    await new Promise(resolveWait => setImmediate(resolveWait))
    assert.equal(streams.length, 3, 'a disposed watcher never reopens')
    await waitUntil('final handle disposal', () => streams[2]?.watch.disposed() === 1)
  } finally {
    dispose()
  }
})

test('older-Host missing endpoints stop silently for that generation and retry after reconnect', async () => {
  const generation = generationSource({ id: 'gen-1' })
  const record = diagRecorder()
  const codes = [
    'gateway/service-unavailable',
    'gateway/definition-unavailable',
    'gateway/method-unavailable',
  ]
  let watchCalls = 0
  const disposed: number[] = []
  let live: ReturnType<typeof fakeWatch> | undefined
  const acks: string[] = []
  const capability: RemoteCompanionDraftCapability = {
    watch: () => {
      watchCalls += 1
      if (watchCalls <= codes.length) {
        const index = watchCalls - 1
        const failed = fakeWatch(undefined, () => { disposed.push(index + 1) })
        const error = Object.assign(new Error('endpoint missing'), { code: codes[index] })
        failed.watch.handle.next = () => Promise.reject(error)
        return failed.watch.handle
      }
      live = fakeWatch(undefined, () => { disposed.push(4) })
      return live.watch.handle
    },
    ack: async requestId => {
      acks.push(requestId)
      return { ok: true, value: undefined }
    },
    insertQuote: async () => ({ ok: true, value: { outcome: 'inserted' } }),
  }
  const dispose = startCompanionDraftWatcher({
    capability,
    generation,
    currentSessionId: () => 'target-session',
    insertIntoLiveMainDraft: () => 'inserted',
    diag: record.diag,
  })
  try {
    await waitUntil('first missing endpoint disposed', () => disposed.length === 1)
    for (let next = 2; next <= 4; next += 1) {
      generation.set({ id: `gen-${next}` })
      await waitUntil(`watch call ${next}`, () => watchCalls === next)
      if (next <= codes.length) {
        await waitUntil(`missing endpoint ${next} disposed`, () => disposed.length === next)
      }
    }
    assert.equal(record.warnings.length, 0, 'missing older-Host endpoints never surface as user errors')
    assert.equal(record.errors.length, 0)
    live?.push(delivery('req-recovered', 'target-session', 'upgraded host'))
    await waitUntil('recovered acknowledgement', () => acks.length === 1)
    assert.deepEqual(acks, ['req-recovered'])
  } finally {
    dispose()
  }
})
