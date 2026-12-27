/**
 * Contract tests for the D2.2 Remote session writer: identity-addressed binding
 * resolution, the official beginSubmission/prompt identity handoff, official
 * queue mutations, cancel/rename mapping, and settlement classification.
 * @module @xmoon76/dsh-pi-tui/remote-session-writer.test
 */

import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { preparePrompt } from '../../../src/app/submission/prepared-prompt.ts'
import { DraftFileStore } from '../../../src/client/media/attachment/file-draft.ts'
import { probeAttachment } from '../../../src/client/media/attachment/intake.ts'
import { RemotePromptSerializerProduction } from '../../../src/runtime/remote/prompt-serializer-remote.ts'
import {
  RemoteSessionWriter,
  type RemoteBeginSubmissionInput,
  type RemotePromptSerializer,
  type RemoteSerializeResult,
  type RemoteWriteBinding,
  type RemoteWriteSessionFace,
  type RemoteWriteSessionsSource,
} from '../../../src/runtime/remote/session-writer-remote.ts'
import { RemoteFileUploadError } from '../../../src/runtime/remote/file-upload-remote.ts'
import { classifyRemoteWriteFailure, SESSION_WRITER_HELD_GUIDANCE } from '../../../src/runtime/remote/write-failure.ts'
import { retainableSource, type RetainableSource } from '../../support/remote-reference-source.ts'
import { createObservableGenerationHarness, type GenerationHarness } from '../../support/remote-generation.ts'
import { testLifecycle } from '../../support/temp-lifecycle.ts'

interface SessionCalls {
  beginInputs: RemoteBeginSubmissionInput[]
  promptCalls: { content: unknown; mode: string; requestId: string | undefined }[]
  /** The real number of arguments each `session.prompt` call receives (the official four: content, mode, signal, requestId). */
  promptArgCounts: number[]
  updateQueueCalls: { itemId: string; action: unknown }[]
  resumeQueueCalls: number
  cancelCalls: number
  renameCalls: string[]
  abandonCalls: number
}

interface WriterHarness {
  readonly source: RemoteWriteSessionsSource
  /** The borrow-only reference double, so the temporary-write-pin lifetime is
   * observable. */
  readonly references: RetainableSource<RemoteWriteBinding>
  readonly calls: SessionCalls
  readonly generation: GenerationHarness
  setPromptResult(result: { ok: true; value: { accepted: true } } | { ok: false; error: unknown }): void
  setPromptThrows(error: unknown): void
  setQueueResult(result: { ok: true; value: { accepted: true } } | { ok: false; error: unknown }): void
  setResumeResult(result: { ok: true; value: { accepted: true } } | { ok: false; error: unknown }): void
  setCancelResult(result: { ok: true; value: { accepted: true } } | { ok: false; error: unknown }): void
  setRenameResult(result: { ok: true; value: { title: string; seq: number } } | { ok: false; error: unknown }): void
  setPromptHook(hook: () => void): void
  setQueueHook(hook: () => void): void
  setResumeHook(hook: () => void): void
  setBeginHook(hook: () => void): void
  setBeginThrows(error: unknown): void
}

function writerHarness(): WriterHarness {
  const calls: SessionCalls = {
    beginInputs: [],
    promptCalls: [],
    promptArgCounts: [],
    updateQueueCalls: [],
    resumeQueueCalls: 0,
    cancelCalls: 0,
    renameCalls: [],
    abandonCalls: 0,
  }
  const generation = createObservableGenerationHarness()
  let promptResult: { ok: true; value: { accepted: true } } | { ok: false; error: unknown } = {
    ok: true,
    value: { accepted: true },
  }
  let promptThrows: unknown
  let promptHook: (() => void) | undefined
  let queueResult: { ok: true; value: { accepted: true } } | { ok: false; error: unknown } = {
    ok: true,
    value: { accepted: true },
  }
  let queueHook: (() => void) | undefined
  let resumeResult: { ok: true; value: { accepted: true } } | { ok: false; error: unknown } = {
    ok: true,
    value: { accepted: true },
  }
  let resumeHook: (() => void) | undefined
  let cancelResult: { ok: true; value: { accepted: true } } | { ok: false; error: unknown } = {
    ok: true,
    value: { accepted: true },
  }
  let renameResult: { ok: true; value: { title: string; seq: number } } | { ok: false; error: unknown } = {
    ok: true,
    value: { title: 'accepted', seq: 7 },
  }
  let beginThrows: unknown
  let beginHook: (() => void) | undefined
  const session: RemoteWriteSessionFace = {
    beginSubmission: input => {
      calls.beginInputs.push(input)
      beginHook?.()
      if (beginThrows !== undefined) throw beginThrows
      return {
        requestId: `req-${calls.beginInputs.length}`,
        abandon: () => { calls.abandonCalls += 1 },
      }
    },
    //    A rest-only signature so `args.length` is the REAL argument count:
    //    declaring `signal`/`requestId` as named parameters would make any
    //    3-argument call indistinguishable from the official 4.
    prompt: async (...args: Parameters<RemoteWriteSessionFace['prompt']>) => {
      const [content, mode, , requestId] = args
      calls.promptCalls.push({ content, mode, requestId })
      calls.promptArgCounts.push(args.length)
      promptHook?.()
      if (promptThrows !== undefined) throw promptThrows
      return promptResult
    },
    updateQueue: async (itemId, action) => {
      calls.updateQueueCalls.push({ itemId, action })
      queueHook?.()
      return queueResult
    },
    resumeQueue: async () => {
      calls.resumeQueueCalls += 1
      resumeHook?.()
      return resumeResult
    },
    cancel: async () => {
      calls.cancelCalls += 1
      return cancelResult
    },
    rename: async title => {
      calls.renameCalls.push(title)
      return renameResult
    },
  }
  const references = retainableSource<RemoteWriteBinding>({ 'session-a': { session } })
  const source: RemoteWriteSessionsSource = references.source
  return {
    source,
    references,
    calls,
    generation,
    setPromptResult: result => { promptResult = result },
    setPromptThrows: error => { promptThrows = error },
    setQueueResult: result => { queueResult = result },
    setResumeResult: result => { resumeResult = result },
    setCancelResult: result => { cancelResult = result },
    setRenameResult: result => { renameResult = result },
    setPromptHook: hook => { promptHook = hook },
    setQueueHook: hook => { queueHook = hook },
    setResumeHook: hook => { resumeHook = hook },
    setBeginHook: hook => { beginHook = hook },
    setBeginThrows: error => { beginThrows = error },
  }
}

