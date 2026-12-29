import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  RemoteWorktreePort,
  type RemoteWorktreeStream,
  type RemoteWorktreeUiNamespace,
} from '../../../src/runtime/remote/worktree-remote.ts'
import type {
  RemoteConnectionGeneration,
  RemoteConnectionGenerationSource,
  RemoteReadResult,
} from '../../../src/runtime/remote/session-reader-remote.ts'
import type { WorktreeUiState } from '../../../src/runtime/worktree-port.ts'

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

class SynchronousSubscribeGeneration implements RemoteConnectionGenerationSource {
  private current: RemoteConnectionGeneration = { id: 1 }
  private readonly listeners = new Set<() => void>()

  getSnapshot(): RemoteConnectionGeneration {
    return this.current
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    this.current = { id: 2 }
    listener()
    return () => {
      this.listeners.delete(listener)
    }
  }

  listenerCount(): number {
    return this.listeners.size
  }
}

const sampleState: WorktreeUiState = {
  directory: '/repo',
  checkout: { state: 'ready', checkout: { branch: 'main', commit: 'abc123' } },
  worktree: {
    editable: true,
    namePrefix: 'p4b-',
    request: null,
    created: null,
    creation: null,
    failure: null,
    missing: null,
    restoration: null,
    waiting: null,
    blocker: null,
  },
}

class FakeStream implements RemoteWorktreeStream {
  disposeCalls = 0
  private readonly queue: Array<{ kind: 'value'; value: WorktreeUiState } | { kind: 'done' }> = []
  private wake: (() => void) | undefined

  constructor(readonly callerSignal: AbortSignal | undefined) {}

  push(value: WorktreeUiState): void {
    this.queue.push({ kind: 'value', value })
    this.release()
  }

