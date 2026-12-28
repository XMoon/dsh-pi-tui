import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  RemoteSessionReader,
  collectSessionSearchStream,
  type RemoteProjectionValues,
  type RemoteSessionBinding,
  type RemoteSessionListRow,
  type RemoteSessionListState,
  type RemoteSessionsReadSource,
} from '../../../src/runtime/remote/session-reader-remote.ts'
import { createObservableGenerationHarness } from '../../support/remote-generation.ts'
import type { SessionContentSearchPage, SessionSummary } from '../../../src/runtime/session-reader-port.ts'
import type { SessionSearchFrame, SessionSearchStreamRequest } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionId } from '@deepseek-ai/dsh-session'
function listRow(
  id: string,
  updatedAt: number,
  extra: Partial<RemoteSessionListRow> = {},
): RemoteSessionListRow {
  return { id, updatedAt, running: false, ...extra }
}

function state(
  ids: readonly string[],
  byId: Readonly<Record<string, RemoteSessionListRow>>,
  phase: RemoteSessionListState['phase'] = 'ready',
): RemoteSessionListState {
  return { ids, byId, phase, projectionsBySession: {} }
}

function binding(values: RemoteProjectionValues & Readonly<Record<string, unknown>>): RemoteSessionBinding {
  return {
    session: {
      projections: {
        faceOf: (key: string) => ({
          getSnapshot: () => key === 'title' ? values.title
            : key === 'agentPreset' ? values.agentPreset
            : values[key],
          subscribe: () => () => {},
        }),
      },
    },
  }
}

function hit(sessionId: string, snippet: string): Extract<SessionSearchFrame, { type: 'matches' }>['items'][number] {
  return { sessionId: SessionId(sessionId), field: 'prompt', snippet, highlights: [] }
}

function streamOf(...frames: SessionSearchFrame[]): AsyncIterable<SessionSearchFrame> {
  return (async function* () {
    for (const frame of frames) yield frame
  })()
}

function doneStream(overrides: Partial<Extract<SessionSearchFrame, { type: 'done' }>> = {}): AsyncIterable<SessionSearchFrame> {
  return streamOf({ type: 'done', available: true, complete: true, hasMore: false, ...overrides })
}

function remoteSource(options: {
  state: RemoteSessionListState
  refresh?: () => Promise<void>
  searchStream?: (
    request: SessionSearchStreamRequest,
    signal: AbortSignal,
  ) => AsyncIterable<SessionSearchFrame>
  bindings?: Readonly<Record<string, RemoteSessionBinding>>
}): RemoteSessionsReadSource & { refreshCalls: number; searchCalls: string[] } {
  let refreshCalls = 0
  const searchCalls: string[] = []
  return {
    list: {
      getSnapshot: () => options.state,
      subscribe: () => () => {},
    },
    refresh: async () => {
      refreshCalls += 1
      await options.refresh?.()
    },
    searchStream: (request, signal) => {
      searchCalls.push(request.query)
      return options.searchStream === undefined
        ? doneStream()
        : options.searchStream(request, signal)
    },
    binding: id => options.bindings?.[id],
    get refreshCalls() { return refreshCalls },
    searchCalls,
  }
}

function directRow(id: string, updatedAt: number, extra: Partial<SessionSummary> = {}): SessionSummary {
  return { id, updatedAt, createdAt: updatedAt, live: false, ...extra }
}

const emptyPage = (): SessionContentSearchPage => ({ items: [], hasMore: false, complete: true })

test('list maps official ids/order/activity and never treats running as Direct live', async () => {
  const generations = createObservableGenerationHarness()
  const source = remoteSource({
    state: state(
      ['session-b', 'session-a'],
      {
        'session-a': listRow('row-a', 10, { cwd: '/a', running: true }),
        'session-b': listRow('session-b', 20, { cwd: '/b', parentId: 'session-root', origin: 'subagent' }),
        // Addressed children can be present in byId but are not list rows.
        'session-addressed-child': listRow('session-addressed-child', 30, { cwd: '/child', running: true }),
      },
    ),
  })
  const reader = new RemoteSessionReader(source, generations.source)

  const rows = await reader.list('session-a')
  assert.deepEqual(rows, [
    { id: 'session-b', updatedAt: 20, cwd: '/b', parentSession: 'session-root', origin: 'subagent', live: false },
    { id: 'session-a', updatedAt: 10, cwd: '/a', live: false },
  ])
  assert.equal(source.refreshCalls, 1)
})