function okSerializer(overrides: {
  text?: string
  preflightUnsupported?: string
  serializeUnsupported?: string
  serializeThrows?: unknown
  onSerialize?: () => void
} = {}): RemotePromptSerializer {
  return {
    preflight: () => overrides.preflightUnsupported !== undefined
      ? { kind: 'unsupported', reason: overrides.preflightUnsupported }
      : { kind: 'ok', echo: { text: overrides.text ?? 'hello', attachments: [] }, needsFileUploads: false },
    serialize: async () => {
      overrides.onSerialize?.()
      if (overrides.serializeThrows !== undefined) throw overrides.serializeThrows
      if (overrides.serializeUnsupported !== undefined) {
        return { kind: 'unsupported', reason: overrides.serializeUnsupported }
      }
      return {
        kind: 'ok',
        content: [{ type: 'text' as const, text: overrides.text ?? 'hello' }],
        echo: { text: overrides.text ?? 'hello', attachments: [] },
      }
    },
  }
}

test('queue prompt resolves the binding by id, echoes once, and reuses the official requestId', async () => {
  const harness = writerHarness()
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer({ text: 'queued hi' }))

  const outcome = await writer.prompt('session-a', { prepared: true }, 'queue')
  assert.deepEqual(outcome, { kind: 'committed', value: undefined })
  assert.equal(harness.calls.beginInputs.length, 1)
  assert.deepEqual(harness.calls.beginInputs[0], {
    mode: 'queue',
    text: 'queued hi',
    attachments: [],
  })
  assert.equal(harness.calls.promptCalls.length, 1)
  assert.equal(harness.calls.promptCalls[0]?.mode, 'queue')
  assert.equal(harness.calls.promptCalls[0]?.requestId, 'req-1')
  assert.equal(harness.calls.promptArgCounts[0], 4, 'no Client-local request zone is added')
  assert.deepEqual(harness.calls.promptCalls[0]?.content, [{ type: 'text', text: 'queued hi' }])
  assert.equal(harness.calls.abandonCalls, 0)
  assert.equal(harness.calls.beginInputs[0]?.onAccept, undefined)
})

test('steer prompt preserves the official steer mode', async () => {
  const harness = writerHarness()
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  const outcome = await writer.prompt('session-a', {}, 'steer')
  assert.equal(outcome.kind, 'committed')
  assert.deepEqual(harness.calls.beginInputs[0], { mode: 'steer', text: 'hello', attachments: [] })
  assert.equal(harness.calls.promptCalls[0]?.mode, 'steer')
})

test('an unsupported preflight is refused before any official echo or Host mutation', async () => {
  const harness = writerHarness()
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer({ preflightUnsupported: 'staged image encoding is unsupported' }))
  const outcome = await writer.prompt('session-a', {}, 'queue')
  assert.deepEqual(outcome, { kind: 'unsupported', reason: 'staged image encoding is unsupported' })
  assert.equal(harness.calls.beginInputs.length, 0)
  assert.equal(harness.calls.promptCalls.length, 0)
})

test('a write parked in serialization is refused when the surface admission closes before dispatch', async () => {
  const harness = writerHarness()
  let dispatchAllowed = true
  // The surface stops WHILE the write is parked in the serializer (the plan §9
  // "prompt serializer parked then shutdown" interleaving).
  const serializer = okSerializer({ onSerialize: () => { dispatchAllowed = false } })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, serializer, {
    isDispatchAllowed: () => dispatchAllowed,
  })

  const outcome = await writer.prompt('session-a', {}, 'queue')
  assert.deepEqual(outcome, { kind: 'cancelled' },
    'a stopped surface refuses the parked write instead of dispatching it')
  assert.equal(harness.calls.promptCalls.length, 0, 'no Host dispatch happens after the stop')
  assert.equal(harness.calls.beginInputs.length, 1, 'the official echo existed before the park')
  assert.equal(harness.calls.abandonCalls, 1, 'the refused echo is abandoned exactly once')
})

test('the dispatch admission is consulted once: an already-dispatched write is never reinterpreted', async () => {
  const harness = writerHarness()
  let dispatchAllowed = true
  // The surface stops AFTER the dispatch already happened.
  harness.setPromptHook(() => { dispatchAllowed = false })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer(), {
    isDispatchAllowed: () => dispatchAllowed,
  })

  const outcome = await writer.prompt('session-a', {}, 'queue')
  assert.deepEqual(outcome, { kind: 'committed', value: undefined },
    'the Host accepted the write; teardown never turns it into a refusal')
  assert.equal(harness.calls.promptCalls.length, 1)
  assert.equal(harness.calls.abandonCalls, 0)
})

test('the official echo is registered after preflight and before serialization', async () => {
  const harness = writerHarness()
  const order: string[] = []
  harness.setBeginHook(() => order.push('begin'))
  harness.setPromptHook(() => order.push('prompt'))
  const serializer: RemotePromptSerializer = {
    preflight: () => {
      order.push('preflight')
      return { kind: 'ok', echo: { text: 'ordered', attachments: [] }, needsFileUploads: false }
    },
    serialize: async () => {
      order.push('serialize')
      return {
        kind: 'ok',
        content: [{ type: 'text', text: 'ordered' }],
        echo: { text: 'ordered', attachments: [] },
      }
    },
  }
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, serializer)
  assert.equal((await writer.prompt('session-a', {}, 'queue')).kind, 'committed')
  // `begin` is recorded AT the registration call, so the assertion actually
  // pins the official ordering (it would fail if begin ran after serialize).
  assert.deepEqual(order, ['preflight', 'begin', 'serialize', 'prompt'])
  assert.equal(harness.calls.beginInputs.length, 1)
})

