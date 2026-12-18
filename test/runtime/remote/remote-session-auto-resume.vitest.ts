import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  RemoteSessionAutoResumePort,
  type RemoteSessionAutoResumeNamespace,
  type RemoteSessionAutoResumeStream,
} from '../../../src/runtime/remote/session-auto-resume-remote.ts'
import type {
  SessionAutoResumeDecision,
  SessionAutoResumeSnapshot,
  SessionAutoResumeView,
} from '../../../src/runtime/session-auto-resume-port.ts'
import type {
  RemoteConnectionGeneration,
  RemoteConnectionGenerationSource,
} from '../../../src/runtime/remote/session-reader-remote.ts'

type QueueItem =
  | { readonly kind: 'value'; readonly value: SessionAutoResumeView }
  | { readonly kind: 'done' }
  | { readonly kind: 'error'; readonly error: unknown }

class FakeGeneration implements RemoteConnectionGenerationSource {
  private current: RemoteConnectionGeneration | undefined
  private readonly listeners = new Set<() => void>()

  constructor(initial: RemoteConnectionGeneration | undefined) {
    this.current = initial
  }

  getSnapshot(): RemoteConnectionGeneration | undefined {
    return this.current
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  set(next: RemoteConnectionGeneration | undefined): void {
    this.current = next
    for (const listener of [...this.listeners]) listener()
  }

  listenerCount(): number {
    return this.listeners.size
  }
}

class FakeStream implements RemoteSessionAutoResumeStream {
  disposeCalls = 0
  private readonly queue: QueueItem[] = []
  private wake: (() => void) | undefined

  constructor(readonly signal: AbortSignal | undefined) {}

  push(view: SessionAutoResumeView): void {
    this.queue.push({ kind: 'value', value: view })
    this.release()
  }

  end(): void {
    this.queue.push({ kind: 'done' })
    this.release()
  }

  fail(error: unknown): void {
    this.queue.push({ kind: 'error', error })
    this.release()
  }

  dispose(): void {
    this.disposeCalls += 1
    this.queue.push({ kind: 'done' })
    this.release()
  }

  [Symbol.asyncIterator](): AsyncIterator<SessionAutoResumeView> {
    return {
      next: async () => {
        while (this.queue.length === 0) {
          await new Promise<void>((resolve) => {
            this.wake = resolve
          })
        }
        const item = this.queue.shift()!
        if (item.kind === 'error') throw item.error
        if (item.kind === 'done') return { done: true, value: undefined }
        return { done: false, value: item.value }
      },
    }
  }

  private release(): void {
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }
}

interface FakeNamespace {
  readonly namespace: RemoteSessionAutoResumeNamespace
  readonly streams: FakeStream[]
  readonly decisions: SessionAutoResumeDecision[]
  decideResult: { readonly ok: true; readonly value: void } | { readonly ok: false; readonly error: unknown }
}

function createNamespace(options: {
  onWatch?: (signal: AbortSignal | undefined, index: number) => FakeStream
} = {}): FakeNamespace {
  const streams: FakeStream[] = []
  const decisions: SessionAutoResumeDecision[] = []
  const fake: FakeNamespace = {
    streams,
    decisions,
    decideResult: { ok: true, value: undefined },
    namespace: {
      watch(signal?: AbortSignal): RemoteSessionAutoResumeStream {
        const stream = options.onWatch?.(signal, streams.length) ?? new FakeStream(signal)
        streams.push(stream)
        return stream
      },
      async decide(decision: SessionAutoResumeDecision) {
        decisions.push(decision)
        return fake.decideResult
      },
    },
  }
  return fake
}

function view(overrides: Partial<SessionAutoResumeView> = {}): SessionAutoResumeView {
  return {
    previousRun: 'settled',
    selectionLimit: 10,
    items: [],
    earlierRuns: [],
    ...overrides,
  }
}

const decision: SessionAutoResumeDecision = { resume: ['session-a'], dismiss: [] }

async function waitFor(label: string, predicate: () => boolean, attempts = 200): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (predicate()) return
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0)
    })
  }
  assert.fail(`timed out waiting for ${label}`)
}

test('an absent namespace is truthfully unavailable and never probes or notifies', async () => {
  const generation = new FakeGeneration({ id: 1 })
  const port = new RemoteSessionAutoResumePort(undefined, generation)
  let notifications = 0
  port.subscribe(() => {
    notifications += 1
  })
  assert.deepEqual(port.getSnapshot(), { availability: 'unavailable' })
  assert.deepEqual(await port.refresh(), { availability: 'unavailable' })
  assert.equal(await port.decide(decision), false)
  generation.set({ id: 2 })
  assert.equal(await port.refresh(), await port.refresh())
  assert.deepEqual(port.getSnapshot(), { availability: 'unavailable' })
  assert.equal(notifications, 0)
  port.dispose()
})

