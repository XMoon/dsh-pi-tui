import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ClientRemote } from '@deepseek-ai/dsh-api-gateway/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  TerminalEnvironment,
  TerminalFrame,
  TerminalInput,
  WebTerminalId,
  WebTerminalInfo,
} from '@deepseek-ai/dsh-api-terminal-controller/types'
import { RemoteTerminalPort } from '../../../src/runtime/remote/terminal-remote.ts'
import { SupersededReadError } from '../../../src/runtime/read-error.ts'
import type {
  RemoteConnectionGeneration,
  RemoteConnectionGenerationSource,
} from '../../../src/runtime/remote/session-reader-remote.ts'

type QueueItem<T> =
  | { readonly kind: 'value'; readonly value: T }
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

class FakeHandle<T> implements AsyncIterable<T> {
  disposeCalls = 0
  readonly sent: unknown[] = []
  private ended = false
  private readonly queue: QueueItem<T>[] = []
  private wake: (() => void) | undefined

  constructor(readonly signal: AbortSignal | undefined) {}

  push(value: T): void {
    this.queue.push({ kind: 'value', value })
    this.release()
  }

  fail(error: unknown): void {
    this.queue.push({ kind: 'error', error })
    this.release()
  }

  end(): void {
    if (this.ended) return
    this.ended = true
    this.queue.push({ kind: 'done' })
    this.release()
  }

  send(item: unknown): void {
    this.sent.push(item)
  }

