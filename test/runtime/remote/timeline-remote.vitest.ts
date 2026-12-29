/**
 * Remote Timeline port contracts: strict sequenced projection gating,
 * namespace-scoped config invalidation without false removal, and official
 * createTaskRequester delegation through the real RemoteSessionWriter.
 * @module @xmoon76/dsh-pi-tui/runtime/remote/timeline-remote.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ISessions, SessionBinding, SessionFace, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import { RemoteTimelinePort } from '../../../src/runtime/timeline/timeline-remote.ts'
import type { TimelineSettingsConfig } from '../../../src/runtime/timeline/port.ts'
import type { TimelineSettingsSnapshot, TimelineViewSnapshot } from '../../../src/domain/timeline/types.ts'
import { RemoteSessionWriter } from '../../../src/runtime/remote/session-writer-remote.ts'
import { RemoteConfigPort, type RemoteConfigRuntimeSource } from '../../../src/runtime/remote/config-remote.ts'
import { loadTimelineHeadless } from '../../../src/runtime/timeline/loader.ts'

const NOW = 1_800_000_000_000

function viewWith(title: string): TimelineViewSnapshot {
  return {
    trees: [{
      id: 'tree-1', title, description: '', createdAt: NOW,
      tasks: [{
        id: 'task-1', parent: null, title: 'Task one', description: '', status: 'active',
        done: [1, 2], timeShare: 1, remaining: null, mode: 'serial', note: '', details: '',
        priority: null, createdAt: NOW, updatedAt: NOW, history: [],
      }],
    }],
    annotations: [],
    activeTreeId: 'tree-1',
    reports: [],
    error: null,
  }
}

function settingsOf(available: boolean): TimelineSettingsConfig {
  const listeners = new Set<() => void>()
  const state: TimelineSettingsSnapshot = {
    available, progressDecimals: 2, segmentedProgress: true, reportsEnabled: true,
  }
  return {
    read: () => state,
    refresh: async () => {},
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

function makeReadPort(projection: () => Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: unknown }>) {
  let loadCalls = 0
  const loadHeadless = async () => {
    loadCalls += 1
    return await loadTimelineHeadless()
  }
  const port = new RemoteTimelinePort({
    sessions: {} as Pick<ISessions, 'using' | 'binding'>,
    remote: { session: { projections: async () => await projection() } },
    connection: { generation: { getSnapshot: () => ({ id: 1 }), subscribe: () => () => {} } },
    sessionWriter: {
      prompt: async () => ({ kind: 'cancelled' }),
      updateQueue: async () => ({ kind: 'cancelled' }),
      cancel: async () => ({ kind: 'cancelled' }),
      rename: async () => ({ kind: 'cancelled' }),
      refreshTitle: async () => ({ kind: 'ok', title: undefined }),
    },
    settings: settingsOf(true),
    loadHeadless,
  })
  return { port, get loadCalls() { return loadCalls } }
}

test('only a sequenced projection with values can produce a ready Timeline view', async () => {
  const valid = viewWith('Ready')
  const migration = makeReadPort(async () => ({
    ok: true,
    value: { kind: 'migration-required', values: { timeline: valid } },
  }))
  assert.deepEqual(
    await migration.port.readFreshView('s1', new AbortController().signal),
    { kind: 'unavailable', reason: 'migration-required' },
    'migration-required cache hints are never parsed as the current view',
  )
  assert.equal(migration.loadCalls, 0)

  const nullRead = makeReadPort(async () => ({ ok: true, value: null }))
  assert.deepEqual(await nullRead.port.readFreshView('s1', new AbortController().signal), {
    kind: 'unavailable', reason: 'not-sequenced',
  })
  assert.equal(nullRead.loadCalls, 0)

  const absent = makeReadPort(async () => ({ ok: true, value: { kind: 'sequenced', values: {} } }))
  assert.deepEqual(await absent.port.readFreshView('s1', new AbortController().signal), { kind: 'absent' })
  assert.equal(absent.loadCalls, 0)

  const schemaError = makeReadPort(async () => ({
    ok: true,
    value: { kind: 'sequenced', values: { timeline: { trees: 'bad' } } },
  }))
  const schemaOutcome = await schemaError.port.readFreshView('s1', new AbortController().signal)
  assert.equal(schemaOutcome.kind, 'schema-error')
  assert.equal(schemaError.loadCalls, 1)

  const rpcError = makeReadPort(async () => ({ ok: false, error: { message: 'transport lost' } }))
  assert.deepEqual(await rpcError.port.readFreshView('s1', new AbortController().signal), {
    kind: 'rpc-error', message: 'transport lost',
  })

  const ready = makeReadPort(async () => ({
    ok: true,
    value: { kind: 'sequenced', values: { timeline: valid } },
  }))
  const readyOutcome = await ready.port.readFreshView('s1', new AbortController().signal)
  assert.equal(readyOutcome.kind, 'ready')
  if (readyOutcome.kind === 'ready') assert.equal(readyOutcome.view.trees[0]!.title, 'Ready')

  const controller = new AbortController()
  controller.abort()
  assert.deepEqual(await ready.port.readFreshView('s1', controller.signal), { kind: 'cancelled' })
})

test('namespace-scoped config subscription reports updates and HMR removal but never a failed describe', async () => {
  let generation: { id: number } | undefined = { id: 1 }
  const generationListeners = new Set<() => void>()
  const eventListeners = new Map<string, Set<(...args: unknown[]) => void>>()
  let namespaces: { ns: string; value?: unknown; revision?: number }[] = []
  let failDescribe = false
  const settings = {
    describe: async () => failDescribe
      ? { ok: false as const, error: { code: 'gateway/internal', message: 'settings read lost' } }
      : { ok: true as const, value: { writable: true, hasDocument: true, namespaces: structuredClone(namespaces) } },
    update: async () => ({ ok: true as const, value: {} }),
    replace: async () => ({ ok: true as const, value: {} }),
    mutate: async () => ({ ok: true as const, value: {} }),
  }
  const remote = {
    settings,
    credentials: {
      describe: async () => ({ ok: true as const, value: {} }),
      set: async () => ({ ok: true as const, value: undefined }),
      unset: async () => ({ ok: true as const, value: undefined }),
    },
    commands: { execute: async () => ({ ok: true as const, value: undefined }) },
    permissionPresets: { catalog: async () => ({ ok: true as const, value: { options: [] } }) },
    agentPresets: { list: async () => ({ ok: true as const, value: { presets: [] } }) },
    llm: { listConfigurableProviders: async () => ({ ok: true as const, value: [] }) },
    $on: (event: string, listener: (...args: unknown[]) => void) => {
      let set = eventListeners.get(event)
      if (set === undefined) {
        set = new Set()
        eventListeners.set(event, set)
      }
      set.add(listener)
      return () => { set!.delete(listener) }
    },
  }
  const emit = (event: string, ...args: unknown[]): void => {
    for (const listener of [...eventListeners.get(event) ?? []]) listener(...args)
  }
  const port = new RemoteConfigPort({
    remote,
    connection: {
      generation: {
        getSnapshot: () => generation,
        subscribe: (listener: () => void) => {
          generationListeners.add(listener)
          return () => { generationListeners.delete(listener) }
        },
      },
    },
  } as unknown as RemoteConfigRuntimeSource)
  const timeline = port.timeline!
  assert.equal(timeline.read().available, false)
  assert.equal(timeline.read().progressDecimals, 2)

  let notifications = 0
  const unsubscribe = timeline.subscribe(() => { notifications += 1 })
  await port.describe()
  assert.equal(notifications, 0, 'first describe has no previous value to diff')

  namespaces = [{
    ns: 'timeline-experimental',
    value: { progressDecimals: 1, segmentedProgress: false, reportsEnabled: false },
    revision: 1,
  }]
  emit('settings/document-updated', 'timeline-experimental', 2)
  assert.equal(notifications, 1, 'matching document-updated notifies immediately')
  await port.describe()
  assert.equal(notifications, 2, 'committing a changed namespace value notifies again')
  assert.deepEqual(timeline.read(), {
    available: true, progressDecimals: 1, segmentedProgress: false, reportsEnabled: false,
  })

  failDescribe = true
  namespaces = []
  await assert.rejects(() => port.describe())
  assert.equal(notifications, 2, 'a failed describe must not report a false namespace removal')
  assert.equal(timeline.read().available, true, 'last-known value stays readable')

  failDescribe = false
  await port.describe()
  assert.equal(notifications, 3, 'a successful removal commit notifies')
  assert.equal(timeline.read().available, false)

  generation = { id: 2 }
  for (const listener of [...generationListeners]) listener()
  assert.equal(notifications, 4, 'generation rollover notifies namespace listeners')
  unsubscribe()
  port.dispose()
})

test('createTaskRequester delegates prompt through RemoteSessionWriter and reports unknown delivery truthfully', async () => {
  const headless = await loadTimelineHeadless()
  const bindings = new Map<string, SessionBinding>()
  const promptCalls: Array<{ content: unknown; mode: string; signal: AbortSignal | undefined; requestId: string | undefined; beginInput: unknown }> = []
  let promptResult: { ok: true; value: { accepted: true } } | { ok: false; error: { code: string; message: string } } = {
    ok: true, value: { accepted: true },
  }
  let holdPrompt: { entered: () => void; result: Promise<void> } | undefined
  let generation = { id: 1 }
  const generationListeners = new Set<() => void>()
  const makeBinding = (sessionId: string): SessionBinding => {
    const face = {
      sessionId,
      projections: { faceOf: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }) },
      getSnapshot: () => ({ removed: false, openState: 'open', running: true }),
      beginSubmission: (input: unknown) => {
        ;(face as unknown as { lastBeginInput?: unknown }).lastBeginInput = input
        return { requestId: 'request-1', abandon: () => {} }
      },
      prompt: async (content: unknown, mode: string, signal?: AbortSignal) => {
        if (holdPrompt !== undefined) {
          holdPrompt.entered()
          await new Promise<void>((resolve, reject) => {
            if (signal?.aborted) {
              reject(new DOMException('aborted', 'AbortError'))
              return
            }
            const onAbort = (): void => {
              cleanup()
              reject(new DOMException('aborted', 'AbortError'))
            }
            const cleanup = (): void => { signal?.removeEventListener('abort', onAbort) }
            signal?.addEventListener('abort', onAbort, { once: true })
            holdPrompt!.result.then(() => { cleanup(); resolve() }, (error: unknown) => { cleanup(); reject(error) })
          })
        }
        promptCalls.push({
          content,
          mode,
          signal,
          requestId: 'request-1',
          beginInput: (face as unknown as { lastBeginInput?: unknown }).lastBeginInput,
        })
        return promptResult
      },
      updateQueue: async () => ({ ok: true as const, value: { accepted: true as const } }),
      resumeQueue: async () => ({ ok: true as const, value: { accepted: true as const } }),
      cancel: async () => ({ ok: true as const, value: { accepted: true as const } }),
      rename: async () => ({ ok: true as const, value: { title: sessionId, seq: 1 } }),
      readAttachment: async () => ({ ok: false, error: { message: 'none' } }),
      subscribe: () => () => {},
    } as unknown as SessionFace
    const binding = { sessionId, session: face } as unknown as SessionBinding
    bindings.set(sessionId, binding)
    return binding
  }
  makeBinding('s1')
  const rawSessions = {
    binding: (id: string) => bindings.get(id),
    retain: (target: unknown) => {
      const binding = bindings.get(String(target))!
      return {
        sessionId: String(target), binding, ready: Promise.resolve(binding),
        release: () => {},
      }
    },
    using: async (
      target: unknown,
      _options: unknown,
      operation: (reference: SessionReference) => unknown,
    ) => {
      const binding = bindings.get(String(target))!
      const reference: SessionReference = {
        sessionId: String(target) as SessionReference['sessionId'],
        binding,
        ready: Promise.resolve(binding),
        release: () => {},
        [Symbol.dispose]: () => {},
      }
      return await operation(reference)
    },
  } as unknown as Pick<ISessions, 'using' | 'binding'>
  const writer = new RemoteSessionWriter(
    rawSessions as never,
    {
      getSnapshot: () => generation,
      subscribe: (listener: () => void) => {
        generationListeners.add(listener)
        return () => { generationListeners.delete(listener) }
      },
    },
    {
      preflight: (prepared: unknown) => {
        const prompt = prepared as { text: string }
        return {
          kind: 'ok' as const,
          needsFileUploads: false,
          echo: { text: prompt.text, attachments: [] },
        }
      },
      serialize: async (prepared: unknown) => {
        const prompt = prepared as { text: string; segments: readonly { type: 'text'; text: string }[] }
        return {
          kind: 'ok' as const,
          content: prompt.segments,
          echo: { text: prompt.text, attachments: [] },
        }
      },
    },
  )
  const rpcCalls: Array<Record<string, unknown>> = []
  let annotationHasReply = false
  const rpc = {
    call: async (_channel: string, _method: string, payload: unknown) => {
      const value = payload as Record<string, unknown>
      rpcCalls.push(value)
      if (value.action === 'control') {
        return {
          ok: true as const,
          value: {
            action: 'control',
            annotation: {
              id: value.id,
              target: value.target,
              text: value.text,
              createdAt: NOW,
              reply: null,
              control: { action: value.intent, delivery: 'sending', outcome: null },
            },
            dispatch: true,
            context: {},
          },
        }
      }
      if (value.action === 'delivery') return { ok: true as const, value: { action: 'delivery' } }
      if (value.action === 'priority') return { ok: true as const, value: { action: 'priority' } }
      if (value.action === 'annotate') {
        return {
          ok: true as const,
          value: {
            action: 'annotate',
            annotation: {
              id: value.id,
              target: value.target,
              text: value.text,
              createdAt: NOW,
              reply: annotationHasReply ? { text: 'agent reply', createdAt: NOW + 1 } : null,
            },
            context: {},
          },
        }
      }
      throw new Error(`unexpected action ${String(value.action)}`)
    },
  }
  const port = new RemoteTimelinePort({
    sessions: rawSessions,
    remote: {
      session: {
        projections: async () => ({ ok: true as const, value: { kind: 'sequenced', values: {} } }),
      },
    },
    connection: {
      generation: {
        getSnapshot: () => generation,
        subscribe: (listener: () => void) => {
          generationListeners.add(listener)
          return () => { generationListeners.delete(listener) }
        },
      },
      rpc,
    },
    sessionWriter: writer,
    settings: settingsOf(true),
    loadHeadless: loadTimelineHeadless,
  })
  const activeRequesterRef: { current: { close(): Promise<void> } | undefined } = { current: undefined }
  const currentRequester = (): { close(): Promise<void> } | undefined => activeRequesterRef.current
  const context = {
    sessionId: 's1',
    assertCurrent: () => {},
    setActiveRequester: (requester: { close(): Promise<void> } | undefined) => { activeRequesterRef.current = requester },
  }
  const sendResult = await port.executeAction(context, {
    kind: 'send', action: 'pause', tree: { id: 'tree-1', title: 'Tree' },
    task: { id: 'task-1', title: 'Task one' },
  })
  assert.deepEqual(sendResult, { kind: 'send', promptDeliveryFailed: false })
  assert.equal(promptCalls.length, 1)
  assert.equal(promptCalls[0]!.mode, 'steer', 'running session uses steer')
  assert.equal(promptCalls[0]!.requestId, 'request-1')
  assert.ok(promptCalls[0]!.signal instanceof AbortSignal)
  assert.equal((promptCalls[0]!.beginInput as { onAccept?: unknown }).onAccept, undefined,
    'no acceptance callback: the composer draft is never cleared')
  assert.ok(rpcCalls.some(call => call.action === 'control'))
  assert.ok(rpcCalls.some(call => call.action === 'delivery' && call.delivery === 'accepted'))
  assert.equal(currentRequester(), undefined)

  // Prompt failure is recorded as unknown delivery and surfaces in the result.
  promptResult = { ok: false, error: { code: 'gateway/internal', message: 'lost' } }
  rpcCalls.length = 0
  const failedResult = await port.executeAction(context, {
    kind: 'send', action: 'resume', tree: { id: 'tree-1', title: 'Tree' },
  })
  assert.equal(failedResult.kind, 'send')
  if (failedResult.kind === 'send') assert.equal(failedResult.promptDeliveryFailed, true)
  assert.ok(rpcCalls.some(call => call.action === 'delivery' && call.delivery === 'unknown'))

  // Annotation with a saved reply skips the prompt and returns notified.
  annotationHasReply = true
  const notified = await port.executeAction(context, {
    kind: 'annotate', id: 'note-0123456789abcdef',
    target: { kind: 'tree', tree: 'tree-1' }, text: 'note',
  })
  assert.deepEqual(notified, { kind: 'annotate', notified: true, promptDeliveryFailed: false })
  // Annotation without a reply posts the message; prompt failure is notified:false.
  annotationHasReply = false
  promptResult = { ok: true, value: { accepted: true } }
  const posted = await port.executeAction(context, {
    kind: 'annotate', id: 'note-0123456789abcdee',
    target: { kind: 'report', report: 'report-1' }, text: 'note two',
  })
  assert.deepEqual(posted, { kind: 'annotate', notified: true, promptDeliveryFailed: false })
  promptResult = { ok: false, error: { code: 'gateway/internal', message: 'lost' } }
  const unconfirmed = await port.executeAction(context, {
    kind: 'annotate', id: 'note-0123456789abcdef',
    target: { kind: 'tree', tree: 'tree-1' }, text: 'note three',
  })
  assert.deepEqual(unconfirmed, { kind: 'annotate', notified: false, promptDeliveryFailed: true })

  // close() aborts the in-flight prompt signal and settles the action.
  promptResult = { ok: true, value: { accepted: true } }
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  holdPrompt = { entered: () => { entered.resolve() }, result: release.promise }
  const pendingAction = port.executeAction(context, {
    kind: 'send', action: 'pause', tree: { id: 'tree-1', title: 'Tree' },
  }).then(
    value => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  )
  await entered.promise
  const requesterToClose = currentRequester()
  assert.ok(requesterToClose !== undefined)
  await requesterToClose.close()
  release.resolve()
  const abortedResult = await pendingAction
  assert.equal(abortedResult.ok, false, 'closing the requester aborts the in-flight prompt')
  assert.ok(!abortedResult.ok && abortedResult.error instanceof Error)
  holdPrompt = undefined
  assert.equal(headless.CONTROL_WAIT_MS, 120_000)
})

test('RemoteSessionWriter aborts a pre-dispatched prompt when its signal is already aborted', async () => {
  let promptDispatched = false
  const binding = {
    session: {
      beginSubmission: () => ({ requestId: 'req', abandon: () => {} }),
      prompt: async () => {
        promptDispatched = true
        return { ok: true as const, value: { accepted: true as const } }
      },
    },
  }
  const sessions = {
    binding: () => binding,
    retain: () => ({ binding, ready: Promise.resolve(binding), release: () => {} }),
  }
  const writer = new RemoteSessionWriter(
    sessions as never,
    { getSnapshot: () => ({ id: 1 }), subscribe: () => () => {} },
    {
      preflight: () => ({ kind: 'ok' as const, needsFileUploads: false, echo: { text: 'x', attachments: [] } }),
      serialize: async () => ({ kind: 'ok' as const, content: [{ type: 'text' as const, text: 'x' }], echo: { text: 'x', attachments: [] } }),
    },
  )
  const aborted = new AbortController()
  aborted.abort()
  const outcome = await writer.prompt('s1', { sessionId: 's1', text: 'x', segments: [{ type: 'text', text: 'x' }] }, 'queue', { signal: aborted.signal })
  assert.deepEqual(outcome, { kind: 'cancelled' })
  assert.equal(promptDispatched, false)
})