test('file prompt uploads before beginSubmission and registers Host-issued attachment metadata', async () => {
  const harness = writerHarness()
  const lifetime = new AbortController()
  let uploadPrepared = false
  const serializer: RemotePromptSerializer = {
    preflight: () => ({
      kind: 'ok',
      echo: { text: 'file placeholder', attachments: [] },
      needsFileUploads: true,
    }),
    serialize: async (_prepared, signal) => {
      assert.equal(signal, lifetime.signal)
      uploadPrepared = true
      return {
        kind: 'ok',
        content: [
          { type: 'text', text: 'before ' },
          { type: 'file', receiptId: 'host-receipt-a' },
          { type: 'text', text: ' after' },
        ],
        echo: {
          text: 'before  after',
          attachments: [{ type: 'file', value: { attachmentId: 'host-file-a', name: 'report.bin', bytes: 4 } }],
        },
      }
    },
  }
  harness.setBeginHook(() => { assert.equal(uploadPrepared, true, 'the raw upload completed before the official echo registration') })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, serializer, undefined, lifetime.signal)

  assert.deepEqual(await writer.prompt('session-a', {}, 'queue'), { kind: 'committed', value: undefined })
  assert.deepEqual(harness.calls.beginInputs[0], {
    mode: 'queue',
    text: 'before  after',
    attachments: [{ type: 'file', value: { attachmentId: 'host-file-a', name: 'report.bin', bytes: 4 } }],
  })
  assert.deepEqual(harness.calls.promptCalls[0]?.content, [
    { type: 'text', text: 'before ' },
    { type: 'file', receiptId: 'host-receipt-a' },
    { type: 'text', text: ' after' },
  ])
  assert.equal(harness.calls.promptCalls.length, 1)
})

test('a surface stop after file upload refuses before beginSubmission and prompt', async () => {
  const harness = writerHarness()
  const lifetime = new AbortController()
  let finishSerialize!: (value: RemoteSerializeResult) => void
  let enterSerialize!: () => void
  const serializeEntered = new Promise<void>(resolve => { enterSerialize = resolve })
  const serialized = new Promise<RemoteSerializeResult>(resolve => { finishSerialize = resolve })
  let dispatchAllowed = true
  const serializer: RemotePromptSerializer = {
    preflight: () => ({ kind: 'ok', echo: { text: 'file', attachments: [] }, needsFileUploads: true }),
    serialize: async (_prepared, signal) => {
      assert.equal(signal, lifetime.signal)
      enterSerialize()
      return await serialized
    },
  }
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, serializer, {
    isDispatchAllowed: () => dispatchAllowed,
  }, lifetime.signal)
  const outcome = writer.prompt('session-a', {}, 'queue')
  await serializeEntered
  dispatchAllowed = false
  lifetime.abort()
  finishSerialize({
    kind: 'ok',
    content: [{ type: 'file', receiptId: 'staged-receipt' }],
    echo: { text: '', attachments: [{ type: 'file', value: { attachmentId: 'staged-file', name: 'report.bin', bytes: 4 } }] },
  })

  assert.deepEqual(await outcome, { kind: 'cancelled' })
  assert.equal(harness.calls.beginInputs.length, 0)
  assert.equal(harness.calls.promptCalls.length, 0)
})

test('an official file-upload business refusal keeps its code and dispatches no prompt', async () => {
  const harness = writerHarness()
  const lifetime = new AbortController()
  const serializer: RemotePromptSerializer = {
    preflight: () => ({ kind: 'ok', echo: { text: 'file', attachments: [] }, needsFileUploads: true }),
    serialize: async () => { throw new RemoteFileUploadError('session/not-found', 'session not found') },
  }
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, serializer, undefined, lifetime.signal)

  const outcome = await writer.prompt('session-a', {}, 'queue')
  assert.equal(outcome.kind, 'rejected')
  if (outcome.kind !== 'rejected') throw new Error('unreachable')
  assert.equal(outcome.error.code, 'session/not-found')
  assert.equal(outcome.error.message, 'session not found')
  assert.equal(harness.calls.beginInputs.length, 0)
  assert.equal(harness.calls.promptCalls.length, 0)
})


test('a multi-file prompt whose later upload fails never registers an echo or dispatches', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-f4-partial-')
  const files = new DraftFileStore()
  const drafts: ReturnType<DraftFileStore['add']>[] = []
  for (const name of ['a.bin', 'b.bin']) {
    const path = join(root, name)
    writeFileSync(path, Buffer.from([1, 2, 3]))
    const probe = await probeAttachment(path, root)
    assert.equal(probe.kind, 'file')
    if (probe.kind !== 'file') return
    drafts.push(files.add({
      name: probe.name,
      byteLength: probe.byteLength,
      source: { type: 'path', path: probe.path, fingerprint: probe.fingerprint },
    }))
  }
  const prepared = preparePrompt('session-a', `${drafts[0]!.placeholder} ${drafts[1]!.placeholder}`, {
    images: { values: () => [] },
    files,
  })
  const uploads: string[] = []
  const uploader = {
    async upload(_sessionId: string, file: { readonly name: string }) {
      uploads.push(file.name)
      if (file.name === 'b.bin') throw new RemoteFileUploadError('session/attachment-invalid', 'the Host rejected the second file')
      return { receiptId: 'receipt-a', file: { attachmentId: 'file-a', name: file.name, bytes: 3 } }
    },
  }
  const serializer = RemotePromptSerializerProduction.overSessions({
    binding: () => undefined,
  }, uploader)
  const harness = writerHarness()
  const lifetime = new AbortController()
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, serializer, undefined, lifetime.signal)

  const outcome = await writer.prompt('session-a', prepared, 'queue')
  assert.equal(outcome.kind, 'rejected')
  if (outcome.kind !== 'rejected') throw new Error('unreachable')
  assert.equal(outcome.error.code, 'session/attachment-invalid')
  assert.deepEqual(uploads, ['a.bin', 'b.bin'], 'the first file may already be staged on the Host, but the prompt is never sent')
  assert.equal(harness.calls.beginInputs.length, 0, 'no official echo is registered for a partial multi-file submission')
  assert.equal(harness.calls.promptCalls.length, 0)
})

