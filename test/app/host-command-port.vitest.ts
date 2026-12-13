/**
 * Contract tests for the Direct Host command execution port (D2.1). Claim
 * precedence remains in the runner; this seam must forward the selected full
 * line, existing attachments, live session identity and cancellation signal.
 * @module @xmoon76/dsh-pi-tui/host-command-port.test
 */

import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { DirectHostCommandPort, type HostContextLike } from '../../src/runtime/direct/host-command-direct.ts'

function host(services: unknown, live: Map<string, { session: { id: string } }>): HostContextLike {
  return {
    get(name: string): unknown {
      if (name === 'commands') return services
      return undefined
    },
  }
}

test('forwards the full selected line, attachments, signal and current live Agent on each call', async () => {
  const liveAgent = { session: { id: 'session-a' } }
  const live = new Map([['session-a', liveAgent]])
  const attachments = [{ type: 'image', data: 'bytes' }]
  const signal = new AbortController().signal
  const calls: { agent: unknown; line: string; attachments: readonly unknown[]; signal: AbortSignal }[] = []
  const execution = { commandId: 'command-1', result: { kind: 'success' as const, text: 'done' } }
  const port = new DirectHostCommandPort(host({
    execute: async (agent: unknown, line: string, received: readonly unknown[], receivedSignal: AbortSignal) => {
      calls.push({ agent, line, attachments: received, signal: receivedSignal })
      return execution
    },
  }, live), sessionId => live.get(sessionId))

  const outcome = await port.execute({
    sessionId: 'session-a',
    line: '/export   report',
    attachments,
    signal,
  })
  assert.deepEqual(outcome, { kind: 'committed', matched: true, execution })
  const replacement = { session: { id: 'session-a' } }
  live.set('session-a', replacement)
  assert.deepEqual(await port.execute({ sessionId: 'session-a', line: '/next', attachments: [], signal }), outcome)
  assert.deepEqual(calls, [
    { agent: liveAgent, line: '/export   report', attachments, signal },
    { agent: replacement, line: '/next', attachments: [], signal },
  ])
  assert.equal(calls[0]?.agent, liveAgent)
  assert.equal(calls[1]?.agent, replacement)
  assert.equal(calls[0]?.signal, signal)
})

test('maps an unmatched official command to committed matched:false', async () => {
  const live = new Map([['session-a', { session: { id: 'session-a' } }]])
  const port = new DirectHostCommandPort(host({ execute: async () => undefined }, live), sessionId => live.get(sessionId))
  assert.deepEqual(await port.execute({ sessionId: 'session-a', line: '/unknown', attachments: [], signal: new AbortController().signal }), {
    kind: 'committed',
    matched: false,
  })
})

test('an already-aborted signal before dispatch settles cancelled without executing', async () => {
  const live = new Map([['session-a', { session: { id: 'session-a' } }]])
  const controller = new AbortController()
  controller.abort()
  let calls = 0
  const port = new DirectHostCommandPort(host({
    execute: async () => { calls += 1; return undefined },
  }, live), sessionId => live.get(sessionId))
  // A signal already aborted BEFORE dispatch proves the command never ran, so
  // this is a known cancellation and the executor is not invoked.
  assert.deepEqual(
    await port.execute({ sessionId: 'session-a', line: '/command', attachments: [], signal: controller.signal }),
    { kind: 'cancelled' },
  )
  assert.equal(calls, 0)
})

test('maps non-cancellation command exceptions to indeterminate', async () => {
  for (const [failure, message] of [[new Error('command invariant failure'), 'command invariant failure']] as const) {
    const live = new Map([['session-a', { session: { id: 'session-a' } }]])
    const port = new DirectHostCommandPort(host({
      execute: async () => { throw failure },
    }, live), sessionId => live.get(sessionId))
    assert.deepEqual(await port.execute({ sessionId: 'session-a', line: '/x', attachments: [], signal: new AbortController().signal }), {
      kind: 'indeterminate',
      error: { code: 'session/write-indeterminate', message },
    })
  }
})

test('a cancellation-shaped exception AFTER dispatch is indeterminate, never a known cancellation', async () => {
  const failure = new Error('command cancelled')
  failure.name = 'AbortError'
  const live = new Map([['session-a', { session: { id: 'session-a' } }]])
  const port = new DirectHostCommandPort(host({
    execute: async () => { throw failure },
  }, live), sessionId => live.get(sessionId))
  // The pinned executor appends command/run before the handler, so an aborted
  // handler may already have run: the outcome cannot claim "not executed".
  assert.deepEqual(await port.execute({ sessionId: 'session-a', line: '/x', attachments: [], signal: new AbortController().signal }), {
    kind: 'indeterminate',
    error: { code: 'session/write-indeterminate', message: 'command cancelled' },
  })
})