test('read operations never touch a write-capable source surface', async () => {
  const generations = createObservableGenerationHarness()
  const writes: string[] = []
  const source = remoteSource({ state: state(['session-a'], { 'session-a': listRow('session-a', 1) }) })
  const guarded = new Proxy(source, {
    get(target, property, receiver) {
      if (['create', 'fork', 'prompt', 'rename', 'cancel', 'updateQueue'].includes(String(property))) {
        writes.push(String(property))
        throw new Error(`unexpected Remote write: ${String(property)}`)
      }
      return Reflect.get(target, property, receiver)
    },
  })
  const reader = new RemoteSessionReader(guarded, generations.source)
  const rows = await reader.list(undefined)
  await reader.projectionBatch(rows ?? [])
  await reader.search('fixture', undefined, 'include')
  assert.deepEqual(writes, [])
})

test('list passes the official formatStatus through verbatim and never invents one', async () => {
  const generations = createObservableGenerationHarness()
  const source = remoteSource({
    state: state(
      ['session-current', 'session-migrating', 'session-absent'],
      {
        'session-current': listRow('session-current', 30, { cwd: '/x', formatStatus: 'current' }),
        'session-migrating': listRow('session-migrating', 20, { cwd: '/y', formatStatus: 'migration-required' }),
        // The Client omitted the fact: the adapter must not guess from cwd or a
        // header, so the field stays ABSENT (never an empty string/boolean).
        'session-absent': listRow('session-absent', 10, { cwd: '/a' }),
      },
    ),
  })
  const reader = new RemoteSessionReader(source, generations.source)

  const rows = await reader.list(undefined)
  assert.deepEqual(rows, [
    { id: 'session-current', updatedAt: 30, cwd: '/x', live: false, formatStatus: 'current' },
    { id: 'session-migrating', updatedAt: 20, cwd: '/y', live: false, formatStatus: 'migration-required' },
    { id: 'session-absent', updatedAt: 10, cwd: '/a', live: false },
  ])
  assert.equal(Object.hasOwn(rows?.[2] ?? {}, 'formatStatus'), false,
    'an absent official fact must not become a client-side value')
})

test('list maps the official blank bit as true/false/unknown on pull and push', async () => {
  const generations = createObservableGenerationHarness()
  const source = remoteSource({
    state: state(
      ['session-blank', 'session-started', 'session-unknown'],
      {
        'session-blank': listRow('session-blank', 30, { blank: true }),
        'session-started': listRow('session-started', 20, { blank: false }),
        'session-unknown': listRow('session-unknown', 10),
      },
    ),
  })
  const reader = new RemoteSessionReader(source, generations.source)

  const rows = await reader.list(undefined)
  assert.deepEqual(rows, [
    { id: 'session-blank', updatedAt: 30, cwd: undefined, live: false, blank: true },
    { id: 'session-started', updatedAt: 20, cwd: undefined, live: false, blank: false },
    { id: 'session-unknown', updatedAt: 10, cwd: undefined, live: false },
  ])
  assert.equal(Object.hasOwn(rows?.[2] ?? {}, 'blank'), false,
    'an omitted official bit stays unknown instead of becoming false')
  assert.deepEqual(reader.observableList?.getSnapshot().rows, rows,
    'the observable snapshot uses the same tri-state row mapping')
})

test('list distinguishes pending/disconnected from an established empty list', async () => {
  const generations = createObservableGenerationHarness()
  const pendingSource = remoteSource({ state: state([], {}, 'pending') })
  const pendingReader = new RemoteSessionReader(pendingSource, generations.source)
  assert.equal(await pendingReader.list(undefined), undefined)
  assert.equal(pendingSource.refreshCalls, 1)

  const emptySource = remoteSource({ state: state([], {}) })
  const emptyReader = new RemoteSessionReader(emptySource, generations.source)
  assert.deepEqual(await emptyReader.list(undefined), [])

  generations.set(undefined)
  assert.equal(await emptyReader.list(undefined), undefined)
  assert.equal(emptySource.refreshCalls, 1, 'disconnected reads do not refresh')
})

test('list rejects when its caller aborts during the official refresh', async () => {
  const generations = createObservableGenerationHarness()
  const refresh = Promise.withResolvers<void>()
  const source = remoteSource({ state: state([], {}), refresh: async () => refresh.promise })
  const reader = new RemoteSessionReader(source, generations.source)
  const controller = new AbortController()
  const pending = reader.list(undefined, controller.signal)
  controller.abort()
  refresh.resolve()
  await assert.rejects(pending, /abort/i)
})