test('the current generation watch publishes whole-view frames and decide follows the same generation', async () => {
  const generation = new FakeGeneration({ id: 1 })
  const fake = createNamespace()
  const port = new RemoteSessionAutoResumePort(fake.namespace, generation)
  assert.equal(fake.streams.length, 1, 'construction probes the current generation once')
  let notifications = 0
  port.subscribe(() => {
    notifications += 1
  })
  const first = view({ items: [{ sessionId: 'session-a', status: 'awaiting-decision' }] })
  const second = view({
    items: [
      { sessionId: 'session-a', status: 'resumed' },
      { sessionId: 'session-b', status: 'failed', error: 'busy', errorCode: 'session/agent-busy' },
    ],
  })
  fake.streams[0]!.push(first)
  await waitFor('first view snapshot', () => {
    const snapshot = port.getSnapshot()
    return snapshot.availability === 'available' && snapshot.view === first
  })
  assert.equal(notifications, 1)
  fake.streams[0]!.push(second)
  await waitFor('second view snapshot', () => {
    const snapshot = port.getSnapshot()
    return snapshot.availability === 'available' && snapshot.view === second
  })
  assert.equal(notifications, 2)

  assert.equal(await port.decide(decision), true)
  assert.deepEqual(fake.decisions, [decision])
  fake.decideResult = { ok: false, error: new Error('refused') }
  assert.equal(await port.decide(decision), false)
  assert.equal(fake.decisions.length, 2)
  port.dispose()
  assert.equal(fake.streams[0]!.disposeCalls >= 1, true)
})

test('an initially disconnected generation starts one watch when the first generation arrives', async () => {
  const generation = new FakeGeneration(undefined)
  const fake = createNamespace()
  const port = new RemoteSessionAutoResumePort(fake.namespace, generation)
  assert.equal(fake.streams.length, 0)
  assert.deepEqual(await port.refresh(), { availability: 'unavailable' })
  assert.equal(fake.streams.length, 0)
  generation.set({ id: 7 })
  assert.equal(fake.streams.length, 1)
  const next = view({ items: [{ sessionId: 'session-a', status: 'awaiting-decision' }] })
  fake.streams[0]!.push(next)
  await waitFor('first generation view', () => {
    const snapshot = port.getSnapshot()
    return snapshot.availability === 'available' && snapshot.view === next
  })
  port.dispose()
})

test('a failed or ended watch normalizes to unavailable with no background retry; refresh re-probes once', async () => {
  const generation = new FakeGeneration({ id: 1 })
  let watchIndex = 0
  const fake = createNamespace({
    onWatch: (_signal, index) => {
      watchIndex = index + 1
      return new FakeStream(_signal)
    },
  })
  const port = new RemoteSessionAutoResumePort(fake.namespace, generation)
  assert.equal(fake.streams.length, 1)
  fake.streams[0]!.fail(new Error('Host service unavailable'))
  await waitFor('stream failure normalized to unavailable', () => {
    const snapshot = port.getSnapshot()
    return fake.streams[0]!.disposeCalls >= 1 && snapshot.availability === 'unavailable'
  })
  assert.equal(fake.streams.length, 1, 'a terminal watch failure schedules no retry')

  const refreshed = port.refresh()
  assert.equal(fake.streams.length, 2, 'explicit refresh opens one new watch for the same generation')
  const concurrent = port.refresh()
  assert.equal(fake.streams.length, 2, 'a concurrent refresh reuses the active watch')
  const enabled = view({ items: [{ sessionId: 'session-a', status: 'awaiting-decision' }] })
  fake.streams[1]!.push(enabled)
  const [one, two] = await Promise.all([refreshed, concurrent])
  assert.equal(one.availability, 'available')
  assert.equal(two.availability, 'available')
  assert.equal(one.availability === 'available' ? one.view : undefined, enabled)
  assert.equal(watchIndex, 2)

  fake.streams[1]!.end()
  await waitFor('stream end clears the active view', () => {
    const snapshot = port.getSnapshot()
    return snapshot.availability === 'unavailable'
  })
  port.dispose()
})

test('a synchronous watch failure is unavailable; refresh may recover after the Host enables the service', async () => {
  const generation = new FakeGeneration({ id: 1 })
  let fail = true
  let watchAttempts = 0
  const fake = createNamespace({
    onWatch: (signal) => {
      watchAttempts += 1
      if (fail) throw new Error('watch unavailable')
      return new FakeStream(signal)
    },
  })
  const port = new RemoteSessionAutoResumePort(fake.namespace, generation)
  assert.deepEqual(port.getSnapshot(), { availability: 'unavailable' })
  assert.equal(watchAttempts, 1)
  fail = false
  const pending = port.refresh()
  assert.equal(fake.streams.length, 1)
  assert.equal(watchAttempts, 2, 'one explicit refresh probes exactly once')
  const recovered = view({ items: [{ sessionId: 'session-a', status: 'awaiting-decision' }] })
  fake.streams[0]!.push(recovered)
  const snapshot = await pending
  assert.equal(snapshot.availability, 'available')
  assert.equal(snapshot.availability === 'available' ? snapshot.view : undefined, recovered)
  port.dispose()
})