test('rejects when the command service or live session is unavailable', async () => {
  const noService = new DirectHostCommandPort(host(undefined, new Map()), () => undefined)
  assert.deepEqual(await noService.execute({ sessionId: 'session-a', line: '/x', attachments: [], signal: new AbortController().signal }), {
    kind: 'rejected',
    error: { code: 'service/unavailable', message: 'commands service unavailable' },
  })
  const noSession = new DirectHostCommandPort(host({ execute: async () => undefined }, new Map()), () => undefined)
  assert.deepEqual(await noSession.execute({ sessionId: 'session-a', line: '/x', attachments: [], signal: new AbortController().signal }), {
    kind: 'rejected',
    error: { code: 'session/not-found', message: 'session "session-a" is not available' },
  })
})

// ── The official Direct receipt path (real Cordis services) ────────────────
// Evidence level: L2. A real Cordis Context, the OFFICIAL `CommandRuntime` and
// the OFFICIAL `FileUploads` service (which itself installs the command receipt
// resolver `commands.execute` consumes) prove the Direct adapter's
// `stageFileReceipt` reaches the same Host authority a split Client reaches
// over the raw upload route.

import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { CommandRuntime } from '@deepseek-ai/dsh-commands'
import { FileUploads } from '@deepseek-ai/dsh-client-file-upload'
import { probeAttachment } from '../../src/client/media/attachment/intake.ts'
import { streamDraftFile } from '../../src/client/media/attachment/file-stream.ts'
import type { PreparedFile } from '../../src/runtime/prepared-prompt.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'

interface OfficialAgent {
  readonly id: string
  readonly session: {
    readonly id: string
    readonly header: { readonly id: string; readonly origin: string }
    readonly seq: number
    eventAt(seq: number): { readonly type: string; readonly data: unknown } | undefined
    snapshotEvents(): readonly { readonly type: string; readonly data: unknown }[]
    append(type: string, data: unknown): unknown
  }
}

interface OfficialHost {
  readonly ctx: Context
  readonly agents: Map<string, OfficialAgent>
  readonly commands: CommandRuntime
  readonly port: DirectHostCommandPort
  readonly handlerInvocations: { readonly attachments: readonly unknown[] }[]
  createAgent(sessionId: string): OfficialAgent
  dispose(): Promise<void>
}