test('projectionBatch prefers list projection values and falls back to bound Client faces', async () => {
  const generations = createObservableGenerationHarness()
  const bindCalls: string[] = []
  const source = remoteSource({
    state: state(['session-listed', 'session-bound', 'session-missing'], {
      'session-listed': listRow('session-listed', 10, {
        projectionValues: { title: 'listed title', agentPreset: 'listed-preset' },
      }),
      'session-bound': listRow('session-bound', 9),
      'session-missing': listRow('session-missing', 8),
    }),
    bindings: {
      'session-bound': binding({ title: 'bound title', agentPreset: 'bound-preset' }),
      'session-missing': binding({}),
    },
  })
  const originalBinding = source.binding
  source.binding = id => {
    bindCalls.push(id)
    return originalBinding(id)
  }
  const reader = new RemoteSessionReader(source, generations.source)

  const result = await reader.projectionBatch([
    directRow('session-listed', 10),
    directRow('session-bound', 9),
    directRow('session-missing', 8),
  ])
  assert.deepEqual([...result], [
    ['session-listed', { title: 'listed title', preset: 'listed-preset' }],
    ['session-bound', { title: 'bound title', preset: 'bound-preset' }],
  ])
  assert.deepEqual(bindCalls, ['session-bound', 'session-missing'])
})

test('projectionBatch rejects pre-aborted calls and returns no values while disconnected', async () => {
  const generations = createObservableGenerationHarness()
  const source = remoteSource({ state: state([], {}) })
  const reader = new RemoteSessionReader(source, generations.source)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(reader.projectionBatch([], controller.signal), /abort/i)

  generations.set(undefined)
  assert.deepEqual(await reader.projectionBatch([directRow('missing', 1)]), new Map())
})

test('search maps multi-batch streamed matches in order with authoritative done flags', async () => {
  const generations = createObservableGenerationHarness()
  let receivedSignal: AbortSignal | undefined
  let receivedRequest: SessionSearchStreamRequest | undefined
  const source = remoteSource({
    state: state([], {}),
    searchStream: (request, signal) => {
      receivedRequest = request
      receivedSignal = signal
      return streamOf(
        { type: 'matches', items: [hit('session-a', 'answer')] },
        { type: 'matches', items: [hit('session-b', 'second')] },
        { type: 'done', hasMore: true, available: true, complete: false },
      )
    },
  })
  const reader = new RemoteSessionReader(source, generations.source)
  assert.deepEqual(await reader.search('needle', undefined, 'include'), {
    items: [
      { sessionId: 'session-a', snippet: 'answer' },
      { sessionId: 'session-b', snippet: 'second' },
    ],
    hasMore: true,
    complete: false,
  })
  assert.deepEqual(receivedRequest, { query: 'needle', archived: 'include' })
  assert.ok(receivedSignal !== undefined)
  assert.equal(source.searchCalls[0], 'needle')
  assert.deepEqual(
    await new RemoteSessionReader(remoteSource({ state: state([], {}) }), generations.source).search('empty', undefined, 'exclude'),
    emptyPage(),
  )
})

test('search maps unavailable provider frames to undefined while preserving business failures', async () => {
  const generations = createObservableGenerationHarness()
  const unavailable = remoteSource({
    state: state([], {}),
    searchStream: () => doneStream({ available: false, complete: false }),
  })
  assert.equal(await new RemoteSessionReader(unavailable, generations.source).search('needle', undefined, 'exclude'), undefined)

  const failure = { code: 'session/backend-failed', message: 'not empty' }
  const failed = remoteSource({
    state: state([], {}),
    searchStream: () => ({
      async *[Symbol.asyncIterator]() { throw failure },
    }),
  })
  await assert.rejects(
    new RemoteSessionReader(failed, generations.source).search('needle', undefined, 'exclude'),
    error => error === failure,
  )

  const internalFailure = { code: 'gateway/internal', message: 'session search failed unexpectedly' }
  const internalFailed = remoteSource({
    state: state([], {}),
    searchStream: () => ({
      async *[Symbol.asyncIterator]() { throw internalFailure },
    }),
  })
  await assert.rejects(
    new RemoteSessionReader(internalFailed, generations.source).search('needle', undefined, 'exclude'),
    error => error === internalFailure,
  )
})