test('a file prompt whose connection generation is replaced after the upload dispatches no prompt', async () => {
  const harness = writerHarness()
  const lifetime = new AbortController()
  const serializer: RemotePromptSerializer = {
    preflight: () => ({ kind: 'ok', echo: { text: '', attachments: [] }, needsFileUploads: true }),
    serialize: async (_prepared, signal) => {
      assert.equal(signal, lifetime.signal)
      // The upload completed; the connection generation is replaced before the
      // writer's dispatch fence.
      harness.generation.set({ id: 2 })
      return {
        kind: 'ok',
        content: [{ type: 'file', receiptId: 'staged-receipt' }],
        echo: { text: '', attachments: [{ type: 'file', value: { attachmentId: 'staged-file', name: 'x', bytes: 1 } }] },
      }
    },
  }
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, serializer, undefined, lifetime.signal)
  const outcome = await writer.prompt('session-a', {}, 'queue')
  assert.deepEqual(outcome, { kind: 'cancelled' },
    'a reconnect during/after pre-prompt upload never dispatches the prompt')
  assert.equal(harness.calls.beginInputs.length, 0, 'no echo is registered for a superseded upload')
  assert.equal(harness.calls.promptCalls.length, 0)
})

test('an echo-registration failure is a pre-dispatch refusal, never indeterminate', async () => {
  const harness = writerHarness()
  harness.setBeginThrows(new Error('echo store closed'))
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  const outcome = await writer.prompt('session-a', {}, 'queue')
  assert.equal(outcome.kind, 'rejected')
  assert.equal(outcome.kind === 'rejected' ? outcome.error.code : undefined, 'session/prompt-echo-failed')
  assert.equal(harness.calls.promptCalls.length, 0)
})

test('a post-begin serialization failure abandons the official echo and is a known local refusal', async () => {
  const harness = writerHarness()
  const writer = new RemoteSessionWriter(
    harness.source,
    harness.generation.source,
    okSerializer({ serializeThrows: new Error('encode failed') }),
  )
  const outcome = await writer.prompt('session-a', {}, 'queue')
  assert.equal(outcome.kind, 'rejected')
  assert.equal(outcome.kind === 'rejected' ? outcome.error.code : undefined, 'session/prompt-serialize-failed')
  assert.equal(harness.calls.beginInputs.length, 1)
  assert.equal(harness.calls.abandonCalls, 1)
  assert.equal(harness.calls.promptCalls.length, 0)
})

test('a serialization that declares unsupported after begin abandons the echo without prompting', async () => {
  const harness = writerHarness()
  const writer = new RemoteSessionWriter(
    harness.source,
    harness.generation.source,
    okSerializer({ serializeUnsupported: 'image conversion unavailable' }),
  )
  const outcome = await writer.prompt('session-a', {}, 'queue')
  assert.deepEqual(outcome, { kind: 'unsupported', reason: 'image conversion unavailable' })
  assert.equal(harness.calls.beginInputs.length, 1)
  assert.equal(harness.calls.abandonCalls, 1)
  assert.equal(harness.calls.promptCalls.length, 0)
})

test('a prompt assembly fault propagates instead of being disguised as indeterminate', async () => {
  const harness = writerHarness()
  harness.setPromptThrows(new Error('assembly fault'))
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  // The generated Remote resolves carrier failures into RemoteResult; a
  // rejection is an assembly/programming defect and must not become an
  // ambiguous write. The identified echo is never abandoned here.
  await assert.rejects(() => writer.prompt('session-a', {}, 'queue'), /assembly fault/)
  assert.equal(harness.calls.promptCalls.length, 1)
  assert.equal(harness.calls.abandonCalls, 0)
})

test('a plain wire failure object keeps its human message, not [object Object]', async () => {
  const harness = writerHarness()
  // The official Client carrier delivers plain `{code, message, details}`
  // values, not necessarily Error instances.
  harness.setPromptResult({ ok: false, error: { code: 'session/title-invalid', message: 'bad title' } })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  const outcome = await writer.prompt('session-a', {}, 'queue')
  assert.equal(outcome.kind, 'rejected')
  assert.equal(outcome.kind === 'rejected' ? outcome.error.code : undefined, 'session/title-invalid')
  assert.equal(outcome.kind === 'rejected' ? outcome.error.message : undefined, 'bad title')
})

test('a plain wire carrier failure is indeterminate with its human message preserved', async () => {
  const harness = writerHarness()
  harness.setCancelResult({ ok: false, error: { code: 'gateway/internal', message: 'carrier reset' } })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  const outcome = await writer.cancel('session-a')
  assert.equal(outcome.kind, 'indeterminate')
  assert.equal(outcome.kind === 'indeterminate' ? outcome.error.message : undefined, 'carrier reset')
})

test('gateway settlement follows the pinned pre/post-invocation boundary', () => {
  const cases: Array<[string, 'rejected' | 'cancelled' | 'indeterminate']> = [
    ['gateway/bad-request', 'rejected'],
    ['gateway/cancelled', 'cancelled'],
    ['gateway/internal', 'indeterminate'],
    // The only gateway code raised AFTER the business method returns.
    ['gateway/result-invalid', 'indeterminate'],
    // Pre-invocation infrastructure codes prove the operation did not commit.
    ['gateway/invocation-unavailable', 'rejected'],
    ['gateway/service-unavailable', 'rejected'],
    ['gateway/arguments-invalid', 'rejected'],
    ['gateway/context-failed', 'rejected'],
    ['gateway/lookup-failed', 'rejected'],
    // An unknown future gateway code is never assumed to be a refusal.
    ['gateway/unknown-future-code', 'indeterminate'],
    ['session/queue-item-not-found', 'rejected'],
    // alpha2 writer contention is a domain refusal (it is raised before the
    // addressed business method runs), never an indeterminate write.
    ['session/writer-held', 'rejected'],
  ]
  for (const [code, kind] of cases) {
    assert.equal(classifyRemoteWriteFailure({ code, message: code }).kind, kind, code)
  }
})