  dispose(): void {
    this.disposeCalls += 1
    this.queue.push({ kind: 'done' })
    this.release()
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<WorktreeUiState> {
    for (;;) {
      while (this.queue.length === 0) {
        await new Promise<void>((resolve) => {
          this.wake = resolve
        })
      }
      const next = this.queue.shift()!
      if (next.kind === 'done') return
      yield next.value
    }
  }

  private release(): void {
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }
}

interface RecordedCall {
  readonly name: string
  readonly receiver: unknown
  readonly args: readonly unknown[]
}

interface FakeNamespace {
  namespace: RemoteWorktreeUiNamespace
  readonly calls: RecordedCall[]
  readonly streams: FakeStream[]
  readResult: RemoteReadResult<unknown>
  actionResult: RemoteReadResult<void>
  readImpl: (() => Promise<RemoteReadResult<unknown>>) | undefined
  actionImpl: (() => Promise<RemoteReadResult<void>>) | undefined
  onFollow: ((signal: AbortSignal | undefined) => RemoteWorktreeStream) | undefined
}

function makeFakeNamespace(): FakeNamespace {
  const fake: FakeNamespace = {
    calls: [],
    streams: [],
    readResult: { ok: true, value: sampleState },
    actionResult: { ok: true, value: undefined },
    readImpl: undefined,
    actionImpl: undefined,
    onFollow: undefined,
    namespace: undefined as unknown as RemoteWorktreeUiNamespace,
  }
  const record = (name: string, receiver: unknown, args: readonly unknown[]): void => {
    fake.calls.push({ name, receiver, args })
  }
  const read = async (): Promise<never> => {
    if (fake.readImpl !== undefined) return await fake.readImpl() as never
    return fake.readResult as never
  }
  const action = async (): Promise<never> => {
    if (fake.actionImpl !== undefined) return await fake.actionImpl() as never
    return fake.actionResult as never
  }
  fake.namespace = {
    follow(sessionId: string, signal?: AbortSignal) {
      record('follow', this, [sessionId])
      const stream = fake.onFollow?.(signal) ?? new FakeStream(signal)
      fake.streams.push(stream as FakeStream)
      return stream
    },
    async revisit(sessionId: string, signal?: AbortSignal) {
      record('revisit', this, [sessionId, signal])
      return await read()
    },
    async worktreeBases(sessionId: string, query: string, signal?: AbortSignal) {
      record('worktreeBases', this, [sessionId, query, signal])
      return await read()
    },
    async worktreeCleanup(sessionId: string, revision: number | null) {
      record('worktreeCleanup', this, [sessionId, revision])
      return await read()
    },
    async requestWorktree(sessionId: string, from: string | null, name: string | null, signal?: AbortSignal) {
      record('requestWorktree', this, [sessionId, from, name, signal])
      return await action()
    },
    async cancelWorktree(sessionId: string, signal?: AbortSignal) {
      record('cancelWorktree', this, [sessionId, signal])
      return await action()
    },
    async stopCreation(sessionId: string, signal?: AbortSignal) {
      record('stopCreation', this, [sessionId, signal])
      return await action()
    },
    async retryWorktree(sessionId: string, fetch: boolean, signal?: AbortSignal) {
      record('retryWorktree', this, [sessionId, fetch, signal])
      return await action()
    },
    async restoreWorktree(sessionId: string, signal?: AbortSignal) {
      record('restoreWorktree', this, [sessionId, signal])
      return await action()
    },
    async continueInProject(sessionId: string, signal?: AbortSignal) {
      record('continueInProject', this, [sessionId, signal])
      return await action()
    },
  }
  return fake
}

function readMethods(port: RemoteWorktreePort): Array<() => Promise<{ kind: string }>> {
  return [
    () => port.revisit('session-1'),
    () => port.worktreeBases('session-1', 'p4b'),
    () => port.worktreeCleanup('session-1', 7),
  ]
}

function actionMethods(port: RemoteWorktreePort): Array<() => Promise<{ kind: string }>> {
  return [
    () => port.requestWorktree('session-1', 'refs/heads/main', 'p4b-test'),
    () => port.cancelWorktree('session-1'),
    () => port.stopCreation('session-1'),
    () => port.retryWorktree('session-1', true),
    () => port.restoreWorktree('session-1'),
    () => port.continueInProject('session-1'),
  ]
}

test('the adapter binds every generated namespace call to its namespace receiver', async () => {
  const generation = new FakeGeneration({ id: 1 })
  const fake = makeFakeNamespace()
  const port = new RemoteWorktreePort({ namespace: fake.namespace, generation })
  const signal = new AbortController().signal
  const handle = port.follow('session-1', signal)
  assert.deepEqual(await port.revisit('session-1', signal), { kind: 'ok', value: sampleState })
  assert.deepEqual(await port.worktreeBases('session-1', 'query', signal), { kind: 'ok', value: sampleState })
  assert.deepEqual(await port.worktreeCleanup('session-1', 7), { kind: 'ok', value: sampleState })
  assert.deepEqual(await port.requestWorktree('session-1', 'refs/heads/main', 'p4b-test', signal), { kind: 'committed' })
  assert.deepEqual(await port.cancelWorktree('session-1', signal), { kind: 'committed' })
  assert.deepEqual(await port.stopCreation('session-1', signal), { kind: 'committed' })
  assert.deepEqual(await port.retryWorktree('session-1', true, signal), { kind: 'committed' })
  assert.deepEqual(await port.restoreWorktree('session-1', signal), { kind: 'committed' })
  assert.deepEqual(await port.continueInProject('session-1', signal), { kind: 'committed' })
  assert.deepEqual(fake.calls.map(call => call.name), [
    'follow',
    'revisit',
    'worktreeBases',
    'worktreeCleanup',
    'requestWorktree',
    'cancelWorktree',
    'stopCreation',
    'retryWorktree',
    'restoreWorktree',
    'continueInProject',
  ])
  for (const call of fake.calls) {
    assert.equal(call.receiver, fake.namespace, `${call.name} keeps the generated namespace receiver`)
  }
  assert.deepEqual(fake.calls.find(call => call.name === 'requestWorktree')?.args,
    ['session-1', 'refs/heads/main', 'p4b-test', signal])
  assert.deepEqual(fake.calls.find(call => call.name === 'worktreeCleanup')?.args, ['session-1', 7])
  assert.deepEqual(fake.calls.find(call => call.name === 'retryWorktree')?.args, ['session-1', true, signal])
  handle.dispose()
  assert.equal(fake.streams[0]!.disposeCalls, 1)
  assert.equal(generation.listenerCount(), 0)
  port.dispose()
})

test('the error-code table maps reads and writes without collapsing indeterminate outcomes', async () => {
  const generation = new FakeGeneration({ id: 1 })
  const fake = makeFakeNamespace()
  const port = new RemoteWorktreePort({ namespace: fake.namespace, generation })
  const cases: Array<{
    readonly error: unknown
    readonly code?: string
    readonly message: string
    readonly read: Record<string, unknown>
    readonly action: Record<string, unknown>
  }> = [
    {
      error: { code: 'remote-access/denied', message: 'denied' },
      code: 'remote-access/denied',
      message: 'denied',
      read: { kind: 'denied', message: 'denied' },
      action: { kind: 'denied', message: 'denied' },
    },
    {
      error: { code: 'gateway/invocation-unavailable', message: 'not mounted' },
      code: 'gateway/invocation-unavailable',
      message: 'not mounted',
      read: { kind: 'unavailable', message: 'not mounted' },
      action: { kind: 'unavailable', message: 'not mounted' },
    },
    {
      error: { code: 'gateway/unavailable', message: 'Host offline' },
      code: 'gateway/unavailable',
      message: 'Host offline',
      read: { kind: 'unavailable', message: 'Host offline' },
      action: { kind: 'unavailable', message: 'Host offline' },
    },
    {
      error: { code: 'gateway/cancelled', message: 'cancelled' },
      code: 'gateway/cancelled',
      message: 'cancelled',
      read: { kind: 'cancelled' },
      action: { kind: 'cancelled' },
    },
    {
      error: { code: 'worktreeUi/branch-exists', message: 'branch exists' },
      code: 'worktreeUi/branch-exists',
      message: 'branch exists',
      read: { kind: 'failed', code: 'worktreeUi/branch-exists', message: 'branch exists' },
      action: { kind: 'rejected', code: 'worktreeUi/branch-exists', message: 'branch exists' },
    },
    {
      error: { code: 'gateway/bad-request', message: 'bad arguments' },
      code: 'gateway/bad-request',
      message: 'bad arguments',
      read: { kind: 'failed', code: 'gateway/bad-request', message: 'bad arguments' },
      action: { kind: 'rejected', code: 'gateway/bad-request', message: 'bad arguments' },
    },
    {
      error: { code: 'gateway/internal', message: 'reply lost' },
      code: 'gateway/internal',
      message: 'reply lost',
      read: { kind: 'failed', code: 'gateway/internal', message: 'reply lost' },
      action: { kind: 'indeterminate', code: 'gateway/internal', message: 'reply lost' },
    },
    {
      error: { code: 'vendor/unknown', message: 'unknown code' },
      code: 'vendor/unknown',
      message: 'unknown code',
      read: { kind: 'failed', code: 'vendor/unknown', message: 'unknown code' },
      action: { kind: 'indeterminate', code: 'vendor/unknown', message: 'unknown code' },
    },
    {
      error: new Error('unclassified failure'),
      message: 'unclassified failure',
      read: { kind: 'failed', message: 'unclassified failure' },
      action: { kind: 'indeterminate', message: 'unclassified failure' },
    },
  ]
  for (const entry of cases) {
    fake.readResult = { ok: false, error: entry.error }
    fake.actionResult = { ok: false, error: entry.error }
    for (const read of readMethods(port)) {
      assert.deepEqual(await read(), entry.read, `read classification for ${entry.code ?? entry.message}`)
    }
    for (const action of actionMethods(port)) {
      assert.deepEqual(await action(), entry.action, `write classification for ${entry.code ?? entry.message}`)
    }
  }
  port.dispose()
})

test('thrown transport failures follow the same read and write classification', async () => {
  const generation = new FakeGeneration({ id: 1 })
  const fake = makeFakeNamespace()
  const port = new RemoteWorktreePort({ namespace: fake.namespace, generation })
  fake.readImpl = async () => {
    throw { code: 'gateway/internal', message: 'read transport died' }
  }
  fake.actionImpl = async () => {
    throw { code: 'gateway/internal', message: 'write transport died' }
  }
  assert.deepEqual(await port.revisit('session-1'),
    { kind: 'failed', code: 'gateway/internal', message: 'read transport died' })
  assert.deepEqual(await port.cancelWorktree('session-1'),
    { kind: 'indeterminate', code: 'gateway/internal', message: 'write transport died' })
  fake.readImpl = undefined
  fake.actionImpl = undefined
  fake.readResult = { ok: false, error: { code: 'gateway/cancelled', message: 'stopped' } }
  fake.actionResult = { ok: false, error: { code: 'gateway/cancelled', message: 'stopped' } }
  assert.deepEqual(await port.worktreeBases('session-1', ''), { kind: 'cancelled' })
  assert.deepEqual(await port.restoreWorktree('session-1'), { kind: 'cancelled' })
  port.dispose()
})

test('a generation change disposes follow streams and fences in-flight reads and writes', async () => {
  const generation = new FakeGeneration({ id: 1 })
  const fake = makeFakeNamespace()
  const port = new RemoteWorktreePort({ namespace: fake.namespace, generation })
  const handle = port.follow('session-1')
  const stream = fake.streams[0]!
  assert.ok(stream.callerSignal !== undefined)
  const iterator = handle[Symbol.asyncIterator]()
  stream.push(sampleState)
  assert.deepEqual(await iterator.next(), { done: false, value: sampleState })

  let resolveRead!: (result: RemoteReadResult<unknown>) => void
  fake.readImpl = () => new Promise<RemoteReadResult<unknown>>((resolve) => {
    resolveRead = resolve
  })
  const pendingRead = port.revisit('session-1')
  let resolveAction!: (result: RemoteReadResult<void>) => void
  fake.actionImpl = () => new Promise<RemoteReadResult<void>>((resolve) => {
    resolveAction = resolve
  })
  const pendingAction = port.cancelWorktree('session-1')

  generation.set({ id: 2 })
  assert.equal(stream.disposeCalls, 1)
  assert.equal(stream.callerSignal?.aborted, true)
  assert.equal(generation.listenerCount(), 0)
  assert.deepEqual(await iterator.next(), { done: true, value: undefined })
  resolveRead({ ok: true, value: sampleState })
  resolveAction({ ok: true, value: undefined })
  assert.deepEqual(await pendingRead, { kind: 'cancelled' })
  const action = await pendingAction
  assert.equal(action.kind, 'indeterminate')
  assert.equal('code' in action ? action.code : undefined, 'worktree/superseded')
  assert.equal('message' in action && typeof action.message === 'string' && action.message.length > 0, true)

  handle.dispose()
  port.dispose()
  assert.equal(stream.disposeCalls, 1, 'a superseded stream is disposed only once')
})

test('a rejected in-flight read and write after generation loss keep their fenced outcomes', async () => {
  const generation = new FakeGeneration({ id: 1 })
  const fake = makeFakeNamespace()
  const port = new RemoteWorktreePort({ namespace: fake.namespace, generation })
  let rejectRead!: (error: unknown) => void
  fake.readImpl = () => new Promise<RemoteReadResult<unknown>>((_resolve, reject) => {
    rejectRead = reject
  })
  const pendingRead = port.worktreeBases('session-1', '')
  let rejectAction!: (error: unknown) => void
  fake.actionImpl = () => new Promise<RemoteReadResult<void>>((_resolve, reject) => {
    rejectAction = reject
  })
  const pendingAction = port.requestWorktree('session-1', 'refs/heads/main', 'p4b-test')
  generation.set({ id: 2 })
  rejectRead(new Error('late read transport failure'))
  rejectAction(new Error('late write transport failure'))
  assert.deepEqual(await pendingRead, { kind: 'cancelled' })
  const action = await pendingAction
  assert.equal(action.kind, 'indeterminate')
  assert.equal('code' in action ? action.code : undefined, 'worktree/superseded')
  port.dispose()
})

test('caller abort, explicit disposal and port disposal release follow streams exactly once', async () => {
  const generation = new FakeGeneration({ id: 1 })
  const fake = makeFakeNamespace()
  const port = new RemoteWorktreePort({ namespace: fake.namespace, generation })
  const caller = new AbortController()
  const handle = port.follow('session-1', caller.signal)
  const stream = fake.streams[0]!
  caller.abort()
  assert.equal(stream.disposeCalls, 1)
  assert.equal(stream.callerSignal?.aborted, true)
  assert.equal(generation.listenerCount(), 0)
  handle.dispose()
  handle.dispose()
  port.dispose()
  assert.equal(stream.disposeCalls, 1)

  const secondGeneration = new FakeGeneration({ id: 1 })
  const secondFake = makeFakeNamespace()
  const second = new RemoteWorktreePort({ namespace: secondFake.namespace, generation: secondGeneration })
  const first = second.follow('session-1')
  const secondHandle = second.follow('session-2')
  assert.equal(secondGeneration.listenerCount(), 2)
  second.dispose()
  assert.equal(secondGeneration.listenerCount(), 0)
  assert.equal(secondFake.streams[0]!.disposeCalls, 1)
  assert.equal(secondFake.streams[1]!.disposeCalls, 1)
  first.dispose()
  secondHandle.dispose()
  second.dispose()
  assert.equal(secondFake.streams[0]!.disposeCalls, 1)
  assert.equal(secondFake.streams[1]!.disposeCalls, 1)
  assert.equal(second.available(), false)
  assert.equal((await second.follow('session-3')[Symbol.asyncIterator]().next()).done, true)
  assert.equal(secondFake.streams.length, 2)
  assert.equal((await second.revisit('session-3')).kind, 'unavailable')
  assert.equal((await second.cancelWorktree('session-3')).kind, 'unavailable')
})

test('absent namespace, disconnected generation and pre-aborted callers fail closed', async () => {
  const generation = new FakeGeneration(undefined)
  const fake = makeFakeNamespace()
  const port = new RemoteWorktreePort({ namespace: fake.namespace, generation })
  assert.equal(port.available(), true)
  assert.equal((await port.follow('session-1')[Symbol.asyncIterator]().next()).done, true)
  assert.equal(fake.calls.length, 0)
  assert.equal((await port.revisit('session-1')).kind, 'unavailable')
  assert.equal((await port.requestWorktree('session-1', null, null)).kind, 'unavailable')
  generation.set({ id: 1 })
  const preAborted = new AbortController()
  preAborted.abort()
  assert.equal((await port.follow('session-1', preAborted.signal)[Symbol.asyncIterator]().next()).done, true)
  assert.equal(fake.streams.length, 0)
  assert.deepEqual(await port.revisit('session-1', preAborted.signal), { kind: 'cancelled' })
  assert.deepEqual(await port.retryWorktree('session-1', true, preAborted.signal), { kind: 'cancelled' })

  const absent = new RemoteWorktreePort({ generation })
  assert.equal(absent.available(), false)
  assert.equal((await absent.follow('session-1')[Symbol.asyncIterator]().next()).done, true)
  assert.equal((await absent.worktreeBases('session-1', '')).kind, 'unavailable')
  assert.equal((await absent.stopCreation('session-1')).kind, 'unavailable')
  port.dispose()
  absent.dispose()
})

test('a namespace.follow failure is surfaced by iteration instead of swallowed', async () => {
  const generation = new FakeGeneration({ id: 1 })
  const fake = makeFakeNamespace()
  fake.onFollow = () => {
    throw { code: 'gateway/internal', message: 'follow endpoint failed' }
  }
  const port = new RemoteWorktreePort({ namespace: fake.namespace, generation })
  const handle = port.follow('session-1')
  await assert.rejects(async () => {
    for await (const _state of handle) {
      // The failed follow must not yield a fabricated state.
    }
  }, /follow endpoint failed/)
  handle.dispose()
  port.dispose()
})

test('synchronous abort and generation changes inside namespace.follow clean up the stream', async () => {
  const generation = new FakeGeneration({ id: 1 })
  const fake = makeFakeNamespace()
  fake.onFollow = (signal) => {
    generation.set({ id: 2 })
    return new FakeStream(signal)
  }
  const port = new RemoteWorktreePort({ namespace: fake.namespace, generation })
  const handle = port.follow('session-1')
  const stream = fake.streams[0]!
  assert.equal(stream.disposeCalls, 1)
  assert.equal(stream.callerSignal?.aborted, true)
  assert.equal(generation.listenerCount(), 0)
  handle.dispose()
  port.dispose()
  assert.equal(stream.disposeCalls, 1)

  const abortGeneration = new FakeGeneration({ id: 1 })
  const abortFake = makeFakeNamespace()
  const caller = new AbortController()
  abortFake.onFollow = (signal) => {
    caller.abort()
    return new FakeStream(signal)
  }
  const abortPort = new RemoteWorktreePort({ namespace: abortFake.namespace, generation: abortGeneration })
  const abortHandle = abortPort.follow('session-1', caller.signal)
  const abortStream = abortFake.streams[0]!
  assert.equal(abortStream.disposeCalls, 1)
  assert.equal(abortStream.callerSignal?.aborted, true)
  assert.equal(abortGeneration.listenerCount(), 0)
  abortHandle.dispose()
  abortPort.dispose()
  assert.equal(abortStream.disposeCalls, 1)
})

test('a synchronous generation change during subscribe cleans up without leaking the listener', async () => {
  const generation = new SynchronousSubscribeGeneration()
  const fake = makeFakeNamespace()
  const port = new RemoteWorktreePort({ namespace: fake.namespace, generation })
  const handle = port.follow('session-1')
  const stream = fake.streams[0]!
  assert.equal(stream.disposeCalls, 1)
  assert.equal(stream.callerSignal?.aborted, true)
  assert.equal(generation.listenerCount(), 0)
  handle.dispose()
  port.dispose()
  assert.equal(stream.disposeCalls, 1)
})
