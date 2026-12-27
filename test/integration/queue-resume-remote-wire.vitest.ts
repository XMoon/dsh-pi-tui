/**
 * Stopped-queue recovery over the REAL in-process official Host/Client wire.
 *
 * REAL: the remote Host fixture (AgentLoop, SessionController, Gateway,
 * Session persistence/projections), the in-process carrier, the official
 * Client runtime, `RemoteSessionWriter`/`RemotePendingInputReader`, and the
 * application-level `QueueManagerController`.
 * ABSENT: physical terminal, real user DSH_HOME, real model provider. The LLM
 * adapter is a gated streaming stand-in: the Host still appends real Agent
 * events and the wire carries them; only the model itself is scripted.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  LlmAdapter,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { createRemoteClientRuntime } from '../support/m3-inprocess/client-runtime.ts'
import { createRemoteHostRuntime } from '../support/m3-inprocess/host-runtime.ts'
import {
  createRemoteApplicationHostFixture,
  testPromptSerializer,
  testLifecycle,
  waitFor,
} from '../support/remote-application-fixture.ts'
import { RemotePendingInputReader } from '../../src/runtime/remote/pending-input-reader-remote.ts'
import {
  RemoteSessionWriter,
  type RemoteWriteSessionsSource,
} from '../../src/runtime/remote/session-writer-remote.ts'
import { QueueManagerController } from '../../src/app/queue/manager.ts'
import { queueTextOf } from '../../src/app/surface/pending-presentation.ts'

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

test('resumeQueue over the real Remote wire consumes a cancelled queue and fences one-shot, unbound, empty and generation-replaced targets', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const llm = new GatedStreamingLlmAdapter()
  const host = await createRemoteApplicationHostFixture(life, 'queue-resume-remote-wire', {
    llmAdapter: llm,
    beforeHostRuntime: async (ctx) => {
      // The official subagent owner registers the `subagent` identity
      // projection the Host queue-mutable fence folds the one-shot descriptor
      // through.
      await ctx.plugin(SubagentRuntime)
    },
  })
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  life.defer(async () => {
    await client.dispose()
    await hostRuntime.dispose()
  })
  life.defer(() => { llm.releaseAll() })

  const mainId = 'queue-resume-main'
  const mainSessionId = SessionId(mainId)
  const hostAgent = await host.harness.create(
    mainSessionId,
    { provider: 'smoke', model: 'smoke' } as never,
    { cwd: host.anchorDir },
  )
  const hostAgents = host.ctx.get('agents') as unknown as {
    get(id: SessionId): typeof hostAgent | undefined
  }
  assert.equal(hostAgents.get(mainSessionId), hostAgent, 'the Host Agent must be live for the created Session')
  const hostEvents = (): readonly { readonly type?: string; readonly data?: unknown }[] =>
    hostAgent.session.snapshotEvents() as readonly { readonly type?: string; readonly data?: unknown }[]
  const assistantTexts = (): string[] => hostEvents()
    .filter(event => event.type === 'assistant/message')
    .map(event => JSON.stringify(event.data ?? {}))
  const userTexts = (): string[] => hostEvents()
    .filter(event => event.type === 'user/message'
      && (event.data as { readonly source?: { readonly kind?: unknown } } | undefined)?.source?.kind === 'user')
    .map(event => contentText((event.data as { readonly content?: readonly unknown[] } | undefined)?.content ?? []))

  const mainRef = client.sessions.retain(mainSessionId, { source: 'tuiMainView' })
  await mainRef.ready
  life.defer(() => { mainRef.release() })
  const binding = client.sessions.binding(mainSessionId)
  assert.ok(binding !== undefined, 'the retained main Session binding must be live')
  const session = binding.session

  const generation = client.connection.generation
  const reader = new RemotePendingInputReader(client.sessions, generation)
  const writer = new RemoteSessionWriter(client.sessions, generation, testPromptSerializer)

  // Start a real turn held at its model gate, then insert one queued follow-up.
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

  const cancelOutcome = await writer.cancel(mainId)
  assert.deepEqual(cancelOutcome, { kind: 'committed', value: undefined },
    'the real cancel is accepted while keeping the inbox')
  await waitFor('the cancelled turn settles idle while the queued row remains', () => {
    const snapshot = reader.snapshot(mainId)
    return snapshot !== undefined
      && snapshot.running === false
      && snapshot.items.some(item => item.placement === 'queued'
        && contentText(item.content) === 'queued follow-up while cancelled')
  })
  assert.equal(llm.started.length, 1, 'cancel never auto-resumes the parked queue')

  // Generation replacement observed while resolving the binding: the writer
  // must cancel the wake before dispatch and release its temporary pin.
  let flipped = false
  let borrows = 0
  const fencingGeneration = {
    getSnapshot: () => {
      const snapshot = generation.getSnapshot()
      if (snapshot === undefined) return undefined
      return flipped ? { id: 'queue-resume-replacement-generation' } : snapshot
    },
    subscribe: (listener: () => void) => generation.subscribe(listener),
  }
  const fencingSessions: RemoteWriteSessionsSource = {
    retain: (target, options) => client.sessions.retain(target as never, options as never),
    binding: (id) => {
      const found = client.sessions.binding(id as SessionId)
      if (found !== undefined) {
        borrows += 1
        if (borrows === 1) flipped = true
      }
      return found as never
    },
  }
  const fencedWriter = new RemoteSessionWriter(fencingSessions, fencingGeneration, testPromptSerializer)
  const fencedOutcome = await fencedWriter.resumeQueue(mainId)
  assert.deepEqual(fencedOutcome, { kind: 'cancelled' },
    'a replaced Connection generation cancels resumeQueue before dispatch')
  assert.equal(llm.started.length, 1, 'no Host wake or second model call is dispatched after the generation flip')
  assert.equal(reader.snapshot(mainId)?.running, false, 'the stopped Session stays idle after the fenced attempt')
  assert.equal(reader.snapshot(mainId)?.items.some(item => item.placement === 'queued'), true,
    'the queued occurrence stays parked after the fenced attempt')
  assert.equal(client.sessions.retainInfo(mainSessionId).getSnapshot().retainedBy?.tuiOperation, undefined,
    'the cancelled resolve releases its temporary pin')

  // The application controller sees the idle parked queue as resumable and
  // wakes it through the real writer. Host admission settles while the second
  // model request is still held: `committed` is acceptance, not completion.
  const tasks: Promise<void>[] = []
  const refreshes: number[] = []
  const controller = new QueueManagerController({
    reader,
    writer,
    captureSessionId: () => mainId,
    captureSubject: () => ({ owner: mainId }),
    isSubjectCurrent: token => (token as { owner?: string }).owner === mainId,
    captureScope: () => ({ sessionId: mainId } as never),
    isScopeCurrent: () => true,
    isViewing: () => false,
    withWriter: async (_scope, task) => await task(),
    beginClientWrite: () => () => {},
    runOwned: (_label, task) => { tasks.push(task()) },
    refreshPendingInput: () => { refreshes.push(1) },
    notify: () => {},
    textOf: content => queueTextOf(content as readonly ContentBlock[]),
  })
  controller.attach({ present: () => {}, retire: () => {} })
  const drain = async (): Promise<void> => {
    while (tasks.length > 0) {
      const task = tasks.shift()
      if (task !== undefined) await task
    }
  }
  assert.deepEqual(controller.open(), { opened: true })
  await waitFor('the controller projects the stopped queue as resumable', () => controller.view().canResume)
  assert.equal(controller.view().running, false)
  assert.equal(controller.view().rows.length, 1)

  controller.resume()
  assert.equal(controller.view().pending, true, 'resume owns the single-flight pending gate synchronously')
  await drain()
  await waitFor('the resumed model request starts and waits at its gate', () => llm.started.length >= 2)
  assert.equal(controller.view().pending, false)
  assert.deepEqual(controller.view().notice, { text: 'Queue resume requested', kind: 'info' })
  assert.equal(refreshes.length, 1, 'a committed resume refreshes the shared pending projection')
  assert.equal(llm.completed.length, 0, 'the resumed model work is still gated at Host admission')
  assert.equal(assistantTexts().length, 0, 'no terminal assistant output exists yet: accepted is not terminal')
  await waitFor('the resumed turn runs on the Client projection', () => reader.snapshot(mainId)?.running === true)
  assert.equal(controller.view().canResume, false, 'a running Session is no longer resumable')

  llm.releaseCall(1)
  await waitFor('the resumed turn completes and the queue drains', () => {
    const snapshot = reader.snapshot(mainId)
    return snapshot !== undefined
      && snapshot.running === false
      && !snapshot.items.some(item => item.placement === 'queued')
  })
  await waitFor('the durable assistant reply is written', () =>
    assistantTexts().some(text => text.includes('resumed answer 1')))
  assert.deepEqual(llm.completed, ['resumed answer 1'], 'the cancelled first model request never produced an answer')
  assert.deepEqual(userTexts(), ['first human prompt', 'queued follow-up while cancelled'],
    'the resumed queue runs in original order without inserting another user message')

  // Empty idle queue: the controller refuses synchronously and dispatches no RPC.
  assert.equal(controller.view().canResume, false)
  const tasksBeforeEmpty = tasks.length
  controller.resume()
  assert.deepEqual(controller.view().notice, { text: 'No queued messages to resume', kind: 'info' })
  assert.equal(tasks.length, tasksBeforeEmpty, 'an empty idle queue creates no owned writer task')
  assert.equal(llm.started.length, 2, 'an empty queue resume dispatches no Host wake')

  // Unbound Session: the adapter proves session/not-found before any retain.
  const unbound = await writer.resumeQueue('queue-resume-unbound')
  assert.equal(unbound.kind, 'rejected')
  if (unbound.kind === 'rejected') assert.equal(unbound.error.code, 'session/not-found')

  // Real one-shot subagent child: Host queue-mutable fence refuses the wake.
  const childId = SessionId('queue-resume-one-shot-child')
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
  const childOutcome = await writer.resumeQueue(String(childId))
  assert.equal(childOutcome.kind, 'rejected', 'a one-shot subagent child is refused by Host routing')
  if (childOutcome.kind === 'rejected') {
    assert.equal(childOutcome.error.code, 'session/agent-busy')
    assert.match(childOutcome.error.message, /owned by subagent routing/u)
  }
  assert.equal(llm.started.length, 2, 'the refused one-shot wake starts no model request')
})