test('a business RemoteFailure is rejected with its stable code preserved', async () => {
  const harness = writerHarness()
  harness.setPromptResult({ ok: false, error: new RemoteError('session/agent-busy', 'busy', { reason: 'running' }) })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  const outcome = await writer.prompt('session-a', {}, 'queue')
  assert.equal(outcome.kind, 'rejected')
  assert.equal(outcome.kind === 'rejected' ? outcome.error.code : undefined, 'session/agent-busy')
  // The official Client retires the identified echo for a failed prompt.
  assert.equal(harness.calls.abandonCalls, 0)
})

test('a gateway cancellation is cancelled, not rejected', async () => {
  const harness = writerHarness()
  harness.setPromptResult({ ok: false, error: new RemoteError('gateway/cancelled', 'cancelled', {}) })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  assert.deepEqual(await writer.prompt('session-a', {}, 'queue'), { kind: 'cancelled' })
})

test('a gateway carrier failure is indeterminate, never a proven rejection', async () => {
  const harness = writerHarness()
  harness.setPromptResult({ ok: false, error: new RemoteError('gateway/internal', 'carrier reset', {}) })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  const outcome = await writer.prompt('session-a', {}, 'queue')
  assert.equal(outcome.kind, 'indeterminate')
})

test('an absent binding is a session-not-found rejection and never opens a session', async () => {
  const harness = writerHarness()
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  const outcome = await writer.prompt('missing', {}, 'queue')
  assert.equal(outcome.kind, 'rejected')
  assert.equal(outcome.kind === 'rejected' ? outcome.error.code : undefined, 'session/not-found')
  assert.equal(harness.calls.promptCalls.length, 0)
  assert.deepEqual(harness.references.retains, [], 'a cold identity must never be retained')
})

test('a generation replaced during serialization abandons the echo without prompting', async () => {
  const harness = writerHarness()
  const writer = new RemoteSessionWriter(
    harness.source,
    harness.generation.source,
    okSerializer({ onSerialize: () => harness.generation.set({ id: 2 }) }),
  )
  assert.deepEqual(await writer.prompt('session-a', {}, 'queue'), { kind: 'cancelled' })
  assert.equal(harness.calls.beginInputs.length, 1)
  assert.equal(harness.calls.abandonCalls, 1)
  assert.equal(harness.calls.promptCalls.length, 0)
})

test('a generation replaced by preflight cancels before any official echo', async () => {
  const harness = writerHarness()
  const serializer: RemotePromptSerializer = {
    preflight: () => {
      harness.generation.set({ id: 2 })
      return { kind: 'ok', echo: { text: 'late', attachments: [] }, needsFileUploads: false }
    },
    serialize: async () => ({
      kind: 'ok',
      content: [{ type: 'text', text: 'late' }],
      echo: { text: 'late', attachments: [] },
    }),
  }
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, serializer)
  assert.deepEqual(await writer.prompt('session-a', {}, 'queue'), { kind: 'cancelled' })
  assert.equal(harness.calls.beginInputs.length, 0)
  assert.equal(harness.calls.promptCalls.length, 0)
})

test('a disconnected generation is unavailable without dispatch', async () => {
  const harness = writerHarness()
  harness.generation.set(undefined)
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  assert.deepEqual(await writer.prompt('session-a', {}, 'queue'), { kind: 'cancelled' })
  assert.equal(harness.calls.promptCalls.length, 0)
})

test('a generation replaced AFTER dispatch with an unknown settlement is indeterminate, never replayed', async () => {
  const harness = writerHarness()
  harness.setPromptHook(() => harness.generation.set({ id: 2 }))
  harness.setPromptResult({ ok: false, error: new RemoteError('gateway/internal', 'carrier reset', {}) })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  const outcome = await writer.prompt('session-a', {}, 'queue')
  assert.equal(outcome.kind, 'indeterminate')
  // The dispatch happened exactly once: an indeterminate settlement is never
  // automatically replayed, and the replacement generation does not make it a
  // proven rejection.
  assert.equal(harness.calls.promptCalls.length, 1)
})

test('queue edit/remove/steer address the exact occurrence id and preserve the action', async () => {
  const harness = writerHarness()
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  const edit = { kind: 'edit' as const, content: [{ type: 'text', text: 'fixed' }] }
  assert.equal((await writer.updateQueue('session-a', 'item-7', edit)).kind, 'committed')
  assert.equal((await writer.updateQueue('session-a', 'item-7', { kind: 'remove' })).kind, 'committed')
  assert.equal((await writer.updateQueue('session-a', 'item-7', { kind: 'steer' })).kind, 'committed')
  assert.deepEqual(harness.calls.updateQueueCalls.map(call => [call.itemId, call.action]), [
    ['item-7', edit],
    ['item-7', { kind: 'remove' }],
    ['item-7', { kind: 'steer' }],
  ])
})

test('a queue-item-not-found refusal keeps its stable code and leaves the row to the snapshot', async () => {
  const harness = writerHarness()
  harness.setQueueResult({ ok: false, error: new RemoteError('session/queue-item-not-found', 'gone', { itemId: 'item-7' as never }) })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  const outcome = await writer.updateQueue('session-a', 'item-7', { kind: 'remove' })
  assert.equal(outcome.kind, 'rejected')
  assert.equal(outcome.kind === 'rejected' ? outcome.error.code : undefined, 'session/queue-item-not-found')
})

test('a queue EDIT business rejection is rejected with its stable code and exact content preserved', async () => {
  const harness = writerHarness()
  harness.setQueueResult({ ok: false, error: { code: 'session/attachment-invalid', message: 'queue edits accept text content only' } })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  const edit = { kind: 'edit' as const, content: [{ type: 'text', text: 'fixed' }] }
  const outcome = await writer.updateQueue('session-a', 'item-7', edit)
  assert.equal(outcome.kind, 'rejected')
  assert.equal(outcome.kind === 'rejected' ? outcome.error.code : undefined, 'session/attachment-invalid')
  assert.deepEqual(harness.calls.updateQueueCalls[0]?.action, edit)
})