test('search rejects a missing done frame and preserves abort semantics', async () => {
  const generations = createObservableGenerationHarness()
  const missingDone = remoteSource({
    state: state([], {}),
    searchStream: () => streamOf({ type: 'matches', items: [hit('session-a', 'partial')] }),
  })
  await assert.rejects(
    new RemoteSessionReader(missingDone, generations.source).search('needle', undefined, 'exclude'),
    /ended without done/u,
  )

  const controller = new AbortController()
  controller.abort()
  let calls = 0
  const source = remoteSource({
    state: state([], {}),
    searchStream: () => {
      calls += 1
      return doneStream()
    },
  })
  const reader = new RemoteSessionReader(source, generations.source)
  await assert.rejects(reader.search('needle', controller.signal, 'exclude'), /abort/i)
  assert.equal(calls, 0)

  const cancelled = remoteSource({
    state: state([], {}),
    searchStream: () => ({
      async *[Symbol.asyncIterator]() { throw { code: 'gateway/cancelled' } },
    }),
  })
  await assert.rejects(new RemoteSessionReader(cancelled, generations.source).search('needle', undefined, 'exclude'), /abort/i)

  const duringController = new AbortController()
  const during = remoteSource({
    state: state([], {}),
    searchStream: (_request, signal) => ({
      async *[Symbol.asyncIterator]() {
        yield await new Promise<SessionSearchFrame>((_resolve, reject) => {
          signal.addEventListener('abort', () => { reject({ code: 'gateway/cancelled' }) }, { once: true })
        })
      },
    }),
  })
  const pending = new RemoteSessionReader(during, generations.source).search('needle', duringController.signal, 'exclude')
  duringController.abort()
  await assert.rejects(pending, /abort/i)
})

test('search discards a result whose Connection generation changed while it was in flight', async () => {
  const generations = createObservableGenerationHarness()
  const deferred = Promise.withResolvers<void>()
  const source = remoteSource({
    state: state([], {}),
    searchStream: () => ({
      async *[Symbol.asyncIterator]() {
        await deferred.promise
        yield { type: 'matches', items: [hit('stale', 'old match')] } as const
        yield { type: 'done', available: true, complete: true, hasMore: false } as const
      },
    }),
  })
  const reader = new RemoteSessionReader(source, generations.source)
  const pending = reader.search('needle', undefined, 'exclude')
  generations.set({ id: 2 })
  deferred.resolve()
  assert.equal(await pending, undefined)
})

test('searchStream yields detached match batches and follow-up options while search keeps its old shape', async () => {
  const generations = createObservableGenerationHarness()
  let receivedRequest: SessionSearchStreamRequest | undefined
  const source = remoteSource({
    state: state([], {}),
    searchStream: (request) => {
      receivedRequest = request
      return streamOf(
        {
          type: 'matches',
          items: [{
            sessionId: SessionId('session-a'),
            field: 'response',
            snippet: 'needle in answer',
            highlights: [
              { start: 0, end: 6 },
              { start: 7, end: 9 },
              { start: -1, end: 2 },
              { start: 5, end: 5 },
              { start: 0, end: 99 },
            ],
          }],
        },
        { type: 'done', available: true, hasMore: true, complete: false, progress: { state: 'indexing' } },
      )
    },
  })
  const reader = new RemoteSessionReader(source, generations.source)
  const frames: unknown[] = []
  for await (const frame of reader.searchStream('needle', undefined, 'include', {
    expanded: true,
    seen: ['session-a', 'session-b'],
    continuation: true,
  })) frames.push(frame)
  assert.deepEqual(receivedRequest, {
    query: 'needle',
    archived: 'include',
    expanded: true,
    seen: ['session-a', 'session-b'],
    continuation: true,
  })
  assert.deepEqual(frames, [
    {
      type: 'matches',
      items: [{
        sessionId: 'session-a',
        snippet: 'needle in answer',
        field: 'response',
        highlights: [{ start: 0, end: 6 }, { start: 7, end: 9 }],
      }],
    },
    { type: 'done', available: true, hasMore: true, complete: false, progressState: 'indexing' },
  ])

  let defaultRequest: SessionSearchStreamRequest | undefined
  const defaultSource = remoteSource({
    state: state([], {}),
    searchStream: (request) => {
      defaultRequest = request
      return streamOf(
        { type: 'matches', items: [hit('session-a', 'needle')] },
        { type: 'done', available: true, hasMore: false, complete: false, progress: { state: 'settled' } },
      )
    },
  })
  const defaultFrames: unknown[] = []
  for await (const frame of new RemoteSessionReader(defaultSource, generations.source).searchStream(
    'plain',
    undefined,
    'exclude',
    { expanded: false, seen: [], continuation: false },
  )) defaultFrames.push(frame)
  assert.deepEqual(defaultRequest, { query: 'plain', archived: 'exclude' })
  assert.equal(Object.hasOwn(defaultRequest ?? {}, 'expanded'), false)
  assert.equal(Object.hasOwn(defaultRequest ?? {}, 'seen'), false)
  assert.equal(Object.hasOwn(defaultRequest ?? {}, 'continuation'), false)
  assert.deepEqual(defaultFrames.at(-1), {
    type: 'done', available: true, hasMore: false, complete: false, progressState: 'settled',
  })

  const page = await reader.search('needle', undefined, 'include', {
    expanded: true,
    seen: ['session-a', 'session-b'],
    continuation: true,
  })
  assert.deepEqual(page, {
    items: [{ sessionId: 'session-a', snippet: 'needle in answer' }],
    hasMore: true,
    complete: false,
    progressState: 'indexing',
  })

  const collected = await collectSessionSearchStream(streamOf(
    {
      type: 'matches',
      items: [{
        sessionId: SessionId('session-a'),
        field: 'response',
        snippet: 'needle in answer',
        highlights: [{ start: 0, end: 6 }],
      }],
    },
    { type: 'done', available: true, hasMore: true, complete: false, progress: { state: 'indexing' } },
  ))
  assert.deepEqual(collected, {
    items: [{ sessionId: 'session-a', snippet: 'needle in answer' }],
    available: true,
    complete: false,
    hasMore: true,
    progressState: 'indexing',
  })
  const withoutProgress = await collectSessionSearchStream(doneStream())
  assert.deepEqual(withoutProgress, {
    items: [],
    available: true,
    complete: true,
    hasMore: false,
  })
  assert.equal(Object.hasOwn(withoutProgress, 'progressState'), false)
  const invalidProgress = await collectSessionSearchStream(doneStream({
    progress: { state: 'not-a-state' } as never,
  }))
  assert.equal(Object.hasOwn(invalidProgress, 'progressState'), false)
})

