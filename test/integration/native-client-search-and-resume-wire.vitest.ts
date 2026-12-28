import assert from 'node:assert/strict'
import { test } from 'vitest'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  LlmAdapter,
  MessageId,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { NativeReadFailure } from '../../src/app/remote-process/native-client.ts'
import {
  executeNativeSessionSearch,
  type NativeSessionSearchAdmission,
  type NativeSessionSearchDeps,
} from '../../src/app/remote-process/native-client-search.ts'
import {
  executeNativeResumeQueue,
} from '../../src/app/remote-process/native-client-write-result.ts'
import { RemotePendingInputReader } from '../../src/runtime/remote/pending-input-reader-remote.ts'
import {
  remoteFailureCode,
  remoteFailureMessage,
} from '../../src/runtime/remote/write-failure.ts'
import { isRemoteBusinessRefusalCode } from '../../src/runtime/write-outcome.ts'
import { createRemoteClientRuntime, type RemoteClientRuntime } from '../support/m3-inprocess/client-runtime.ts'
import { createRemoteHostRuntime } from '../support/m3-inprocess/host-runtime.ts'
import {
  createRemoteApplicationHostFixture,
  testLifecycle,
  waitFor,
} from '../support/remote-application-fixture.ts'

function readFailure(error: unknown, officialMessage: boolean): NativeReadFailure {
  const code = remoteFailureCode(error)
  const business = isRemoteBusinessRefusalCode(code)
  const failure = {
    code: code !== undefined && (business || code.startsWith('gateway/')) ? code : 'NATIVE_READ_UNAVAILABLE',
    message: officialMessage ? remoteFailureMessage(error) : 'The authoritative read is unavailable.',
  }
  return business ? { kind: 'rejected', ...failure } : { kind: 'unavailable', ...failure }
}