test('a queue EDIT carrier failure is indeterminate, never replayed', async () => {
  const harness = writerHarness()
  harness.setQueueResult({ ok: false, error: { code: 'gateway/internal', message: 'carrier reset' } })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  const outcome = await writer.updateQueue('session-a', 'item-7', { kind: 'edit', content: [{ type: 'text', text: 'fixed' }] })
  assert.equal(outcome.kind, 'indeterminate')
  assert.equal(harness.calls.updateQueueCalls.length, 1)
})

test('a queue STEER refusal keeps session/steer-unavailable and leaves the occurrence to the snapshot', async () => {
  const harness = writerHarness()
  harness.setQueueResult({ ok: false, error: new RemoteError('session/steer-unavailable', 'not running', { itemId: 'item-7' as never }) })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  const outcome = await writer.updateQueue('session-a', 'item-7', { kind: 'steer' })
  assert.equal(outcome.kind, 'rejected')
  assert.equal(outcome.kind === 'rejected' ? outcome.error.code : undefined, 'session/steer-unavailable')
})

test('a generation replaced AFTER dispatch on updateQueue is indeterminate, never replayed', async () => {
  const harness = writerHarness()
  harness.setQueueHook(() => harness.generation.set({ id: 2 }))
  harness.setQueueResult({ ok: false, error: { code: 'gateway/internal', message: 'carrier reset' } })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  const outcome = await writer.updateQueue('session-a', 'item-7', { kind: 'remove' })
  assert.equal(outcome.kind, 'indeterminate')
  assert.equal(harness.calls.updateQueueCalls.length, 1)
})

test('a generation replaced while resolving the binding cancels an updateQueue before dispatch', async () => {
  const harness = writerHarness()
  const captured = harness.generation.source
  // The generation moves between the pre-dispatch capture and the binding
  // resolution; the occurrence write must not be dispatched.
  const sessions: RemoteWriteSessionsSource = {
    retain: harness.source.retain,
    binding: id => {
      harness.generation.set({ id: 2 })
      return harness.source.binding(id)
    },
  }
  const writer = new RemoteSessionWriter(sessions, captured, okSerializer())
  assert.deepEqual(await writer.updateQueue('session-a', 'item-7', { kind: 'remove' }), { kind: 'cancelled' })
  assert.equal(harness.calls.updateQueueCalls.length, 0)
})

test('resumeQueue resolves the binding, pins the exact generation, releases it once, and returns committed', async () => {
  const harness = writerHarness()
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  assert.deepEqual(await writer.resumeQueue('session-a'), { kind: 'committed', value: undefined })
  assert.equal(harness.calls.resumeQueueCalls, 1)
  assert.deepEqual(harness.references.retains.map(entry => entry.source), ['tuiOperation'])
  assert.deepEqual(harness.references.releases, ['session-a'], 'the temporary pin releases exactly once')
})

test('an unbound Session refuses resumeQueue as session/not-found and never retains a cold Session', async () => {
  const harness = writerHarness()
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  const outcome = await writer.resumeQueue('missing')
  assert.equal(outcome.kind, 'rejected')
  assert.equal(outcome.kind === 'rejected' ? outcome.error.code : undefined, 'session/not-found')
  assert.equal(harness.calls.resumeQueueCalls, 0)
  assert.deepEqual(harness.references.retains, [], 'a cold identity must never be retained or materialized')
})

test('a disconnected or generation-replaced resumeQueue is cancelled before dispatch', async () => {
  const disconnected = writerHarness()
  disconnected.generation.set(undefined)
  const disconnectedWriter = new RemoteSessionWriter(disconnected.source, disconnected.generation.source, okSerializer())
  assert.deepEqual(await disconnectedWriter.resumeQueue('session-a'), { kind: 'cancelled' })
  assert.equal(disconnected.calls.resumeQueueCalls, 0)

  const replaced = writerHarness()
  const captured = replaced.generation.source
  const sessions: RemoteWriteSessionsSource = {
    retain: replaced.source.retain,
    binding: id => {
      replaced.generation.set({ id: 2 })
      return replaced.source.binding(id)
    },
  }
  const replacedWriter = new RemoteSessionWriter(sessions, captured, okSerializer())
  assert.deepEqual(await replacedWriter.resumeQueue('session-a'), { kind: 'cancelled' })
  assert.equal(replaced.calls.resumeQueueCalls, 0, 'a replaced generation receives no wake dispatch')
})

test('resumeQueue business refusals keep their code, details and actionable guidance', async () => {
  const busy = writerHarness()
  busy.setResumeResult({
    ok: false,
    error: new RemoteError('session/agent-busy', 'session "session-a" is owned by subagent routing', { reason: 'use subagent delivery for this child session' }),
  })
  const busyWriter = new RemoteSessionWriter(busy.source, busy.generation.source, okSerializer())
  const busyOutcome = await busyWriter.resumeQueue('session-a')
  assert.equal(busyOutcome.kind, 'rejected')
  if (busyOutcome.kind !== 'rejected') throw new Error('unreachable')
  assert.equal(busyOutcome.error.code, 'session/agent-busy')
  assert.match(busyOutcome.error.message, /owned by subagent routing/u)
  assert.equal(busy.calls.resumeQueueCalls, 1, 'the refusal is dispatched once and never replayed')

  const held = writerHarness()
  held.setResumeResult({
    ok: false,
    error: { code: 'session/writer-held', message: 'internal writer diagnostic', details: { sessionId: 'session-a' } },
  })
  const heldWriter = new RemoteSessionWriter(held.source, held.generation.source, okSerializer())
  const heldOutcome = await heldWriter.resumeQueue('session-a')
  assert.equal(heldOutcome.kind, 'rejected')
  if (heldOutcome.kind !== 'rejected') throw new Error('unreachable')
  assert.equal(heldOutcome.error.code, 'session/writer-held')
  assert.deepEqual(heldOutcome.error.details, { sessionId: 'session-a' })
  assert.equal(heldOutcome.error.message, SESSION_WRITER_HELD_GUIDANCE)
  assert.equal(held.calls.resumeQueueCalls, 1, 'writer contention is never retried')
})