test('searchStream aborts the underlying stream on a Connection generation switch and converges unavailable', async () => {
  const generations = createObservableGenerationHarness()
  let observedSignal: AbortSignal | undefined
  const source = remoteSource({
    state: state([], {}),
    searchStream: (_request, signal) => {
      observedSignal = signal
      return (async function* () {
        yield { type: 'matches', items: [hit('session-a', 'first match')] } as const
        await new Promise<never>((_resolve, reject) => {
          if (signal.aborted) {
            reject({ code: 'gateway/cancelled' })
            return
          }
          signal.addEventListener('abort', () => reject({ code: 'gateway/cancelled' }), { once: true })
        })
      })()
    },
  })
  const iterator = new RemoteSessionReader(source, generations.source)
    .searchStream('needle', undefined, 'exclude')[Symbol.asyncIterator]()
  const first = await iterator.next()
  assert.equal(first.done, false)
  assert.deepEqual(first.done ? undefined : first.value, {
    type: 'matches',
    items: [{ sessionId: 'session-a', snippet: 'first match', field: 'prompt', highlights: [] }],
  })
  const pending = iterator.next()
  generations.set({ id: 2 })
  assert.deepEqual(await pending, {
    done: false,
    value: { type: 'done', available: false, hasMore: false, complete: true },
  })
  assert.equal((await iterator.next()).done, true)
  assert.equal(observedSignal?.aborted, true, 'the generation switch aborts the official request signal')
})

test('searchStream rejects pre-aborted and mid-stream caller cancellation and skips RPC without a generation', async () => {
  const generations = createObservableGenerationHarness()
  let calls = 0
  const source = remoteSource({
    state: state([], {}),
    searchStream: (_request, signal) => {
      calls += 1
      return (async function* () {
        yield { type: 'matches', items: [hit('session-a', 'partial')] } as const
        await new Promise<never>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject({ code: 'gateway/cancelled' }), { once: true })
        })
      })()
    },
  })
  const reader = new RemoteSessionReader(source, generations.source)
  const pre = new AbortController()
  pre.abort()
  await assert.rejects(async () => {
    for await (const _frame of reader.searchStream('needle', pre.signal, 'exclude')) { /* consume */ }
  }, /abort/i)
  assert.equal(calls, 0)

  const mid = new AbortController()
  const iterator = reader.searchStream('needle', mid.signal, 'exclude')[Symbol.asyncIterator]()
  assert.equal((await iterator.next()).done, false)
  const pending = iterator.next()
  mid.abort()
  await assert.rejects(pending, /abort/i)
  assert.equal(calls, 1)

  generations.set(undefined)
  const unavailable: unknown[] = []
  for await (const frame of reader.searchStream('needle', undefined, 'exclude')) unavailable.push(frame)
  assert.deepEqual(unavailable, [{ type: 'done', available: false, hasMore: false, complete: true }])
  assert.equal(calls, 1, 'a missing Connection generation issues no official search RPC')
})

test('searchStream fails loud on a missing done frame and on an unknown frame', async () => {
  const generations = createObservableGenerationHarness()
  const missingDone = remoteSource({
    state: state([], {}),
    searchStream: () => streamOf({ type: 'matches', items: [hit('session-a', 'partial')] }),
  })
  await assert.rejects(async () => {
    for await (const _frame of new RemoteSessionReader(missingDone, generations.source)
      .searchStream('needle', undefined, 'exclude')) { /* consume */ }
  }, /ended without done/u)

  const unknown = remoteSource({
    state: state([], {}),
    searchStream: () => streamOf({ type: 'mystery' } as unknown as SessionSearchFrame),
  })
  await assert.rejects(async () => {
    for await (const _frame of new RemoteSessionReader(unknown, generations.source)
      .searchStream('needle', undefined, 'exclude')) { /* consume */ }
  }, /unknown frame/u)
})