function officialHost(t: TestContext): OfficialHost {
  const ctx = new Context()
  const agents = new Map<string, OfficialAgent>()
  const stored = new Map<string, { readonly attachmentId: string; readonly name: string; readonly bytes: number; readonly data: Buffer }>()
  let nextAttachment = 0
  let nextImage = 0
  const attachments = {
    imageLimits: {
      maxImageBytes: 20 * 1024 * 1024,
      maxImagesPerMessage: 4,
      maxMessageImageBytes: 200 * 1024 * 1024,
      maxImagePixels: 64_000_000,
      maxImageDimension: 8192,
      mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    },
    isAttachmentError: () => false,
    async saveImages(inputs: readonly { mediaType: string; data: Uint8Array; name?: string }[]) {
      return inputs.map((input) => {
        nextImage += 1
        return {
          attachmentId: `sha256-image-${nextImage}`,
          mediaType: input.mediaType,
          bytes: input.data.byteLength,
          width: 1,
          height: 1,
        }
      })
    },
    async saveFileStream(input: { data: AsyncIterable<Uint8Array>; name?: string; signal?: AbortSignal }) {
      const chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of input.data) {
        input.signal?.throwIfAborted()
        chunks.push(Buffer.from(chunk))
        bytes += chunk.byteLength
      }
      nextAttachment += 1
      const ref = { attachmentId: `sha256-${nextAttachment}`, name: input.name ?? 'file', bytes }
      stored.set(ref.attachmentId, { ...ref, data: Buffer.concat(chunks) })
      return ref
    },
    readFileStream(ref: { attachmentId: string }) {
      const found = stored.get(ref.attachmentId)
      if (found === undefined) throw new Error('unknown attachment')
      return (async function* () {
        yield found.data.subarray(0, 2)
        if (found.data.byteLength > 2) yield found.data.subarray(2)
      })()
    },
  }
  ctx.provide('connection', { fetch: { register: () => () => {} } } as never)
  ctx.provide('agents', { get: (sessionId: string) => agents.get(sessionId) } as never)
  ctx.provide('attachments', attachments as never)
  // The OFFICIAL registry (it owns the command lifecycle and the receipt
  // resolver seam), then the OFFICIAL upload service whose constructor installs
  // the resolver through `commands.registerFileReceiptResolver`.
  const commands = new CommandRuntime(ctx)
  new FileUploads(ctx)
  const handlerInvocations: { readonly attachments: readonly unknown[] }[] = []
  commands.register({
    name: 'files',
    description: 'official command FILE receipt proof',
    input: { hint: '<task>', attachments: true },
    handler: (invocation) => {
      handlerInvocations.push({ attachments: invocation.attachments })
      return { kind: 'success', text: 'file verified' }
    },
  })
  const host: OfficialHost = {
    ctx,
    agents,
    commands,
    port: new DirectHostCommandPort(
      {
        get: (name: string) => ctx.get(name),
        // The official synchronous observation seam the adapter uses for the
        // ordering proof; the fake Session emits like the real producer.
        on: (name: string, listener: (session: unknown, event: { readonly type?: unknown; readonly data?: unknown }) => void) =>
          ctx.on(name as never, listener as never),
      },
      sessionId => agents.get(sessionId),
    ),
    handlerInvocations,
    createAgent(sessionId) {
      const events: { type: string; seq: number; time: number; data: unknown }[] = []
      const agent: OfficialAgent = {
        id: sessionId,
        session: {
          id: sessionId,
          header: { id: sessionId, origin: 'user' },
          get seq() { return events.length },
          eventAt: (seq: number) => events[seq],
          snapshotEvents: () => Object.freeze([...events]),
          append: (type: string, data: unknown) => {
            const event = { type, seq: events.length, time: Date.now(), data }
            events.push(event)
            // The real pinned Session publishes `session/event` synchronously
            // inside `append`; the fake mirrors that official observation.
            ctx.emit('session/event', agent.session as never, event as never)
            return event
          },
        },
      }
      agents.set(sessionId, agent)
      return agent
    },
    async dispose() {
      for (const runtime of [...ctx.registry.values()]) {
        for (const fiber of runtime.fibers) await Promise.resolve(fiber.dispose())
      }
    },
  }
  t.onTestFinished(() => host.dispose())
  return host
}

async function officialPreparedFile(
  life: ReturnType<typeof testLifecycle>,
  name: string,
  bytes: Buffer,
): Promise<{ readonly file: PreparedFile; readonly path: string }> {
  const root = life.tempDir('dsh-command-receipt-')
  const path = join(root, name)
  await writeFile(path, bytes)
  const probe = await probeAttachment(path, root)
  assert.equal(probe.kind, 'file')
  if (probe.kind !== 'file') throw new Error('unreachable')
  const draft = {
    id: 1,
    kind: 'file' as const,
    name: probe.name,
    byteLength: probe.byteLength,
    placeholder: '',
    source: { type: 'path' as const, path: probe.path, fingerprint: probe.fingerprint },
  }
  return {
    file: {
      name: probe.name,
      byteLength: probe.byteLength,
      source: { kind: 'client-stream', open: signal => streamDraftFile(draft, signal) },
    },
    path,
  }
}

test('a foreign Session receipt does not resolve and the handler never runs', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = officialHost(t)
  host.createAgent('session-a')
  host.createAgent('session-b')
  const { file } = await officialPreparedFile(life, 'foreign.bin', Buffer.from([1, 2, 3]))
  const signal = new AbortController().signal
  const staged = await host.port.stageFileReceipt({ sessionId: 'session-a', file, signal })
  const outcome = await host.port.execute({
    sessionId: 'session-b',
    line: '/files inspect foreign',
    attachments: [{ type: 'file', receiptId: staged.receiptId }],
    signal,
  })
  assert.equal(outcome.kind, 'committed')
  assert.equal(host.handlerInvocations.length, 0, 'the foreign receipt is refused before the handler')
  assert.ok(outcome.kind === 'committed' && outcome.matched)
  assert.equal((outcome.execution as { result: { kind: string } }).result.kind, 'error',
    'the official executor settles the admission refusal as a command error')
})