function createSearchDeps(
  client: RemoteClientRuntime,
  lifetime: AbortController,
): NativeSessionSearchDeps {
  return {
    readFailure,
    admitRootRead(signal) {
      if (lifetime.signal.aborted) {
        return { kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.' }
      }
      if (signal?.aborted === true) {
        return {
          kind: 'not-dispatched',
          code: 'NATIVE_READ_NOT_DISPATCHED',
          message: 'The read was cancelled before dispatch.',
        }
      }
      const generation = client.connection.generation.getSnapshot()
      if (generation === undefined) {
        return {
          kind: 'unavailable',
          code: 'NATIVE_DISCONNECTED',
          message: 'No authenticated Host generation is current.',
        }
      }
      const invalidation = new AbortController()
      const unsubscribe = client.connection.generation.subscribe(() => {
        if (!Object.is(generation, client.connection.generation.getSnapshot())) {
          invalidation.abort(new Error('native-client: read generation changed'))
        }
      })
      const combined = signal === undefined
        ? AbortSignal.any([lifetime.signal, invalidation.signal])
        : AbortSignal.any([lifetime.signal, signal, invalidation.signal])
      const admission: NativeSessionSearchAdmission = {
        generation,
        signal: combined,
        callerAborted: () => signal?.aborted === true,
        release: unsubscribe,
      }
      return admission
    },
    rootReadInterruption(admission) {
      if (lifetime.signal.aborted) {
        return { kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.' }
      }
      if (!Object.is(admission.generation, client.connection.generation.getSnapshot())) {
        return {
          kind: 'stale',
          code: 'NATIVE_GENERATION_STALE',
          message: 'The result belongs to a replaced Connection generation.',
        }
      }
      if (admission.callerAborted()) {
        return {
          kind: 'unavailable',
          code: 'NATIVE_READ_CANCELLED',
          message: 'The read was cancelled by the caller.',
        }
      }
      return undefined
    },
    searchStream: (request, signal) => client.remote.session.searchStream(request, signal),
  }
}

const SEARCH_NEEDLE = 'native-search-wire-unique-needle'
const ALPHA = 'native-search-wire-alpha'
const BETA = 'native-search-wire-beta'
const GAMMA = 'native-search-wire-gamma'
const ARCHIVED = 'native-search-wire-archived'

async function seedSession(
  host: Awaited<ReturnType<typeof createRemoteApplicationHostFixture>>,
  id: string,
): Promise<void> {
  const session = await createLiveSession(host.ctx, { id: SessionId(id), meta: { cwd: host.anchorDir } })
  session.append('turn/start', { turn: 1 })
  session.append('user/message', {
    id: MessageId(`native-search-wire-${id}-user`),
    role: 'user',
    content: [{ type: 'text', text: `${SEARCH_NEEDLE} unique content for ${id}` }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
}

test('the real Host searchStream serves native search filters, continuation and progress state', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'native-client-search-wire', { searchMaxLimit: 2 })
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  life.defer(() => client.dispose())
  const lifetime = new AbortController()
  life.defer(() => lifetime.abort())

  for (const id of [ALPHA, BETA, GAMMA, ARCHIVED]) await seedSession(host, id)
  const registry = host.ctx.get('workspaceRegistry') as unknown as {
    archiveSession(id: unknown): Promise<void>
    archivedSessionIds: readonly unknown[]
  }
  await registry.archiveSession(SessionId(ARCHIVED))
  assert.ok(registry.archivedSessionIds.includes(SessionId(ARCHIVED)),
    'the real registry lists the archived Session')

  const deps = createSearchDeps(client, lifetime)
  const defaultResult = await executeNativeSessionSearch(SEARCH_NEEDLE, undefined, deps)
  assert.equal(defaultResult.kind, 'ok', JSON.stringify(defaultResult))
  if (defaultResult.kind !== 'ok') throw new Error('unreachable')
  const page1 = defaultResult.value
  assert.equal(page1.available, true)
  assert.equal(page1.hasMore, true)
  assert.equal(typeof page1.complete, 'boolean')
  assert.ok(page1.progressState === undefined
    || page1.progressState === 'indexing'
    || page1.progressState === 'settled'
    || page1.progressState === 'failed')
  assert.ok(page1.items.length > 0 && page1.items.length <= 2)
  const page1Ids = page1.items.map(item => item.sessionId)

  const onlyArchived = await executeNativeSessionSearch(SEARCH_NEEDLE, { archived: 'only' }, deps)
  assert.equal(onlyArchived.kind, 'ok', JSON.stringify(onlyArchived))
  if (onlyArchived.kind !== 'ok') throw new Error('unreachable')
  assert.deepEqual(onlyArchived.value.items.map(item => item.sessionId), [ARCHIVED])

  const excludedArchived = await executeNativeSessionSearch(SEARCH_NEEDLE, { archived: 'exclude' }, deps)
  assert.equal(excludedArchived.kind, 'ok', JSON.stringify(excludedArchived))
  if (excludedArchived.kind !== 'ok') throw new Error('unreachable')
  assert.ok(excludedArchived.value.items.length > 0)
  assert.ok(excludedArchived.value.items.every(item => item.sessionId !== ARCHIVED))
  assert.ok(excludedArchived.value.items.every(item => [ALPHA, BETA, GAMMA].includes(item.sessionId)))

  const continuation = await executeNativeSessionSearch(SEARCH_NEEDLE, {
    archived: 'include',
    expanded: true,
    seen: page1Ids,
    continuation: true,
  }, deps)
  assert.equal(continuation.kind, 'ok', JSON.stringify(continuation))
  if (continuation.kind !== 'ok') throw new Error('unreachable')
  const page2Ids = continuation.value.items.map(item => item.sessionId)
  assert.ok(page2Ids.length > 0)
  assert.ok(page2Ids.every(id => !page1Ids.includes(id)), 'continuation omits already seen Sessions')
  const combined = [...page1Ids, ...page2Ids]
  assert.equal(new Set(combined).size, combined.length, 'the pages contain no duplicate Sessions')
  assert.deepEqual([...combined].sort(), [ALPHA, BETA, GAMMA, ARCHIVED].sort())
})

/** One scripted streaming model request held at a per-call gate. */
class GatedStreamingLlmAdapter extends LlmAdapter {
  readonly started: number[] = []
  readonly completed: string[] = []
  private calls = 0
  private readonly gates = new Map<number, () => void>()

  releaseCall(index: number): void {
    this.gates.get(index)?.()
  }

  releaseAll(): void {
    for (const release of this.gates.values()) release()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  override listModels(provider: string): Promise<Array<{ provider: string; id: string; name: string }>> {
    return Promise.resolve([{ provider, id: 'smoke', name: 'smoke' }])
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const index = this.calls
    this.calls += 1
    this.started.push(index)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    this.gates.set(index, release)
    await new Promise<void>((resolve, reject) => {
      const signal = options.signal
      const onAbort = (): void => { reject(new Error('cancelled')) }
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      gate.then(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, reject)
    })
    const text = index === 0 ? 'first answer' : `resumed answer ${index}`
    this.completed.push(text)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function contentText(content: readonly unknown[]): string {
  return content
    .map(block => {
      if (typeof block !== 'object' || block === null) return ''
      const value = block as { readonly type?: unknown; readonly text?: unknown }
      return value.type === 'text' && typeof value.text === 'string' ? value.text : ''
    })
    .join('')
}

test('the real Host resumeQueue wakes a stopped queue, refuses one-shot children and accepts an idle empty queue', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const llm = new GatedStreamingLlmAdapter()
  const host = await createRemoteApplicationHostFixture(life, 'native-client-search-and-resume-wire', {
    llmAdapter: llm,
    beforeHostRuntime: async (ctx) => {
      await ctx.plugin(SubagentRuntime)
    },
  })
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  life.defer(() => client.dispose())
  const lifetime = new AbortController()
  life.defer(() => lifetime.abort())
  life.defer(() => { llm.releaseAll() })

  const mainId = 'native-search-wire-main'
  const mainSessionId = SessionId(mainId)
  const hostAgent = await host.harness.create(
    mainSessionId,
    { provider: 'smoke', model: 'smoke' } as never,
    { cwd: host.anchorDir },
  )
  const hostEvents = (): readonly { readonly type?: string; readonly data?: unknown }[] =>
    hostAgent.session.snapshotEvents() as readonly { readonly type?: string; readonly data?: unknown }[]
  const assistantTexts = (): string[] => hostEvents()
    .filter(event => event.type === 'assistant/message')
    .map(event => JSON.stringify(event.data ?? {}))

  const mainRef = client.sessions.retain(mainSessionId, { source: 'tuiMainView' })
  await mainRef.ready
  life.defer(() => { mainRef.release() })
  const binding = client.sessions.binding(mainSessionId)
  assert.ok(binding !== undefined, 'the retained main Session binding must be live')
  const session = binding.session
  const generation = client.connection.generation
  const reader = new RemotePendingInputReader(client.sessions, generation)

  const firstPrompt = await session.prompt([{ type: 'text', text: 'first human prompt' }], 'queue')
  assert.equal(firstPrompt.ok, true, 'the first prompt must be accepted')
  await waitFor('the first held model stream starts', () => llm.started.length >= 1)
  await waitFor('the first turn is running on the Client projection', () => reader.snapshot(mainId)?.running === true)
  const queuedPrompt = await session.prompt(
    [{ type: 'text', text: 'queued follow-up while cancelled' }],
    'queue',
  )
  assert.equal(queuedPrompt.ok, true, 'the queued follow-up must be accepted into the inbox')
  await waitFor('the queued follow-up appears in the inbox projection', () => {
    const snapshot = reader.snapshot(mainId)
    return snapshot !== undefined
      && snapshot.items.some(item => item.placement === 'queued'
        && contentText(item.content) === 'queued follow-up while cancelled')
  })
  const cancelOutcome = await session.cancel()
  assert.equal(cancelOutcome.ok, true, 'the official cancel is accepted')
  await waitFor('the cancelled turn settles idle while the queued row remains', () => {
    const snapshot = reader.snapshot(mainId)
    return snapshot !== undefined
      && snapshot.running === false
      && snapshot.items.some(item => item.placement === 'queued'
        && contentText(item.content) === 'queued follow-up while cancelled')
  })
  assert.equal(llm.started.length, 1, 'cancel never auto-resumes the parked queue')

  const accepted = await executeNativeResumeQueue({
    signal: lifetime.signal,
    resumeQueue: () => session.resumeQueue(),
  })
  assert.deepEqual(accepted, { kind: 'accepted', value: undefined })
  assert.equal(llm.completed.length, 0, 'accepted is wake admission, not Turn completion')
  assert.equal(assistantTexts().length, 0, 'no assistant reply exists before the gate is released')
  await waitFor('the resumed model request starts and waits at its gate', () => llm.started.length >= 2)
  assert.equal(llm.completed.length, 0, 'the resumed model call is still held after acceptance')
  llm.releaseCall(1)
  await waitFor('the resumed turn writes the durable assistant reply', () =>
    assistantTexts().some(text => text.includes('resumed answer 1')))
  await waitFor('the resumed turn drains the queued row and returns idle', () => {
    const snapshot = reader.snapshot(mainId)
    return snapshot !== undefined
      && snapshot.running === false
      && !snapshot.items.some(item => item.placement === 'queued')
  })
  assert.deepEqual(llm.completed, ['resumed answer 1'])

  const childId = SessionId('native-search-wire-one-shot-child')
  const child = await host.harness.create(
    childId,
    { provider: 'smoke', model: 'smoke' } as never,
    {
      cwd: host.anchorDir,
      origin: 'subagent',
      parentSession: mainSessionId,
      delegationDepth: 1,
    } as never,
  )
  child.session.append('subagent/descriptor', {
    version: 3,
    mode: 'one-shot',
    provider: 'in-process-test',
    label: 'one-shot child',
  } as never)
  const childRef = client.sessions.retain(
    { parentSessionId: mainSessionId, childSessionId: childId, mode: 'one-shot' },
    { source: 'tuiChildView' },
  )
  await childRef.ready
  life.defer(() => { childRef.release() })
  const childBinding = client.sessions.binding(childId)
  assert.ok(childBinding !== undefined, 'the one-shot child binding must be live')
  const childResult: Awaited<ReturnType<typeof executeNativeResumeQueue>> = await executeNativeResumeQueue({
    signal: lifetime.signal,
    resumeQueue: () => childBinding.session.resumeQueue(),
  })
  assert.equal(childResult.kind, 'rejected', JSON.stringify(childResult))
  if (childResult.kind === 'rejected') {
    assert.equal(childResult.code, 'session/agent-busy',
      'the Host refuses one-shot children through the official subagent ownership error')
    assert.match(childResult.message, /owned by subagent routing/u)
  }
  assert.equal(llm.started.length, 2, 'the refused one-shot wake starts no model request')

  const startedBeforeIdle = llm.started.length
  const eventsBeforeIdle = hostEvents().length
  const idleResume = await executeNativeResumeQueue({
    signal: lifetime.signal,
    resumeQueue: () => session.resumeQueue(),
  })
  assert.deepEqual(idleResume, { kind: 'accepted', value: undefined })
  // Event-loop observation: an idle empty wake must not schedule a model call or append durable events.
  await new Promise<void>(resolve => { setImmediate(resolve) })
  assert.equal(llm.started.length, startedBeforeIdle, 'an idle empty wake starts no model request')
  assert.equal(hostEvents().length, eventsBeforeIdle, 'an idle empty wake appends no spurious events')
})