test('blank reads the official Client Session-summary blank bit (v2 §0.6)', () => {
  const generations = createObservableGenerationHarness()
  const source = remoteSource({
    state: state(
      ['session-a', 'session-b'],
      {
        'session-a': listRow('session-a', 10, { blank: true }),
        'session-b': listRow('session-b', 20, { blank: false }),
      },
    ),
  })
  const reader = new RemoteSessionReader(source, generations.source)
  assert.equal(reader.blank('session-a'), true)
  assert.equal(reader.blank('session-b'), false)
  assert.equal(reader.blank('session-missing'), undefined)
})


// ── M3-3A: official contextPressure / turnOutline / sessionStatus reads ────

function pressureBinding(pressure: unknown, extra: Readonly<Record<string, unknown>> = {}): RemoteSessionBinding {
  return binding({ contextPressure: pressure, ...extra })
}

test('measureContext reads projectedTokens first, then pressureTokens', () => {
  const generation = createObservableGenerationHarness()
  const projected = remoteSource({
    state: state([], {}),
    bindings: { s: pressureBinding({ pressureTokens: 100, projectedTokens: 125, contextWindow: 1000 }) },
  })
  assert.equal(new RemoteSessionReader(projected, generation.source).measureContext('s'), 125)
  const fallback = remoteSource({
    state: state([], {}),
    bindings: { s: pressureBinding({ pressureTokens: 100 }) },
  })
  assert.equal(new RemoteSessionReader(fallback, generation.source).measureContext('s'), 100)
})

test('a binding without a contextPressure value reads unmeasured', () => {
  const generation = createObservableGenerationHarness()
  const source = remoteSource({
    state: state([], {}),
    bindings: { s: pressureBinding(undefined) },
  })
  assert.equal(new RemoteSessionReader(source, generation.source).measureContext('s'), undefined)
})

test('no binding or no connection reads unmeasured with zero retain/open', () => {
  const generation = createObservableGenerationHarness()
  const source = remoteSource({
    state: state([], {}),
    bindings: {},
  })
  const reader = new RemoteSessionReader(source, generation.source)
  assert.equal(reader.measureContext('s'), undefined)
  assert.equal(source.refreshCalls, 0, 'a measurement never refreshes the list')
  generation.set(undefined)
  const connected = remoteSource({
    state: state([], {}),
    bindings: { s: pressureBinding({ pressureTokens: 5 }) },
  })
  assert.equal(new RemoteSessionReader(connected, generation.source).measureContext('s'), undefined,
    'a disconnected generation reads unmeasured')
})

test('turnOutline reads the official binding projection without any history fetch', () => {
  const generation = createObservableGenerationHarness()
  const outline = [{ turn: 2, seq: 40, prompt: 'second', response: 'r2' }, { turn: 1, seq: 10, prompt: 'first', response: 'r1' }]
  const source = remoteSource({
    state: state([], {}),
    bindings: { s: binding({ turnOutline: outline }) },
  })
  assert.deepEqual(new RemoteSessionReader(source, generation.source).turnOutline('s'), outline)
  const none = remoteSource({ state: state([], {}), bindings: {} })
  assert.equal(new RemoteSessionReader(none, generation.source).turnOutline('s'), undefined)
  generation.set(undefined)
  assert.equal(new RemoteSessionReader(source, generation.source).turnOutline('s'), undefined)
})