test('staging fails closed without the official upload service, for a disposed Agent or a recalled file', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = officialHost(t)
  host.createAgent('session-a')
  const { file } = await officialPreparedFile(life, 'report.bin', Buffer.from([1]))
  const signal = new AbortController().signal

  const noService = new DirectHostCommandPort(
    { get: () => undefined },
    () => ({ session: { id: 'session-a' } }),
  )
  await assert.rejects(
    () => noService.stageFileReceipt({ sessionId: 'session-a', file, signal }),
    /fileUploads service unavailable/,
  )

  host.agents.delete('session-a')
  await assert.rejects(
    () => host.port.stageFileReceipt({ sessionId: 'session-a', file, signal }),
    /session "session-a" is not available/,
  )

  host.createAgent('session-a')
  await assert.rejects(
    () => host.port.stageFileReceipt({
      sessionId: 'session-a',
      file: { name: 'stored.bin', byteLength: 1, source: { kind: 'recalled-unsupported' } },
      signal,
    }),
    /stored file "stored.bin" cannot be re-uploaded/,
  )
})

test('an aborted or changed Client source stages no receipt', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = officialHost(t)
  host.createAgent('session-a')

  const aborted = new AbortController()
  aborted.abort()
  const changed = await officialPreparedFile(life, 'changed.bin', Buffer.from([1, 2, 3, 4]))
  await assert.rejects(
    () => host.port.stageFileReceipt({ sessionId: 'session-a', file: changed.file, signal: aborted.signal }),
    /aborted/i,
  )
  await writeFile(changed.path, Buffer.from('changed'), { mode: 0o600 })
  await assert.rejects(
    () => host.port.stageFileReceipt({ sessionId: 'session-a', file: changed.file, signal: new AbortController().signal }),
    /File changed since it was attached/,
  )
  assert.equal(host.handlerInvocations.length, 0)
})

test('the official handler receives IMAGE → FILE → IMAGE → FILE in submission order', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = officialHost(t)
  host.createAgent('session-a')
  const firstBytes = Buffer.from('first file bytes')
  const secondBytes = Buffer.from('second file bytes')
  const first = await officialPreparedFile(life, 'first.bin', firstBytes)
  const second = await officialPreparedFile(life, 'second.bin', secondBytes)
  const signal = new AbortController().signal
  const firstReceipt = await host.port.stageFileReceipt({ sessionId: 'session-a', file: first.file, signal })
  const secondReceipt = await host.port.stageFileReceipt({ sessionId: 'session-a', file: second.file, signal })
  assert.ok(firstReceipt.receiptId.length > 0)
  assert.ok(secondReceipt.receiptId.length > 0)
  assert.notEqual(firstReceipt.receiptId, secondReceipt.receiptId)
  assert.equal(host.handlerInvocations.length, 0)
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )
  const outcome = await host.port.execute({
    sessionId: 'session-a',
    line: '/files inspect ordered',
    attachments: [
      { type: 'image', mediaType: 'image/png', data: png.toString('base64'), name: 'shot.png' },
      { type: 'file', receiptId: firstReceipt.receiptId },
      { type: 'image', mediaType: 'image/png', data: png.toString('base64') },
      { type: 'file', receiptId: secondReceipt.receiptId },
    ],
    signal,
  })
  assert.ok(outcome.kind === 'committed' && outcome.matched)
  assert.equal(host.handlerInvocations.length, 1, 'the official executor invoked the handler exactly once')
  const blocks = host.handlerInvocations[0]?.attachments as readonly {
    readonly type: string
    readonly attachment: { readonly attachmentId: string; readonly name?: string; readonly bytes: number; readonly mediaType?: string }
  }[]
  assert.deepEqual(blocks.map(block => block.type), ['image', 'file', 'image', 'file'],
    'the handler receives the submitted IMAGE/FILE interleaving exactly')
  assert.equal(blocks[0]?.attachment.mediaType, 'image/png')
  assert.equal(blocks[2]?.attachment.mediaType, 'image/png')
  assert.equal(blocks[0]?.attachment.bytes, png.byteLength)
  assert.equal(blocks[1]?.attachment.name, 'first.bin')
  assert.equal(blocks[1]?.attachment.bytes, firstBytes.byteLength)
  assert.equal(blocks[3]?.attachment.name, 'second.bin')
  assert.equal(blocks[3]?.attachment.bytes, secondBytes.byteLength)
  const readHash = async (ref: unknown): Promise<string> => {
    const digest = createHash('sha256')
    const attachments = host.ctx.get('attachments') as { readFileStream(value: unknown): AsyncIterable<Uint8Array> }
    for await (const chunk of attachments.readFileStream(ref)) digest.update(chunk)
    return digest.digest('hex')
  }
  assert.equal(await readHash(blocks[1]?.attachment), createHash('sha256').update(firstBytes).digest('hex'))
  assert.equal(await readHash(blocks[3]?.attachment), createHash('sha256').update(secondBytes).digest('hex'))
})