test('gateway/cancelled resumeQueue is cancelled, not rejected', async () => {
  const harness = writerHarness()
  harness.setResumeResult({ ok: false, error: new RemoteError('gateway/cancelled', 'cancelled', {}) })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  assert.deepEqual(await writer.resumeQueue('session-a'), { kind: 'cancelled' })
  assert.equal(harness.calls.resumeQueueCalls, 1)
})

test('gateway/internal and gateway/result-invalid resumeQueue are indeterminate, never rejected', async () => {
  for (const code of ['gateway/internal', 'gateway/result-invalid']) {
    const harness = writerHarness()
    harness.setResumeResult({ ok: false, error: { code, message: 'carrier failure' } })
    const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
    const outcome = await writer.resumeQueue('session-a')
    assert.equal(outcome.kind, 'indeterminate', code)
    assert.equal(harness.calls.resumeQueueCalls, 1, `${code}: the write is never replayed`)
  }
})

test('cancel maps the official verb without Direct knobs crossing the boundary', async () => {
  const harness = writerHarness()
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  assert.equal((await writer.cancel('session-a')).kind, 'committed')
  assert.equal(harness.calls.cancelCalls, 1)
})

test('rename returns the normalized accepted title and keeps the old one on rejection', async () => {
  const harness = writerHarness()
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  assert.deepEqual(await writer.rename('session-a', '  spaced  '), { kind: 'committed', value: { title: 'accepted' } })
  harness.setRenameResult({ ok: false, error: new RemoteError('session/title-invalid', 'invalid', { sessionId: 'session-a' as never }) })
  const rejected = await writer.rename('session-a', '   ')
  assert.equal(rejected.kind, 'rejected')
  assert.equal(rejected.kind === 'rejected' ? rejected.error.code : undefined, 'session/title-invalid')
})

test('a session/writer-held rename refusal is rejected with code, details and guidance', async () => {
  // C1 qualification only: the official rc.2 `session.rename` resolves the
  // Agent before the title mutation, so writer-held proves no rename happened.
  const harness = writerHarness()
  harness.setRenameResult({
    ok: false,
    error: new RemoteError('session/writer-held', 'internal writer diagnostic', { sessionId: 'session-a' as never }),
  })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  const outcome = await writer.rename('session-a', 'held-title')
  assert.deepEqual(harness.calls.renameCalls, ['held-title'], 'the rename is dispatched exactly once')
  assert.equal(outcome.kind, 'rejected')
  if (outcome.kind === 'rejected') {
    assert.equal(outcome.error.code, 'session/writer-held', 'the exact official code is preserved')
    assert.deepEqual(outcome.error.details, { sessionId: 'session-a' }, 'the official failure details are preserved')
    assert.equal(outcome.error.message, SESSION_WRITER_HELD_GUIDANCE, 'the shared actionable guidance is the user copy')
  }
})

test('refreshTitle is explicitly unsupported on the Remote path', async () => {
  const harness = writerHarness()
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  const outcome = await writer.refreshTitle('session-a', new AbortController().signal)
  assert.equal(outcome.kind, 'unsupported')
})

test('an ordinary write pins the exact generation for its whole round-trip and releases it once', async () => {
  const harness = writerHarness()
  const pinned = harness.references.live('session-a')
  assert.ok(pinned !== undefined)
  const observed: Array<{ retains: number; releases: number; live: unknown }> = []
  const serializer = okSerializer({
    onSerialize: () => {
      observed.push({
        retains: harness.references.retains.length,
        releases: harness.references.releases.length,
        live: harness.references.live('session-a'),
      })
    },
  })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, serializer)
  assert.deepEqual(await writer.prompt('session-a', {}, 'queue'), { kind: 'committed', value: undefined })
  // During serialization the exact generation is pinned and nothing released.
  assert.deepEqual(observed, [{ retains: 1, releases: 0, live: pinned }])
  assert.deepEqual(harness.references.retains.map(entry => entry.source), ['tuiOperation'])
  assert.deepEqual(harness.references.releases, ['session-a'], 'the temporary pin releases exactly once')
  assert.equal(harness.references.live('session-a'), pinned,
    'the pinned generation must still be the live one after the operation')
})

test('a replaced live binding under the operation fails the dispatch closed', async () => {
  const harness = writerHarness()
  const pinned = harness.references.live('session-a')
  assert.ok(pinned !== undefined)
  // Force the live binding for the id to be a DIFFERENT object during
  // serialization — the case a Client that retires a generation without
  // waiting for reference exhaustion would produce. Binding PRESENCE must not
  // authorize the dispatch; identity must.
  const serializer = okSerializer({
    onSerialize: () => {
      harness.references.setBinding('session-a', { session: harness.source.binding('session-a')!.session })
      assert.notEqual(harness.references.live('session-a'), pinned)
    },
  })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, serializer)
  const outcome = await writer.prompt('session-a', {}, 'queue')
  assert.deepEqual(outcome, { kind: 'cancelled' }, 'a replaced generation must not receive the prompt')
  assert.deepEqual(harness.calls.promptCalls, [], 'nothing may reach the Host for a replaced generation')
  assert.equal(harness.calls.abandonCalls, 1, 'the local echo is abandoned, so the draft is restored')
})