test('refresh abort stops only the wait and leaves the healthy stream attached', async () => {
  const generation = new FakeGeneration({ id: 1 })
  const fake = createNamespace()
  const port = new RemoteSessionAutoResumePort(fake.namespace, generation)
  fake.streams[0]!.fail(new Error('not ready'))
  await waitFor('initial watch failure', () => {
    const snapshot = port.getSnapshot()
    return fake.streams[0]!.disposeCalls >= 1 && snapshot.availability === 'unavailable'
  })
  const abort = new AbortController()
  const pending = port.refresh(abort.signal)
  assert.equal(fake.streams.length, 2)
  abort.abort()
  assert.deepEqual(await pending, { availability: 'unavailable' })
  assert.equal(fake.streams[1]!.disposeCalls, 0, 'caller abort does not break the established watch')
  const next = view({ items: [{ sessionId: 'session-a', status: 'awaiting-decision' }] })
  fake.streams[1]!.push(next)
  await waitFor('healthy stream still publishes', () => {
    const snapshot = port.getSnapshot()
    return snapshot.availability === 'available' && snapshot.view === next
  })
  port.dispose()
})

test('a generation switch disposes the old stream, drops its view and fences a cross-generation decide', async () => {
  const generation = new FakeGeneration({ id: 1 })
  const fake = createNamespace()
  const port = new RemoteSessionAutoResumePort(fake.namespace, generation)
  const oldView = view({ items: [{ sessionId: 'session-old', status: 'awaiting-decision' }] })
  fake.streams[0]!.push(oldView)
  await waitFor('old generation view', () => {
    const snapshot = port.getSnapshot()
    return snapshot.availability === 'available' && snapshot.view === oldView
  })
  let resolveDecide!: (result: { readonly ok: true; readonly value: void }) => void
  fake.namespace.decide = async () => await new Promise((resolve) => {
    resolveDecide = resolve
  })
  const pendingDecide = port.decide(decision)
  assert.equal(fake.streams.length, 1)
  generation.set({ id: 2 })
  assert.equal(fake.streams[0]!.disposeCalls >= 1, true)
  assert.equal(fake.streams[0]!.signal?.aborted, true)
  assert.equal(fake.streams.length, 2, 'the new generation opens one fresh watch')
  assert.deepEqual(port.getSnapshot(), { availability: 'unavailable' })
  const newView = view({ items: [{ sessionId: 'session-new', status: 'awaiting-decision' }] })
  fake.streams[1]!.push(newView)
  await waitFor('new generation view', () => {
    const snapshot = port.getSnapshot()
    return snapshot.availability === 'available' && snapshot.view === newView
  })
  resolveDecide({ ok: true, value: undefined })
  assert.equal(await pendingDecide, false, 'a response from a replaced generation is not accepted')
  assert.deepEqual(port.getSnapshot(), { availability: 'available', view: newView })

  generation.set(undefined)
  assert.equal(fake.streams[1]!.disposeCalls >= 1, true)
  assert.deepEqual(port.getSnapshot(), { availability: 'unavailable' })
  assert.equal(await port.decide(decision), false)
  port.dispose()
})

test('dispose aborts and releases the active stream, unsubscribes and rejects late frames', async () => {
  const generation = new FakeGeneration({ id: 1 })
  const fake = createNamespace()
  const port = new RemoteSessionAutoResumePort(fake.namespace, generation)
  const first = view({ items: [{ sessionId: 'session-a', status: 'awaiting-decision' }] })
  fake.streams[0]!.push(first)
  await waitFor('available snapshot before dispose', () => {
    const snapshot = port.getSnapshot()
    return snapshot.availability === 'available'
  })
  let notifications = 0
  const unsubscribe = port.subscribe(() => {
    notifications += 1
  })
  port.dispose()
  assert.equal(fake.streams[0]!.signal?.aborted, true)
  assert.equal(fake.streams[0]!.disposeCalls >= 1, true)
  assert.equal(generation.listenerCount(), 0)
  assert.deepEqual(port.getSnapshot(), { availability: 'unavailable' })
  assert.equal(notifications, 0)
  unsubscribe()
  fake.streams[0]!.push(view({ items: [{ sessionId: 'late', status: 'awaiting-decision' }] }))
  generation.set({ id: 2 })
  assert.equal(fake.streams.length, 1, 'a disposed port never probes a later generation')
  assert.deepEqual(port.getSnapshot(), { availability: 'unavailable' })
  assert.deepEqual(await port.refresh(), { availability: 'unavailable' })
  assert.equal(await port.decide(decision), false)
  const snapshot: SessionAutoResumeSnapshot = port.getSnapshot()
  assert.equal(snapshot.availability, 'unavailable')
})