  dispose(): void {
    this.disposeCalls += 1
    this.end()
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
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

const TERMINAL_ID = 'terminal-1' as WebTerminalId
const INPUT_WINDOW = { maxBytes: 1024, frameOverheadBytes: 16 }

const ENVIRONMENT: TerminalEnvironment = {
  cwd: '/workspace',
  maxInputBytes: 4096,
  maxBufferedBytes: 8192,
  maxCols: 120,
  maxRows: 40,
  scrollback: 1000,
}

function terminalInfo(overrides: Partial<WebTerminalInfo> = {}): WebTerminalInfo {
  return {
    id: TERMINAL_ID,
    title: 'Build',
    shell: { path: '/bin/sh', args: [], name: 'sh' },
    cwd: '/workspace',
    cols: 80,
    rows: 24,
    state: 'running',
    exitCode: null,
    origin: 'agent',
    control: 'agent',
    ...overrides,
  }
}

function ok<T>(value: T): RemoteResult<T> {
  return { ok: true, value }
}

interface NamespaceFixture {
  readonly namespace: ClientRemote['terminal']
  readonly watches: FakeHandle<WebTerminalInfo[]>[]
  readonly attaches: FakeHandle<TerminalFrame>[]
  readonly calls: string[]
  readonly environmentResult: RemoteResult<TerminalEnvironment>[]
}

function createNamespace(): NamespaceFixture {
  const watches: FakeHandle<WebTerminalInfo[]>[] = []
  const attaches: FakeHandle<TerminalFrame>[] = []
  const calls: string[] = []
  const environmentResult: RemoteResult<TerminalEnvironment>[] = [ok(ENVIRONMENT)]
  const namespace = {
    environment: async (_sessionId: unknown, _signal?: AbortSignal) => {
      calls.push('environment')
      return environmentResult.shift() ?? ok(ENVIRONMENT)
    },
    shells: async () => {
      calls.push('shells')
      return ok([])
    },
    list: async () => {
      calls.push('list')
      return ok([terminalInfo()])
    },
    create: async () => {
      calls.push('create')
      return ok(terminalInfo())
    },
    watch: (_sessionId: unknown, signal?: AbortSignal) => {
      calls.push('watch')
      const handle = new FakeHandle<WebTerminalInfo[]>(signal)
      watches.push(handle)
      return handle
    },
    attach: (_sessionId: unknown, _id: unknown, signal?: AbortSignal) => {
      calls.push('attach')
      const handle = new FakeHandle<TerminalFrame>(signal)
      attaches.push(handle)
      return handle
    },
    handBack: async () => {
      calls.push('handBack')
      return ok('returned')
    },
    close: async () => {
      calls.push('close')
      return ok(undefined)
    },
  } as unknown as ClientRemote['terminal']
  return { namespace, watches, attaches, calls, environmentResult }
}

test('watch and attach streams abort and dispose handles on caller abort, generation change and dispose', () => {
  const generation = new FakeGeneration({ id: 1 })
  const fake = createNamespace()
  const port = new RemoteTerminalPort(fake.namespace, generation)

  const callerAbort = new AbortController()
  port.watch('session-1', callerAbort.signal)
  const watched = fake.watches[0]!
  assert.equal(watched.disposeCalls, 0)
  callerAbort.abort()
  assert.equal(watched.signal?.aborted, true, 'the caller abort reaches the official stream signal')
  assert.equal(watched.disposeCalls, 1, 'the underlying watch handle is disposed on caller abort')

  port.attach('session-1', TERMINAL_ID, new AbortController().signal)
  const attached = fake.attaches[0]!
  generation.set({ id: 2 })
  assert.equal(attached.signal?.aborted, true, 'a generation change aborts the attach stream signal')
  assert.equal(attached.disposeCalls, 1, 'a generation change disposes the underlying attach handle')

  port.watch('session-1', new AbortController().signal)
  const lastWatch = fake.watches[1]!
  port.dispose()
  assert.equal(lastWatch.signal?.aborted, true, 'dispose aborts active watch streams')
  assert.equal(lastWatch.disposeCalls, 1, 'dispose releases active watch handles')
  assert.equal(generation.listenerCount(), 0, 'dispose removes the generation subscription')
})

test('a naturally completed or failed stream is unregistered and its handle is disposed', async () => {
  const generation = new FakeGeneration({ id: 1 })
  const fake = createNamespace()
  const port = new RemoteTerminalPort(fake.namespace, generation)

  const iterator = port.watch('session-1', new AbortController().signal)[Symbol.asyncIterator]()
  const handle = fake.watches[0]!
  const terminal = terminalInfo()
  handle.push([terminal])
  assert.deepEqual((await iterator.next()).value, [terminal])
  handle.end()
  assert.equal((await iterator.next()).done, true)
  assert.equal(handle.disposeCalls, 1, 'stream completion disposes the underlying handle')

  const attach = port.attach('session-1', TERMINAL_ID, new AbortController().signal)
  const attachIterator = attach[Symbol.asyncIterator]()
  const attachHandle = fake.attaches[0]!
  const pending = attachIterator.next()
  attachHandle.fail(new Error('carrier lost'))
  await assert.rejects(pending, /carrier lost/)
  assert.equal(attachHandle.disposeCalls, 1, 'a stream failure still disposes the underlying handle')
  generation.set({ id: 2 })
  assert.equal(attachHandle.disposeCalls, 1, 'already-closed streams are not disposed twice')
})

test('unary calls reject superseded generations, missing namespaces and disposed ports', async () => {
  const generation = new FakeGeneration({ id: 1 })
  let resolveEnvironment!: (result: RemoteResult<TerminalEnvironment>) => void
  const fake = createNamespace()
  ;(fake.namespace as unknown as {
    environment: () => Promise<RemoteResult<TerminalEnvironment>>
  }).environment = () => new Promise((resolve) => {
    resolveEnvironment = resolve
  })
  const port = new RemoteTerminalPort(fake.namespace, generation)
  const pending = port.environment('session-1')
  generation.set({ id: 2 })
  resolveEnvironment(ok(ENVIRONMENT))
  await assert.rejects(pending, (error: unknown) => error instanceof SupersededReadError)

  generation.set(undefined)
  await assert.rejects(port.list('session-1'), /not connected to a Host/u)

  generation.set({ id: 3 })
  port.dispose()
  await assert.rejects(port.close('session-1', TERMINAL_ID), /disposed/u)

  const missing = new RemoteTerminalPort(undefined, new FakeGeneration({ id: 4 }))
  await assert.rejects(missing.shells('session-1'), /not mounted/u)
})

test('unary refusals rethrow the official RemoteResult error unchanged', async () => {
  const failure = new Error('terminal unavailable')
  const fake = createNamespace()
  fake.environmentResult.splice(0, 1, { ok: false, error: failure as never })
  const port = new RemoteTerminalPort(fake.namespace, new FakeGeneration({ id: 1 }))
  await assert.rejects(port.environment('session-1'), (error: unknown) => error === failure)
  assert.deepEqual(fake.calls, ['environment'])
})

test('unary operations forward arguments and return official values', async () => {
  const fake = createNamespace()
  const port = new RemoteTerminalPort(fake.namespace, new FakeGeneration({ id: 1 }))
  const terminal = terminalInfo()
  assert.deepEqual(await port.environment('session-1'), ENVIRONMENT)
  assert.deepEqual(await port.shells('session-1'), [])
  assert.deepEqual(await port.list('session-1'), [terminal])
  assert.equal((await port.create('session-1', {
    id: TERMINAL_ID,
    cols: 80,
    rows: 24,
    shellPath: '/bin/sh',
  })).id, TERMINAL_ID)
  assert.equal(await port.handBack('session-1', TERMINAL_ID, false), 'returned')
  await port.close('session-1', TERMINAL_ID)
  assert.deepEqual(fake.calls, ['environment', 'shells', 'list', 'create', 'handBack', 'close'])
})