test('session/writer-held is a rejected prompt with preserved details and actionable guidance', async () => {
  const harness = writerHarness()
  harness.setPromptResult({
    ok: false,
    error: { code: 'session/writer-held', message: 'internal writer diagnostic', details: { sessionId: 'session-a' } },
  })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  const outcome = await writer.prompt('session-a', {}, 'queue')
  assert.equal(outcome.kind, 'rejected', 'a held writer proves the prompt was never admitted')
  if (outcome.kind !== 'rejected') throw new Error('unreachable')
  assert.equal(outcome.error.code, 'session/writer-held')
  assert.deepEqual(outcome.error.details, { sessionId: 'session-a' })
  assert.ok(outcome.error.message.includes('already in use'),
    `the held-writer message must be actionable: ${outcome.error.message}`)
  // The draft-restoring caller relies on a KNOWN rejection, and no retry is
  // legal: exactly one prompt was dispatched.
  assert.equal(harness.calls.promptCalls.length, 1)
  assert.deepEqual(harness.references.releases, ['session-a'], 'the temporary pin releases exactly once')
})

test('session/writer-held queue mutation is rejected with details and never retried', async () => {
  const harness = writerHarness()
  harness.setQueueResult({
    ok: false,
    error: { code: 'session/writer-held', message: 'internal writer diagnostic', details: { sessionId: 'session-a' } },
  })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer())
  const outcome = await writer.updateQueue('session-a', 'item-7', { kind: 'steer' })
  assert.equal(outcome.kind, 'rejected')
  if (outcome.kind !== 'rejected') throw new Error('unreachable')
  assert.deepEqual(outcome.error.details, { sessionId: 'session-a' })
  assert.equal(harness.calls.updateQueueCalls.length, 1, 'no automatic retry')
})

test('failure details are deeply detached and frozen, never Host-owned', () => {
  const issues = [{ path: 'cwd', message: 'required' }, { path: 'model', message: 'unknown' }]
  const outcome = classifyRemoteWriteFailure({
    code: 'gateway/arguments-invalid',
    message: 'invalid arguments',
    details: { issues, nested: { reason: 'x' } },
  })
  assert.equal(outcome.kind, 'rejected')
  if (outcome.kind !== 'rejected') throw new Error('unreachable')
  const details = outcome.error.details
  assert.ok(details !== undefined, 'a structured details bag must be preserved')
  assert.notEqual(details.issues, issues, 'a nested array must not be the Host value')
  assert.deepEqual(details.issues, issues)
  assert.ok(Object.isFrozen(details))
  assert.ok(Object.isFrozen(details.issues))
  assert.ok(Object.isFrozen((details.issues as readonly unknown[])[0]))
  assert.ok(Object.isFrozen(details.nested))
  // A later Host-side mutation cannot reach the adapter's copy.
  ;(issues[0] as { message: string }).message = 'mutated'
  assert.equal((details.issues as readonly { message: string }[])[0]?.message, 'required')
})

test('a write targets the generation that is live when it resolves, before and after a real release/re-retain', async () => {
  const harness = writerHarness()
  const first = harness.references.live('session-a')
  assert.ok(first !== undefined)
  const dispatched: unknown[] = []
  let serializations = 0
  const serializer = okSerializer({
    onSerialize: () => {
      serializations += 1
      // Only the FIRST write races the owner handoff; the second one runs on
      // the replacement generation by design.
      if (serializations > 1) return
      // The navigation owner hands off mid-serialize. The writer's own pin
      // keeps this exact generation retained, so no replacement can occur.
      harness.references.releaseHeld('session-a')
      assert.equal(harness.references.live('session-a'), first,
        'the bounded pin must keep the exact generation alive across the write')
    },
  })
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, serializer)
  const session = harness.source.binding('session-a')!.session
  const realPrompt = session.prompt
  session.prompt = (...args) => {
    dispatched.push(harness.references.live('session-a'))
    return realPrompt.apply(session, args)
  }
  assert.deepEqual(await writer.prompt('session-a', {}, 'queue'), { kind: 'committed', value: undefined })
  assert.equal(dispatched[0], first, 'the dispatch must target the pinned generation')

  // Only after the writer released its pin can the id be released and
  // re-materialized as a NEW generation (the real alpha.2 sequence).
  const second = { session }
  harness.references.setBinding('session-a', second)
  assert.notEqual(harness.references.live('session-a'), first, 'a re-retained id is a NEW generation')
  assert.deepEqual(await writer.prompt('session-a', {}, 'queue'), { kind: 'committed', value: undefined })
  assert.equal(dispatched[1], second, 'the next write must target the new generation, never a cached one')
})

// ── PR2: the official onAccept callback reaches the semantic port ───────────

test('an ordinary prompt forwards onAccepted into the official beginSubmission', async () => {
  const harness = writerHarness()
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer({ text: 'hi' }))
  let accepted = 0
  let acceptedWith: string | undefined
  const outcome = await writer.prompt('session-a', { text: 'hi' }, 'queue', {
    onAccepted: (officialRequestId?: string) => { accepted += 1; acceptedWith = officialRequestId },
  })
  assert.equal(outcome.kind, 'committed')
  assert.equal(accepted, 0, 'the official face here never fires onAccept')
  const input = harness.calls.beginInputs[0]!
  assert.equal(typeof input.onAccept, 'function', 'the callback is carried on the official echo input')
  input.onAccept?.('rpc-test')
  assert.equal(accepted, 1)
  assert.equal(acceptedWith, 'req-1', 'the adapter forwards the official handle requestId, not the callback argument')
  input.onAccept?.('rpc-test')
  assert.equal(accepted, 1, 'a hostile double-fire from the official face is deduped by the adapter latch')
})

test('a late official acceptance after a carrier failure still wins as accepted', async () => {
  const harness = writerHarness()
  const writer = new RemoteSessionWriter(harness.source, harness.generation.source, okSerializer({ text: 'hi' }))
  harness.setPromptResult({ ok: false, error: new Error('carrier died') })
  let accepted = 0
  const outcome = await writer.prompt('session-a', { text: 'hi' }, 'queue', {
    onAccepted: () => { accepted += 1 },
  })
  assert.equal(outcome.kind, 'indeterminate')
  // The official face fires acceptance AFTER the prompt already settled.
  harness.calls.beginInputs[0]!.onAccept?.('rpc-test')
  assert.equal(accepted, 1, 'the acceptance latch proves Host acceptance even after a late transport error')
})