test('a failed pre-handler lifecycle append never opens the ordering window', async (t) => {
  const host = officialHost(t)
  const agent = host.createAgent('session-a')
  // A structural stand-in for the pinned executor whose `command/run` append
  // throws BEFORE the handler can claim maintenance: the failure must stay a
  // classified indeterminate outcome and must not open ordering.
  const port = new DirectHostCommandPort(
    {
      get: (name: string) => name === 'commands'
        ? {
          find: () => ({ definitionId: '@deepseek-ai/dsh-command-compact' }),
          execute: async () => {
            agent.session.append('command/run', {
              commandId: 'cmd-never-dispatched',
              name: 'compact',
              args: '',
              source: { kind: 'user' },
            })
            throw new Error('command/run append failed')
          },
        }
        : host.ctx.get(name),
      on: (name: string, listener: (session: unknown, event: { readonly type?: unknown; readonly data?: unknown }) => void) =>
        host.ctx.on(name as never, listener as never),
    },
    sessionId => host.agents.get(sessionId),
  )
  let entries = 0
  const outcome = await port.execute({
    sessionId: 'session-a',
    line: '/compact',
    attachments: [],
    signal: new AbortController().signal,
    onOfficialCompactEntered: () => { entries += 1 },
  })
  assert.equal(entries, 0, 'a lifecycle row without the paired marker is not maintenance evidence')
  assert.deepEqual(agent.session.snapshotEvents().map(event => event.type), ['command/run'])
  assert.deepEqual(outcome, {
    kind: 'indeterminate',
    error: { code: 'session/write-indeterminate', message: 'command/run append failed' },
  })
})

test('an argued line, attachments or an aborted signal never opens the ordering window', async (t) => {
  const host = officialHost(t)
  const agent = host.createAgent('session-a')
  host.commands.register({
    name: 'compact',
    description: 'official manual compaction',
    definitionId: '@deepseek-ai/dsh-command-compact' as never,
    handler: (invocation) => {
      agent.session.append('compaction/start', {
        compactionId: 'compaction-guard',
        sourceCommandId: invocation.commandId,
        turn: null,
      })
      return { kind: 'success' as const, text: 'compacted' }
    },
  })
  let entries = 0
  const onOfficialCompactEntered = (): void => { entries += 1 }
  const signal = new AbortController().signal
  // An argued line is an ordinary submission upstream; it must never qualify.
  const argued = await host.port.execute({ sessionId: 'session-a', line: '/compact extra', attachments: [], signal, onOfficialCompactEntered })
  assert.ok(argued.kind === 'committed' && argued.matched)
  assert.equal((argued.execution as { result: { kind: string } }).result.kind, 'success')
  assert.equal(entries, 0, 'the argued form is not the official argument-free invocation')
  const markerCount = agent.session.snapshotEvents().filter(event => event.type === 'compaction/start').length
  assert.equal(markerCount, 1, 'the port can execute a command without opening its ordering window')
  // An attachment-bearing invocation is refused before the handler runs.
  const refused = await host.port.execute({
    sessionId: 'session-a',
    line: '/compact',
    attachments: [{ type: 'image', mediaType: 'image/png', data: '' }],
    signal,
    onOfficialCompactEntered,
  })
  assert.equal(entries, 0, 'a rejected attachment admission proves nothing entered maintenance')
  assert.ok(refused.kind === 'committed' && refused.matched)
  assert.equal((refused.execution as { result: { kind: string } }).result.kind, 'error')
  assert.equal(agent.session.snapshotEvents().filter(event => event.type === 'compaction/start').length, markerCount)
  // An already-aborted request is a known cancellation: nothing is dispatched.
  const aborted = new AbortController()
  aborted.abort()
  const outcome = await host.port.execute({
    sessionId: 'session-a',
    line: '/compact',
    attachments: [],
    signal: aborted.signal,
    onOfficialCompactEntered,
  })
  assert.deepEqual(outcome, { kind: 'cancelled' })
  assert.equal(entries, 0, 'a pre-aborted dispatch never enters maintenance')
})