test('sessionStatus reads the effective workingDirectory projection with the list-row cwd as its creation fallback', () => {
  const generation = createObservableGenerationHarness()
  const values = {
    modelSelection: { lastUsed: { provider: 'p', model: 'm1' }, next: { provider: 'p', model: 'm2', reasoningEffort: 'high' } },
    contextPressure: { projectedTokens: 900, contextWindow: 1000 },
    contextBreakdown: { systemTokens: 10, toolsTokens: 20, messageTokens: 870 },
    tokenUsage: { uncachedInputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
    todos: [{ content: 't', status: 'in_progress' as const }],
    // The official effective directory B. The list row below keeps the
    // immutable CREATION directory A; the status must report B, not A.
    workingDirectory: '/host/effective',
  }
  const source = remoteSource({
    state: state(['s'], { s: listRow('s', 1, { cwd: '/host/creation' }) }),
    bindings: { s: binding(values) },
  })
  assert.deepEqual(new RemoteSessionReader(source, generation.source).sessionStatus('s'), {
    sessionId: 's',
    cwd: '/host/effective',
    model: { provider: 'p', model: 'm2', reasoningEffort: 'high' },
    context: {
      projectedTokens: 900,
      contextWindow: 1000,
      breakdown: { systemTokens: 10, toolsTokens: 20, messageTokens: 870 },
    },
    todos: [{ content: 't', status: 'in_progress' }],
    usage: { uncachedInputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
  })
})

test('sessionStatus falls back to the SAME Session creation cwd only for a legal null/absent workingDirectory', () => {
  const generation = createObservableGenerationHarness()
  // The official projection's LEGAL null means "no recorded value": the same
  // Session's list-row creation cwd is the fallback (never another session's).
  const nullValue = remoteSource({
    state: state(['s'], { s: listRow('s', 1, { cwd: '/host/creation' }) }),
    bindings: { s: binding({ workingDirectory: null }) },
  })
  assert.equal(new RemoteSessionReader(nullValue, generation.source).sessionStatus('s')?.cwd, '/host/creation')
  // Absence (capability/read unavailable) takes the same fallback.
  const absent = remoteSource({
    state: state(['s'], { s: listRow('s', 1, { cwd: '/host/creation' }) }),
    bindings: { s: binding({}) },
  })
  assert.equal(new RemoteSessionReader(absent, generation.source).sessionStatus('s')?.cwd, '/host/creation')
  // An empty string is not a usable directory: fall back, never present ''.
  const empty = remoteSource({
    state: state(['s'], { s: listRow('s', 1, { cwd: '/host/creation' }) }),
    bindings: { s: binding({ workingDirectory: '' }) },
  })
  assert.equal(new RemoteSessionReader(empty, generation.source).sessionStatus('s')?.cwd, '/host/creation')
})

test('sessionStatus never borrows another Session workingDirectory', () => {
  const generation = createObservableGenerationHarness()
  const source = remoteSource({
    state: state(['s', 'other'], {
      s: listRow('s', 1, { cwd: '/host/s-creation' }),
      other: listRow('other', 2, { cwd: '/host/other-creation' }),
    }),
    bindings: {
      s: binding({ workingDirectory: '/host/s-effective' }),
      other: binding({ workingDirectory: '/host/other-effective' }),
    },
  })
  const reader = new RemoteSessionReader(source, generation.source)
  assert.equal(reader.sessionStatus('s')?.cwd, '/host/s-effective')
  assert.equal(reader.sessionStatus('other')?.cwd, '/host/other-effective')
  // No binding and a lost Connection stay unavailable — never a fabricated cwd
  // from the list row or the Client process.
  assert.equal(reader.sessionStatus('no-binding'), undefined)
  generation.set(undefined)
  assert.equal(reader.sessionStatus('s'), undefined)
})

test('sessionStatus reads only the addressed session — no parent/main fallback, no invented facts', () => {
  const generation = createObservableGenerationHarness()
  const mainValues = { contextPressure: { projectedTokens: 500 } }
  const source = remoteSource({
    state: state(['main', 'child'], {
      main: listRow('main', 2, { cwd: '/main' }),
      child: listRow('child', 1, { cwd: '/child' }),
    }),
    bindings: { main: binding(mainValues) },
  })
  const reader = new RemoteSessionReader(source, generation.source)
  // The child has no retained binding: no facts, never the main's values.
  assert.deepEqual(reader.sessionStatus('child'), undefined)
  // A cold/unretained child stays fact-free even after the main was read.
  assert.equal(reader.sessionStatus('child')?.context?.projectedTokens, undefined)
  assert.equal(reader.sessionStatus('main')?.context?.projectedTokens, 500)
  // Absent projections stay absent (no zero-fill).
  const bare = remoteSource({
    state: state(['s'], { s: listRow('s', 1) }),
    bindings: { s: binding({}) },
  })
  assert.deepEqual(new RemoteSessionReader(bare, generation.source).sessionStatus('s'), { sessionId: 's' })
})

test('the Remote branch never grows the Direct compat read — an absent binding face stays unknown', () => {
  // The Direct reader now falls back to the exact Session's own durable facts
  // while the official `modelSelection` unit is unregistered. The Remote branch
  // has an OFFICIAL binding face instead, so it must stay strictly
  // binding-driven: an absent face is unknown, never a local/log-derived value.
  const generation = createObservableGenerationHarness()
  const source = remoteSource({
    state: state(['child'], { child: listRow('child', 1, { cwd: '/child' }) }),
    // The retained child binding owns OTHER facts but not `modelSelection`.
    bindings: { child: binding({ title: 'child title', contextPressure: { projectedTokens: 12 } }) },
  })
  const reader = new RemoteSessionReader(source, generation.source)
  const status = reader.sessionStatus('child')
  assert.equal(status?.model, undefined,
    'an absent Remote modelSelection face reads UNKNOWN — the Direct compat read must not reach this branch')
  assert.equal(status?.title, 'child title', 'the other binding facts are unaffected')
  assert.equal(status?.cwd, '/child')
  generation.set(undefined)
  assert.equal(new RemoteSessionReader(source, generation.source).sessionStatus('child'), undefined,
    'a lost Connection generation stays unavailable')
})

test('sessionStatus keeps the official todos null distinct from capability-absent', () => {
  const generation = createObservableGenerationHarness()
  const withNull = remoteSource({
    state: state(['s'], { s: listRow('s', 1) }),
    bindings: { s: binding({ todos: null }) },
  })
  assert.equal(new RemoteSessionReader(withNull, generation.source).sessionStatus('s')?.todos, null)
  const withoutValue = remoteSource({
    state: state(['s'], { s: listRow('s', 1) }),
    bindings: { s: binding({}) },
  })
  assert.equal(new RemoteSessionReader(withoutValue, generation.source).sessionStatus('s')?.todos, undefined)
})

test('a same-id binding replacement yields a NEW read — the stale projection never repaints', () => {
  const generation = createObservableGenerationHarness()
  const oldValues = { contextPressure: { projectedTokens: 111 } }
  const newValues = { contextPressure: { projectedTokens: 222 } }
  let current = binding(oldValues)
  const source = remoteSource({
    state: state(['s'], { s: listRow('s', 1) }),
    bindings: {
      get s() { return current },
    },
  })
  const reader = new RemoteSessionReader(source, generation.source)
  assert.equal(reader.sessionStatus('s')?.context?.projectedTokens, 111)
  current = binding(newValues)
  assert.equal(reader.sessionStatus('s')?.context?.projectedTokens, 222,
    'the read always resolves the CURRENT binding generation')
})

test('the live status projection list is EXACTLY what the status reads (no static-read/stale-UI drift)', async () => {
  const { CURRENT_STATUS_PROJECTION_KEYS } = await import('../../../src/runtime/remote/session-reader-remote.ts')
  // The status DTO's keys + the plan source. A new status fact MUST update this
  // list (and vice versa): the ingress subscribes to exactly these keys, so a
  // key read here but missing there would render statically and never refresh.
  assert.deepEqual(
    [...CURRENT_STATUS_PROJECTION_KEYS].sort(),
    // 'permissions' joined in M3-4 PR4 §6.1: the footer/status preset row is
    // projection-authoritative, and a successful permission write is
    // COMMITTED by the pushed projection — the live channel must carry it or
    // the row would render statically after a cycle.
    // 'piTuiPerformance' joined in TPS plan PR-2: the bundled Host projection
    // is the performance authority, and a pushed frame must refresh the R5/All
    // figures with every other status key (never a static render).
    ['agentPreset', 'contextBreakdown', 'contextPressure', 'goal', 'modelSelection', 'permissions', 'piTuiPerformance', 'plan', 'title', 'todos', 'tokenUsage', 'workingDirectory'].sort(),
  )
  // Projections whose change the status does not consume stay OUT: their own
  // consumer establishes the subscription it needs.
  assert.equal(CURRENT_STATUS_PROJECTION_KEYS.includes('turnOutline'), false)
  assert.equal(CURRENT_STATUS_PROJECTION_KEYS.includes('sessionStats'), false)
})

test('the durable title is mapped from the real rc.5 row shape and the display fallback is never a title', async () => {
  // The installed `projectList()` composes `displayTitle` from (durable title |
  // cwd basename | session id) and only adds `title` when the projection store
  // holds a durable title. Mapping the fallback as a title would fabricate one.
  const generations = createObservableGenerationHarness()
  const source = remoteSource({
    state: state(
      ['titled', 'untitled'],
      {
        titled: listRow('titled', 10, { title: 'Renamed session', displayTitle: 'Renamed session' }),
        untitled: listRow('untitled', 20, { displayTitle: 'project-basename' }),
      },
    ),
  })
  const reader = new RemoteSessionReader(source, generations.source)
  const rows = await reader.list(undefined)
  assert.deepEqual(rows, [
    { id: 'titled', updatedAt: 10, title: 'Renamed session', cwd: undefined, live: false },
    { id: 'untitled', updatedAt: 20, cwd: undefined, live: false },
  ], 'only the durable title is mapped; the composed display fallback is not a title')
  // The observable (push) snapshot uses the SAME mapping.
  const snapshot = reader.observableList?.getSnapshot()
  assert.deepEqual(snapshot?.rows, rows)
})
