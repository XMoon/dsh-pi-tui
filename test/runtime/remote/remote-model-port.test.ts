/**
 * Contract tests for the D2.3 Remote model catalog: the official
 * `session.modelCatalog` directory read, the official `session.selectModel`
 * write with operation-specific settlement, and the Connection generation
 * fence. No Direct model owner and no second global-default write.
 * @module @xmoon76/dsh-pi-tui/remote-model-port.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  RemoteModelCatalog,
  classifyRemoteModelFailure,
  classifyRemoteDefaultModelFailure,
  type RemoteModelBinding,
  type RemoteModelDirectoryEvents,
  type RemoteModelDirectoryEvent,
  type RemoteModelRemotes,
  type RemoteModelSessionsSource,
} from '../../../src/runtime/remote/model-remote.ts'
import type {
  PiTuiDefaultModelNamespace,
  PiTuiDefaultModelSaveCall,
  PiTuiDefaultModelSaveResult,
  PiTuiDefaultModelSelection,
} from '../../../src/runtime/remote/pi-tui-default-model-contract.ts'
import { createObservableGenerationHarness, type GenerationHarness } from '../../support/remote-generation.ts'

/** A structural official Remote failure (code is the only discriminator). */
function failure(code: string, message: string, details: Record<string, unknown> = {}): unknown {
  return { code, message, details }
}

const DIRECTORY = {
  default: { provider: 'p', model: 'm-default' },
  routableProviders: ['p'],
  groups: [{
    id: 'p',
    name: 'Provider P',
    models: [{ id: 'm1', name: 'M1', reasoning: { efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' } }],
  }],
  failures: [{ id: 'bad', name: 'Bad', message: 'route unavailable' }],
}

interface ModelHarness {
  readonly catalog: RemoteModelCatalog
  readonly generation: GenerationHarness
  readonly calls: { catalog: number; selections: unknown[]; bindings: string[] }
  readonly directoryEvents: RemoteModelDirectoryEvents & { emit(event: RemoteModelDirectoryEvent): void; listenerCount(): number }
  /** The raw official faces the adapter was constructed with. */
  readonly sources: {
    readonly session: RemoteModelRemotes
    readonly sessions: RemoteModelSessionsSource
    readonly generation: GenerationHarness['source']
  }
  setCatalogResult(result: { ok: true; value: typeof DIRECTORY } | { ok: false; error: unknown }): void
  setSelectionResult(result: { ok: true; value: { selected: { provider: string; model: string; reasoningEffort?: string } } } | { ok: false; error: unknown }): void
  setProjection(value: unknown): void
  setBinding(sessionId: string, present: boolean): void
  /** Run inside the Host selectModel call before it resolves. */
  setSelectionHook(hook: () => void): void
  /** Gate the Host selectModel result (for overlapping-call tests). */
  setSelectionGate(gate: () => Promise<void>): void
  /** Make the Host selectModel THROW (official transport failure). */
  setSelectionThrow(error: unknown): void
  /** Queue distinct per-call selection results (consumed in order). */
  queueSelectionResults(...results: Array<{ ok: true; value: { selected: { provider: string; model: string; reasoningEffort?: string } } } | { ok: false; error: unknown }>): void
  setCatalogHook(hook: () => void | Promise<void>): void
  /** Queue distinct per-call catalog results (consumed in order). */
  queueCatalogResults(...results: Array<{ ok: true; value: typeof DIRECTORY } | { ok: false; error: unknown }>): void
  /** Model a same-id release + re-retain: the next borrow yields a NEW binding
   * generation on the SAME connection. */
  replaceBinding(sessionId: string): void
  /** Every selection passed to the private sessionless default-model service. */
  readonly defaultModelCalls: PiTuiDefaultModelSelection[]
  setDefaultModelResult(result: { ok: true; value: PiTuiDefaultModelSaveResult } | { ok: false; error: unknown }): void
  setDefaultModelThrow(error: unknown): void
  /** Run inside the private save call before it resolves (e.g. a reconnect). */
  setDefaultModelHook(hook: () => void): void
}

function observeDirectory(catalog: RemoteModelCatalog, listener: () => void = () => {}) {
  const tasks: Array<Promise<void>> = []
  const dispose = catalog.subscribeDirectoryChanges!(listener, (_label, task) => {
    tasks.push(Promise.resolve(task()).then(() => undefined, () => undefined))
  })
  return {
    dispose,
    pending: () => tasks.length,
    settle: async () => { const task = tasks.shift(); if (task !== undefined) await task },
    settleLast: async () => { const task = tasks.pop(); if (task !== undefined) await task },
    flush: async () => {
      while (tasks.length > 0) await tasks.shift()!
    },
  }
}

function modelHarness(): ModelHarness {
  const calls = { catalog: 0, selections: [] as unknown[], bindings: [] as string[] }
  let catalogResult: { ok: true; value: typeof DIRECTORY } | { ok: false; error: unknown } = { ok: true, value: DIRECTORY }
  let selectionResult: { ok: true; value: { selected: { provider: string; model: string; reasoningEffort?: string } } } | { ok: false; error: unknown } = {
    ok: true,
    value: { selected: { provider: 'p', model: 'm1' } },
  }
  let projection: unknown = { lastUsed: null, next: null }
  let selectionHook: (() => void) | undefined
  let selectionGate: (() => Promise<void>) | undefined
  let selectionThrow: unknown
  let catalogHook: (() => void | Promise<void>) | undefined
  const catalogQueue: Array<{ ok: true; value: typeof DIRECTORY } | { ok: false; error: unknown }> = []
  const selectionQueue: Array<{ ok: true; value: { selected: { provider: string; model: string; reasoningEffort?: string } } } | { ok: false; error: unknown }> = []
  const bound = new Set<string>(['session-a'])
  const session: RemoteModelRemotes = {
    // The Session namespace carries the official Host Session list (WS-2's
    // fail-closed historical-header read); the model port never calls it.
    list: async () => ({ ok: true, value: { items: [] } }),
    modelCatalog: async () => {
      calls.catalog += 1
      // Bind the per-call result BEFORE the gate so out-of-order resolutions
      // still carry their own result.
      const result = catalogQueue.length > 0 ? catalogQueue.shift()! : catalogResult
      if (catalogHook !== undefined) await catalogHook()
      return result
    },
    selectModel: async (request) => {
      calls.selections.push(request)
      const result = selectionQueue.length > 0 ? selectionQueue.shift()! : selectionResult
      selectionHook?.()
      if (selectionGate !== undefined) await selectionGate()
      if (selectionThrow !== undefined) throw selectionThrow
      return result
    },
  }
  // One STABLE binding generation per id, exactly like the official
  // `ClientSessions` scope record: the exact-generation fence compares
  // identity, so a per-call object would make every write look superseded.
  const bindings = new Map<string, RemoteModelBinding>()
  const sessions: RemoteModelSessionsSource = {
    binding: (sessionId): RemoteModelBinding | undefined => {
      calls.bindings.push(sessionId)
      if (!bound.has(sessionId)) return undefined
      let binding = bindings.get(sessionId)
      if (binding === undefined) {
        binding = {
          session: {
            projections: {
              faceOf: () => ({ getSnapshot: () => projection }),
            },
          },
        }
        bindings.set(sessionId, binding)
      }
      return binding
    },
  }
  let defaultModelResult: { ok: true; value: PiTuiDefaultModelSaveResult } | { ok: false; error: unknown } = {
    ok: true,
    value: { kind: 'saved' },
  }
  let defaultModelThrow: unknown
  let defaultModelHook: (() => void) | undefined
  const defaultModelCalls: PiTuiDefaultModelSelection[] = []
  const piTuiDefaultModel: PiTuiDefaultModelNamespace = {
    saveSelection: async (selection) => {
      defaultModelCalls.push(selection)
      defaultModelHook?.()
      if (defaultModelThrow !== undefined) throw defaultModelThrow
      return defaultModelResult as unknown as PiTuiDefaultModelSaveCall
    },
  }
  const generationCore = createObservableGenerationHarness()
  // The official Session domain clears every projection store BEFORE notifying
  // generation listeners; model this ordering in the adapter fixture.
  const generation: GenerationHarness = {
    source: generationCore.source,
    set: (value) => { projection = undefined; generationCore.set(value) },
  }
  const directoryListeners = new Map<RemoteModelDirectoryEvent, Set<() => void>>()
  const directoryEvents: RemoteModelDirectoryEvents & { emit(event: RemoteModelDirectoryEvent): void; listenerCount(): number } = {
    $on: (event, listener) => {
      let listeners = directoryListeners.get(event)
      if (listeners === undefined) {
        listeners = new Set()
        directoryListeners.set(event, listeners)
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) directoryListeners.delete(event)
      }
    },
    emit: (event) => { for (const listener of [...(directoryListeners.get(event) ?? [])]) listener() },
    listenerCount: () => [...directoryListeners.values()].reduce((count, listeners) => count + listeners.size, 0),
  }
  const catalog = new RemoteModelCatalog(
    session,
    sessions,
    generation.source,
    undefined,
    piTuiDefaultModel,
    directoryEvents,
  )
  return {
    catalog,
    generation,
    sources: { session, sessions, generation: generation.source },
    calls,
    directoryEvents,
    setCatalogResult: (result) => { catalogResult = result },
    setSelectionResult: (result) => { selectionResult = result },
    setProjection: (value) => { projection = value },
    setBinding: (sessionId, present) => { if (present) bound.add(sessionId); else bound.delete(sessionId) },
    setSelectionHook: (hook) => { selectionHook = hook },
    setSelectionGate: (gate) => { selectionGate = gate },
    setSelectionThrow: (error) => { selectionThrow = error },
    queueSelectionResults: (...results) => { selectionQueue.push(...results) },
    replaceBinding: (sessionId) => { bindings.delete(sessionId) },
    setCatalogHook: (hook) => { catalogHook = hook },
    queueCatalogResults: (...results) => { catalogQueue.push(...results) },
    defaultModelCalls,
    setDefaultModelResult: (result) => { defaultModelResult = result },
    setDefaultModelThrow: (error) => { defaultModelThrow = error },
    setDefaultModelHook: (hook) => { defaultModelHook = hook },
  }
}

test('loadDirectory maps the official session.modelCatalog value', async () => {
  const harness = modelHarness()
  const directory = await harness.catalog.loadDirectory()
  assert.deepEqual(directory, DIRECTORY)
  assert.deepEqual(harness.catalog.defaultSelection(), { provider: 'p', model: 'm-default' })
})

test('loadDirectory detaches the returned value from the Host object', async () => {
  const harness = modelHarness()
  const directory = await harness.catalog.loadDirectory()
  ;(directory.groups as unknown as Array<{ models: Array<{ id: string }> }>)[0]!.models[0]!.id = 'MUTATED'
  assert.equal(DIRECTORY.groups[0]!.models[0]!.id, 'm1', 'the Host catalog is never aliased')
})

test('loadDirectory fails closed on a refused Host catalog read', async () => {
  const harness = modelHarness()
  harness.setCatalogResult({ ok: false, error: failure('gateway/internal', 'catalog exploded') })
  await assert.rejects(harness.catalog.loadDirectory(), /catalog exploded/)
})

test('selectSessionModel sends the exact official request fields', async () => {
  const harness = modelHarness()
  const { outcome } = await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'm1', reasoningEffort: 'low' })
  assert.deepEqual(outcome, { kind: 'committed', value: { provider: 'p', model: 'm1' } })
  assert.deepEqual(harness.calls.selections, [{ sessionId: 'session-a', provider: 'p', model: 'm1', reasoningEffort: 'low' }])
})

test('selectSessionModel returns the Host-normalized accepted selection', async () => {
  const harness = modelHarness()
  harness.setSelectionResult({ ok: true, value: { selected: { provider: 'p', model: 'm1', reasoningEffort: 'max' } } })
  const { outcome } = await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'm1', reasoningEffort: 'low' })
  assert.deepEqual(outcome, { kind: 'committed', value: { provider: 'p', model: 'm1', reasoningEffort: 'max' } })
})

test('selectSessionModel rejects an unaddressable Session before dispatch', async () => {
  const harness = modelHarness()
  harness.setBinding('session-a', false)
  const { outcome } = await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'm1' })
  assert.equal(outcome.kind, 'rejected')
  assert.deepEqual(harness.calls.selections, [], 'no Host dispatch for an unaddressable Session')
})

test('a generation replaced DURING a SUCCESSFUL model dispatch keeps the real commit but loses local ownership', async () => {
  const harness = modelHarness()
  harness.setSelectionHook(() => harness.generation.set({ id: 2 }))
  const result = await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'm1' })
  assert.equal(result.outcome.kind, 'committed', 'the Host commit is real; a later reconnect does not undo it')
  assert.equal(result.ownership, 'superseded', 'but this result no longer owns the local surface')
})

test('a rejected session/model-unavailable is a proven rejection', async () => {
  const harness = modelHarness()
  harness.setSelectionResult({ ok: false, error: failure('session/model-unavailable', 'no such route') })
  const { outcome } = await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'nope' })
  assert.equal(outcome.kind, 'rejected')
  if (outcome.kind === 'rejected') assert.equal(outcome.error.code, 'session/model-unavailable')
})

test('an internal/codeless failure after dispatch stays indeterminate (no blind rejection)', () => {
  assert.deepEqual(classifyRemoteModelFailure(failure('gateway/internal', 'carrier lost')), {
    kind: 'indeterminate',
    error: { code: 'gateway/internal', message: 'carrier lost' },
  })
  assert.equal(classifyRemoteModelFailure(new Error('no code')).kind, 'indeterminate')
})

test('a pre-invocation Gateway code is a proven rejection', () => {
  assert.equal(classifyRemoteModelFailure(failure('gateway/arguments-invalid', 'bad args')).kind, 'rejected')
  // gateway/cancelled is only ever seen AFTER dispatch, so it must stay
  // indeterminate (v2 §0.2.4/§0.7.1); pre-dispatch cancellation is cancelled.
  assert.equal(classifyRemoteModelFailure(failure('gateway/cancelled', 'cancelled')).kind, 'indeterminate')
})

test('sessionSelection follows the durable projection and falls back to the Host default', async () => {
  const harness = modelHarness()
  await harness.catalog.loadDirectory()
  harness.setProjection({ lastUsed: { provider: 'p', model: 'm-last' }, next: { provider: 'p', model: 'm2', reasoningEffort: 'high' } })
  assert.deepEqual(harness.catalog.sessionSelection('session-a'), { provider: 'p', model: 'm2', reasoningEffort: 'high' })
  harness.setProjection({ lastUsed: null, next: null })
  assert.deepEqual(harness.catalog.sessionSelection('session-a'), { provider: 'p', model: 'm-default' })
  assert.equal(harness.catalog.sessionSelection('session-missing'), undefined)
})

test('sessionSelection distinguishes an absent projection from a legal empty selection', async () => {
  const harness = modelHarness()
  await harness.catalog.loadDirectory()
  harness.setProjection(undefined)
  assert.equal(harness.catalog.sessionSelection('session-a'), undefined,
    'an absent projection is unknown, never the Host default')
  harness.setProjection({ lastUsed: null, next: null })
  assert.deepEqual(harness.catalog.sessionSelection('session-a'), { provider: 'p', model: 'm-default' },
    'a legally empty current Session follows the current Host default')
  harness.setProjection({ lastUsed: { provider: 'p', model: 'm-last' }, next: { provider: '', model: 'bad' } })
  assert.equal(harness.catalog.sessionSelection('session-a'), undefined,
    'a malformed next value is not masked by lastUsed or the default')
})

test('an invalid Host default is unknown while a valid recorded selection stays readable', async () => {
  const harness = modelHarness()
  harness.setCatalogResult({ ok: true, value: { ...DIRECTORY, default: { provider: '', model: '' } } })
  await harness.catalog.loadDirectory()
  harness.setProjection({ lastUsed: null, next: null })
  assert.equal(harness.catalog.defaultSelection(), undefined)
  assert.equal(harness.catalog.sessionSelection('session-a'), undefined,
    'the legacy empty-string default sentinel is never an effective selection')
  harness.setProjection({ lastUsed: null, next: { provider: 'p', model: 'recorded' } })
  assert.deepEqual(harness.catalog.sessionSelection('session-a'), { provider: 'p', model: 'recorded' },
    'an invalid directory default must not mask a valid recorded binding fact')
})

test('a retained binding reads without a runner while mounted display requires exact proof', () => {
  const harness = modelHarness()
  harness.setBinding('session-b', true)
  harness.setProjection({ lastUsed: null, next: { provider: 'p', model: 'cached-b' } })
  assert.deepEqual(harness.catalog.sessionSelection('session-b'), { provider: 'p', model: 'cached-b' },
    'an ordinary retained Session is not gated by UI-runner state')
  assert.equal(harness.catalog.displaySessionSelection!('session-b'), undefined,
    'the mounted display still waits for exact current binding proof')
  harness.catalog.markSessionCurrent('session-b')
  assert.deepEqual(harness.catalog.displaySessionSelection!('session-b'), { provider: 'p', model: 'cached-b' })
  harness.replaceBinding('session-b')
  assert.equal(harness.catalog.displaySessionSelection!('session-b'), undefined,
    'a same-id replacement binding cannot reuse the old display proof')
})

test('a recorded selection remains readable when the directory is unavailable', async () => {
  const harness = modelHarness()
  harness.setProjection({ lastUsed: null, next: { provider: 'p', model: 'recorded', reasoningEffort: 'high' } })
  harness.setCatalogResult({ ok: false, error: failure('gateway/internal', 'catalog unavailable') })
  assert.deepEqual(harness.catalog.sessionSelection('session-a'), {
    provider: 'p', model: 'recorded', reasoningEffort: 'high',
  })
  await assert.rejects(harness.catalog.loadDirectory(), /catalog unavailable/)
  assert.deepEqual(harness.catalog.sessionSelection('session-a'), {
    provider: 'p', model: 'recorded', reasoningEffort: 'high',
  }, 'a directory failure never erases the current binding fact')
})

test('displayEffort uses an explicit effort or only the matching provider/model metadata', async () => {
  const harness = modelHarness()
  await harness.catalog.loadDirectory()
  assert.equal(harness.catalog.displayEffort!({ provider: 'p', model: 'm1' }), 'low')
  assert.equal(harness.catalog.displayEffort!({ provider: 'other', model: 'm1' }), undefined)
  assert.equal(harness.catalog.displayEffort!({ provider: 'p', model: 'm1', reasoningEffort: 'high' }), 'high')
  harness.setProjection({ lastUsed: null, next: { provider: 'p', model: 'm1' } })
  assert.deepEqual(harness.catalog.sessionSelection('session-a'), { provider: 'p', model: 'm1' },
    'the business selection keeps an absent effort absent')
})

test('a replaced generation hides the old face until official reset and arrival', () => {
  const harness = modelHarness()
  harness.setProjection({ lastUsed: null, next: { provider: 'p', model: 'recorded' } })
  assert.deepEqual(harness.catalog.sessionSelection('session-a'), { provider: 'p', model: 'recorded' })
  harness.generation.set({ id: 2 })
  assert.equal(harness.catalog.sessionSelection('session-a'), undefined,
    'the official ordered reset clears the old face before the new baseline arrives')
  harness.setProjection({ lastUsed: null, next: { provider: 'p', model: 'fresh' } })
  assert.deepEqual(harness.catalog.sessionSelection('session-a'), { provider: 'p', model: 'fresh' },
    'a fresh public face snapshot admits the retained binding again')
})

test('two same-generation directory callers share one physical read', async () => {
  const harness = modelHarness()
  let release!: () => void
  harness.setCatalogHook(() => new Promise<void>((resolve) => { release = resolve }))
  const first = harness.catalog.loadDirectory()
  const second = harness.catalog.loadDirectory()
  await Promise.resolve()
  assert.equal(harness.calls.catalog, 1)
  release()
  assert.deepEqual(await first, DIRECTORY)
  assert.deepEqual(await second, DIRECTORY)
  assert.equal(harness.calls.catalog, 1)
})

test('a mounted directory observer coalesces a same-generation event burst into one trailing read', async () => {
  const harness = modelHarness()
  let release!: () => void
  let reads = 0
  harness.setCatalogHook(() => {
    reads += 1
    return reads === 1 ? new Promise<void>((resolve) => { release = resolve }) : undefined
  })
  const observer = observeDirectory(harness.catalog)
  assert.equal(observer.pending(), 1)
  assert.equal(harness.directoryEvents.listenerCount(), 5,
    'each official event name owns an independent subscription')
  await Promise.resolve()
  assert.equal(harness.calls.catalog, 1)
  for (const event of [
    'llm/adapters-updated',
    'llm/models-updated',
    'settings/document-updated',
    'credentials/record-updated',
    'credentials/reference-updated',
  ] as const) harness.directoryEvents.emit(event)
  assert.equal(harness.calls.catalog, 1, 'events during one read do not start parallel reads')
  release()
  await observer.flush()
  assert.equal(harness.calls.catalog, 2, 'one trailing read follows the invalidated in-flight read')
  harness.directoryEvents.emit('llm/models-updated')
  harness.directoryEvents.emit('settings/document-updated')
  assert.equal(observer.pending(), 1, 'an idle burst schedules only one read')
  await observer.flush()
  assert.equal(harness.calls.catalog, 3)
  observer.dispose()
  assert.equal(harness.directoryEvents.listenerCount(), 0)
})

test('a new generation reads independently while the old response remains held', async () => {
  const harness = modelHarness()
  const oldDirectory = { ...DIRECTORY, default: { provider: 'p', model: 'm-old' } }
  const newDirectory = { ...DIRECTORY, default: { provider: 'p', model: 'm-new' } }
  const gates: Array<() => void> = []
  let freshEntered!: () => void
  const freshRead = new Promise<void>((resolve) => { freshEntered = resolve })
  harness.setCatalogHook(() => new Promise<void>((resolve) => {
    gates.push(resolve)
    if (gates.length === 2) freshEntered()
  }))
  harness.queueCatalogResults({ ok: true, value: oldDirectory }, { ok: true, value: newDirectory })
  const observer = observeDirectory(harness.catalog)
  await Promise.resolve()
  assert.equal(gates.length, 1)
  harness.generation.set({ id: 2 })
  assert.equal(harness.catalog.defaultSelection(), undefined)
  await freshRead
  gates[1]!()
  await observer.settleLast() // observation window: fresh generation settles while the old read remains held
  assert.deepEqual(harness.catalog.defaultSelection(), { provider: 'p', model: 'm-new' })
  gates[0]!()
  await observer.settle() // observation window: late old generation settles after the fresh cache is proven
  assert.deepEqual(harness.catalog.defaultSelection(), { provider: 'p', model: 'm-new' },
    'the late old response neither publishes nor clears the fresh generation')
  observer.dispose()
})

test('an event during an explicit directory read schedules one trailing read', async () => {
  const harness = modelHarness()
  const observer = observeDirectory(harness.catalog)
  await observer.flush()
  assert.equal(harness.calls.catalog, 1)

  let release!: () => void
  let reads = 0
  harness.setCatalogHook(() => {
    reads += 1
    return reads === 1 ? new Promise<void>((resolve) => { release = resolve }) : undefined
  })
  const explicit = harness.catalog.loadDirectory()
  await Promise.resolve()
  assert.equal(harness.calls.catalog, 2)
  harness.directoryEvents.emit('llm/models-updated')
  assert.equal(harness.calls.catalog, 2, 'the invalidation waits for the explicit physical read to settle')
  release()
  await assert.rejects(explicit, /superseded/iu)
  await observer.flush()
  assert.equal(harness.calls.catalog, 3, 'physical settlement consumes exactly one trailing read')
  assert.deepEqual(harness.catalog.defaultSelection(), { provider: 'p', model: 'm-default' })
  observer.dispose()
})

test('aborting one directory caller does not cancel the mounted observer read', async () => {
  const harness = modelHarness()
  let release!: () => void
  harness.setCatalogHook(() => new Promise<void>((resolve) => { release = resolve }))
  const observer = observeDirectory(harness.catalog)
  const controller = new AbortController()
  const caller = harness.catalog.loadDirectory(controller.signal)
  controller.abort()
  await assert.rejects(caller, /abort/i)
  assert.equal(harness.calls.catalog, 1)
  release()
  await observer.flush()
  assert.deepEqual(harness.catalog.defaultSelection(), { provider: 'p', model: 'm-default' })
  assert.equal(harness.calls.catalog, 1, 'the caller abort did not dispatch a replacement read')
  observer.dispose()
})

test('a failed observer read does not retry until a real invalidation or explicit read', async () => {
  const harness = modelHarness()
  harness.setCatalogResult({ ok: false, error: failure('gateway/internal', 'directory unavailable') })
  const observer = observeDirectory(harness.catalog)
  await observer.flush()
  assert.equal(harness.calls.catalog, 1)
  assert.equal(observer.pending(), 0, 'a terminal failure never starts an automatic retry loop')
  harness.setCatalogResult({ ok: true, value: DIRECTORY })
  harness.directoryEvents.emit('llm/models-updated')
  await observer.flush()
  assert.equal(harness.calls.catalog, 2)
  assert.deepEqual(harness.catalog.defaultSelection(), { provider: 'p', model: 'm-default' })
  observer.dispose()
})

test('adapter disposal revokes observer listeners and late directory publication', async () => {
  const harness = modelHarness()
  let release!: () => void
  harness.setCatalogHook(() => new Promise<void>((resolve) => { release = resolve }))
  let publications = 0
  const observer = observeDirectory(harness.catalog, () => { publications += 1 })
  await Promise.resolve()
  harness.catalog.disposeCache()
  publications = 0
  release()
  await observer.flush()
  assert.equal(harness.catalog.defaultSelection(), undefined)
  assert.equal(harness.directoryEvents.listenerCount(), 0)
  assert.equal(publications, 0, 'disposal leaves no late observer publication')
  observer.dispose()
})

test('a sessionless Save default dispatches EXACTLY once through the private Host service and commits', async () => {
  const harness = modelHarness()
  await harness.catalog.loadDirectory()
  assert.deepEqual(harness.catalog.defaultSelection(), { provider: 'p', model: 'm-default' })
  const selection = { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high' }
  const outcome = await harness.catalog.saveDefaultSelection(selection)
  assert.deepEqual(outcome, { kind: 'committed', value: undefined })
  assert.deepEqual(harness.defaultModelCalls, [selection], 'the exact selection crosses once')
  // A committed default write invalidates the cached Host default: the previous
  // value is no longer provable, so the sessionless surface reloads.
  assert.equal(harness.catalog.defaultSelection(), undefined,
    'a committed sessionless save drops the now-unprovable cached default')
})

test('a Host refused save is a proven rejection with an actionable reason and no retry', async () => {
  for (const reason of [
    'owner-required',
    'default-model-service-unavailable',
    'profile-persistence-unavailable',
    'profile-entry-unavailable',
  ] as const) {
    const harness = modelHarness()
    await harness.catalog.loadDirectory()
    harness.setDefaultModelResult({ ok: true, value: { kind: 'refused', reason } })
    const outcome = await harness.catalog.saveDefaultSelection({ provider: 'deepseek-official', model: 'deepseek-v4-pro' })
    assert.equal(outcome.kind, 'rejected', `reason ${reason} must be a rejection`)
    if (outcome.kind === 'rejected') {
      assert.equal(outcome.error.code, `piTuiDefaultModel/${reason}`)
      assert.ok(outcome.error.message.length > 0, 'the rejection carries an actionable message')
    }
    assert.equal(harness.defaultModelCalls.length, 1, 'the official save is dispatched exactly once, never retried')
    // A proven rejection invalidates nothing: a pre-write refusal keeps the cache.
    assert.deepEqual(harness.catalog.defaultSelection(), { provider: 'p', model: 'm-default' },
      'a proven refusal leaves the previously loaded Host default intact')
  }
})

test('a malformed success payload is indeterminate, never a fabricated commit', async () => {
  const harness = modelHarness()
  harness.setDefaultModelResult({ ok: true, value: { kind: 'applied' } as never })
  const outcome = await harness.catalog.saveDefaultSelection({ provider: 'p', model: 'm' })
  assert.equal(outcome.kind, 'indeterminate')
  if (outcome.kind === 'indeterminate') assert.equal(outcome.error.code, 'piTuiDefaultModel/result-invalid')
})

test('a disconnected generation is cancelled with zero dispatch', async () => {
  const harness = modelHarness()
  harness.generation.set(undefined)
  const outcome = await harness.catalog.saveDefaultSelection({ provider: 'p', model: 'm' })
  assert.deepEqual(outcome, { kind: 'cancelled' })
  assert.deepEqual(harness.defaultModelCalls, [], 'no dispatch without a live connection')
})

test('an invalid selection is rejected at the Client boundary with zero dispatch', async () => {
  const harness = modelHarness()
  const outcome = await harness.catalog.saveDefaultSelection({ provider: '', model: 'm' })
  assert.equal(outcome.kind, 'rejected')
  if (outcome.kind === 'rejected') assert.equal(outcome.error.code, 'session/model-invalid')
  assert.deepEqual(harness.defaultModelCalls, [])
})

test('a proven Gateway pre-invocation failure is rejected; every other dispatched failure is indeterminate', async () => {
  const preInvocation = modelHarness()
  preInvocation.setDefaultModelThrow({ code: 'gateway/arguments-invalid', message: 'bad args' })
  const rejected = await preInvocation.catalog.saveDefaultSelection({ provider: 'p', model: 'm' })
  assert.equal(rejected.kind, 'rejected', 'a Gateway pre-invocation refusal proves the save never ran')

  for (const error of [
    { code: 'gateway/internal', message: 'carrier lost' },
    { code: 'gateway/cancelled', message: 'cancelled after dispatch' },
    { code: 'gateway/result-invalid', message: 'malformed envelope' },
    new Error('no code'),
  ]) {
    const harness = modelHarness()
    await harness.catalog.loadDirectory()
    harness.setDefaultModelThrow(error)
    const outcome = await harness.catalog.saveDefaultSelection({ provider: 'p', model: 'm' })
    assert.equal(outcome.kind, 'indeterminate',
      `a dispatched failure (${JSON.stringify(error)}) must stay indeterminate, never a blind rejection`)
    // An indeterminate same-generation write invalidates the cached default.
    assert.equal(harness.catalog.defaultSelection(), undefined)
  }
})

test('a generation replaced during the save keeps the commit but never pollutes the new cache', async () => {
  const harness = modelHarness()
  await harness.catalog.loadDirectory()
  harness.setDefaultModelHook(() => harness.generation.set({ id: 2 }))
  const outcome = await harness.catalog.saveDefaultSelection({ provider: 'deepseek-official', model: 'deepseek-v4-pro' })
  assert.equal(outcome.kind, 'committed', 'a real Host commit is not undone by a later reconnect')
  // The replacement generation has no cache; a fresh read serves ITS own value.
  assert.equal(harness.catalog.defaultSelection(), undefined,
    'the old write must not leave a stale default visible on the new generation')
})

test('a miss-only custom dispatch classifier is NOT applied to this endpoint', () => {
  // A domain code that is NOT a Gateway pre-invocation code is not a proof.
  assert.equal(classifyRemoteDefaultModelFailure({ code: 'agent-default-model/write-failed', message: 'x' }).kind,
    'indeterminate')
  assert.equal(classifyRemoteDefaultModelFailure({ code: 'gateway/arguments-invalid', message: 'x' }).kind, 'rejected')
  assert.equal(classifyRemoteDefaultModelFailure(new Error('no code')).kind, 'indeterminate')
})

test('a Live Session selectSessionModel performs NO private default-model save', async () => {
  const harness = modelHarness()
  await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'm1' })
  assert.deepEqual(harness.defaultModelCalls, [],
    'a Live Session model write stays on official session.selectModel, never the sessionless private save')
})

test('two sequential sessionless saves each dispatch once, in call order', async () => {
  const harness = modelHarness()
  await harness.catalog.saveDefaultSelection({ provider: 'p', model: 'm1' })
  await harness.catalog.saveDefaultSelection({ provider: 'p', model: 'm2' })
  assert.deepEqual(harness.defaultModelCalls, [
    { provider: 'p', model: 'm1' },
    { provider: 'p', model: 'm2' },
  ], 'each save dispatches exactly once, in the actual call order')
})

test('a reconnect invalidates the cached directory projection', async () => {
  const harness = modelHarness()
  await harness.catalog.loadDirectory()
  assert.deepEqual(harness.catalog.defaultSelection(), { provider: 'p', model: 'm-default' })
  harness.generation.set({ id: 2 })
  assert.equal(harness.catalog.defaultSelection(), undefined,
    'a stale Host default must never become a Session fallback after reconnect')
})

test('an unknown session/model-* code stays indeterminate, never a blind rejection', () => {
  assert.equal(classifyRemoteModelFailure(failure('session/model-post-commit-failed', 'x')).kind, 'indeterminate')
  assert.equal(classifyRemoteModelFailure(failure('session/model-unavailable', 'x')).kind, 'rejected')
})

test('a disconnected generation hides the session-selection projection', async () => {
  const harness = modelHarness()
  await harness.catalog.loadDirectory()
  harness.setProjection({ lastUsed: null, next: { provider: 'p', model: 'm2' } })
  assert.deepEqual(harness.catalog.sessionSelection('session-a'), { provider: 'p', model: 'm2' })
  harness.generation.set(undefined)
  assert.equal(harness.catalog.sessionSelection('session-a'), undefined,
    'a disconnected generation must not expose the previous Host projection')
})

test('a replaced generation hides the session-selection projection loaded from the old Host', async () => {
  const harness = modelHarness()
  await harness.catalog.loadDirectory()
  harness.setProjection({ lastUsed: null, next: { provider: 'p', model: 'm2' } })
  assert.deepEqual(harness.catalog.sessionSelection('session-a'), { provider: 'p', model: 'm2' })
  harness.generation.set({ id: 2 })
  assert.equal(harness.catalog.sessionSelection('session-a'), undefined)
})

test('session/agent-busy is a proven pre-dispatch rejection', () => {
  assert.equal(classifyRemoteModelFailure(failure('session/agent-busy', 'busy')).kind, 'rejected')
})

test('a PROVEN REFUSAL returned after a generation replacement stays rejected but superseded', async () => {
  const harness = modelHarness()
  harness.setSelectionResult({ ok: false, error: failure('session/model-unavailable', 'gone') })
  harness.setSelectionHook(() => harness.generation.set({ id: 2 }))
  const result = await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'm1' })
  assert.equal(result.outcome.kind, 'rejected',
    'the refusal is provable from the Host that processed it; a later reconnect does not make it indeterminate')
  assert.equal(result.ownership, 'superseded', 'it still loses the local surface')
})

test('discoverModels maps the official llm/discoverModels call and detaches the rows', async () => {
  const calls: Array<{ settingsNs: string; request: unknown; signal: AbortSignal | undefined }> = []
  const llm = {
    discoverModels: async (settingsNs: string, request: unknown, signal?: AbortSignal) => {
      calls.push({ settingsNs, request, signal })
      return { ok: true as const, value: [{ id: 'discovered-a', name: 'Discovered A' }, { id: 'discovered-b' }] }
    },
  }
  const harness = modelHarness()
  const catalog = new RemoteModelCatalog(harness.sources.session, harness.sources.sessions, harness.sources.generation, llm)
  const models = await catalog.discoverModels({ provider: 'p', baseURL: 'https://example.test' })
  assert.deepEqual(models, [{ id: 'discovered-a', name: 'Discovered A' }, { id: 'discovered-b' }])
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.settingsNs, 'llm-pi-ai', 'the wizard settings family matches the Direct adapter')
  assert.deepEqual(calls[0]!.request, { provider: 'p', baseURL: 'https://example.test' })
})

test('discoverModels surfaces a Host refusal — never an empty fallback list', async () => {
  const llm = {
    discoverModels: async () => ({ ok: false as const, error: failure('llm/model-discovery-rejected', 'endpoint refused') }),
  }
  const harness = modelHarness()
  const catalog = new RemoteModelCatalog(harness.sources.session, harness.sources.sessions, harness.sources.generation, llm)
  await assert.rejects(catalog.discoverModels({ baseURL: 'https://example.test' }), /endpoint refused/)
})

test('discoverModels without an llm namespace or connection fails fast', async () => {
  const harness = modelHarness()
  await assert.rejects(
    harness.catalog.discoverModels({ baseURL: 'https://example.test' }),
    /remote llm namespace is not available/,
  )
  const disconnected = createObservableGenerationHarness()
  disconnected.set(undefined)
  const catalog = new RemoteModelCatalog(harness.sources.session, harness.sources.sessions, disconnected.source, {
    discoverModels: async () => { throw new Error('must not be called') },
  })
  await assert.rejects(catalog.discoverModels({}), /remote connection is not connected/)
})

test('discoverModels drops the result when the generation is replaced mid-flight', async () => {
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  const llm = {
    discoverModels: async (_settingsNs: string, _request: unknown, _signal?: AbortSignal) => {
      await gate
      return { ok: true as const, value: [{ id: 'late' }] }
    },
  }
  const harness = modelHarness()
  const catalog = new RemoteModelCatalog(harness.sources.session, harness.sources.sessions, harness.sources.generation, llm)
  const pending = catalog.discoverModels({})
  harness.generation.set({ id: 2 })
  release!()
  await assert.rejects(pending, /remote connection changed while discovering models/)
})

test('a catalog FAILURE after a reconnect reports the stale-generation fence, not the old failure', async () => {
  const harness = modelHarness()
  harness.setCatalogResult({ ok: false, error: failure('gateway/internal', 'old catalog exploded') })
  harness.setCatalogHook(() => harness.generation.set({ id: 2 }))
  await assert.rejects(harness.catalog.loadDirectory(), /remote connection changed while loading the model catalog/)
})

test('loadDirectory returns a detached copy that cannot corrupt the adapter cache', async () => {
  const harness = modelHarness()
  const returned = await harness.catalog.loadDirectory()
  ;(returned.groups as unknown as Array<{ models: Array<{ id: string }> }>)[0]!.models[0]!.id = 'MUTATED'
  ;(returned.routableProviders as unknown as string[]).push('ghost')
  assert.deepEqual(harness.catalog.defaultSelection(), { provider: 'p', model: 'm-default' },
    'consumer mutation must not reach the adapter cache')
  assert.deepEqual(await harness.catalog.loadDirectory(), DIRECTORY)
})

test('a committed select drops the cached Host default (best-effort save is unprovable)', async () => {
  const harness = modelHarness()
  await harness.catalog.loadDirectory()
  assert.deepEqual(harness.catalog.defaultSelection(), { provider: 'p', model: 'm-default' })
  await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'm1' })
  assert.equal(harness.catalog.defaultSelection(), undefined,
    'the Host default may have changed without a provable reply; reload before trusting it')
})

test('an out-of-order older directory read cannot overwrite the newer cache', async () => {
  const harness = modelHarness()
  const older = { ...DIRECTORY, default: { provider: 'p', model: 'm-OLD' } }
  const newer = { ...DIRECTORY, default: { provider: 'p', model: 'm-NEW' } }
  const gates: Array<() => void> = []
  let call = 0
  harness.setCatalogHook(() => new Promise<void>((resolve) => { gates[call++] = resolve }))
  harness.queueCatalogResults({ ok: true, value: older }, { ok: true, value: newer })
  const first = harness.catalog.loadDirectory()
  await Promise.resolve()
  // A committed local selection invalidates the first read; the second read
  // owns the current generation's cache publication.
  await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'm1' })
  const second = harness.catalog.loadDirectory()
  await Promise.resolve()
  gates[1]!() // the NEWER read resolves first
  await second
  gates[0]!() // the OLDER read resolves last
  // v2 §0.2.3: a stale read is never returned as current — it serves the NEWER
  // value when one exists (and never overwrites the cache).
  const staleCaller = await first
  assert.deepEqual(staleCaller.default, { provider: 'p', model: 'm-NEW' },
    'a superseded read serves the newer generation-consistent value')
  assert.deepEqual(harness.catalog.defaultSelection(), { provider: 'p', model: 'm-NEW' },
    'the late older read must not repopulate the cache with its stale result')
})

test('a select invalidation cannot be undone by an in-flight directory read', async () => {
  const harness = modelHarness()
  let release!: () => void
  let call = 0
  harness.setCatalogHook(() => new Promise<void>((resolve) => { call += 1; release = resolve }))
  const loading = harness.catalog.loadDirectory()
  await Promise.resolve()
  assert.equal(call, 1)
  // A select invalidates the cache while the read is in flight.
  await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'm1' })
  release!() // the pre-select read now resolves
  await assert.rejects(loading, /superseded by a newer request/)
  assert.equal(harness.catalog.defaultSelection(), undefined,
    'an in-flight pre-select read must not repopulate the invalidated cache')
})

test('a pre-aborted select settles cancelled with zero dispatch', async () => {
  const harness = modelHarness()
  const controller = new AbortController()
  controller.abort()
  const result = await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'm1' }, controller.signal)
  assert.deepEqual(result, { ownership: 'current', outcome: { kind: 'cancelled' } })
  assert.deepEqual(harness.calls.selections, [], 'a pre-aborted write must not dispatch')
})

test('an abort AFTER dispatch does not claim cancelled: a proven success stays committed+superseded', async () => {
  const harness = modelHarness()
  const controller = new AbortController()
  harness.setSelectionHook(() => controller.abort())
  const result = await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'm1' }, controller.signal)
  assert.equal(result.outcome.kind, 'committed', 'a post-dispatch abort does not prove non-commit')
  assert.equal(result.ownership, 'superseded')
})

test('a post-dispatch gateway/cancelled is indeterminate, never cancelled', async () => {
  const harness = modelHarness()
  harness.setSelectionResult({ ok: false, error: failure('gateway/cancelled', 'carrier cancelled') })
  const result = await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'm1' })
  assert.equal(result.outcome.kind, 'indeterminate')
})

test('overlapping same-generation selects: only the newest owns the surface', async () => {
  const harness = modelHarness()
  const gates: Array<() => void> = []
  harness.setSelectionGate(() => new Promise<void>((resolve) => { gates.push(resolve) }))
  const first = harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'm1' })
  const second = harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'm2' })
  await Promise.resolve()
  assert.equal(gates.length, 2, 'both selections dispatched')
  gates[0]!(); gates[1]!()
  const [a, b] = await Promise.all([first, second])
  assert.equal(a.ownership, 'superseded', 'the older same-generation selection loses ownership')
  assert.equal(b.ownership, 'current')
})

test('a reconnect while a SUCCESSFUL directory read is in flight refuses the stale result', async () => {
  const harness = modelHarness()
  harness.setCatalogHook(() => harness.generation.set({ id: 2 }))
  await assert.rejects(harness.catalog.loadDirectory(), /remote connection changed while loading the model catalog/)
})

test('loadDirectory honours a pre-aborted signal', async () => {
  const harness = modelHarness()
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(harness.catalog.loadDirectory(controller.signal), /abort/i)
})

test('loadDirectory aborts when the signal aborts during the read', async () => {
  const harness = modelHarness()
  const controller = new AbortController()
  harness.setCatalogHook(() => controller.abort())
  await assert.rejects(harness.catalog.loadDirectory(controller.signal), /abort/i)
})

test('an unparseable successful Host payload is indeterminate, never the requested value', async () => {
  const harness = modelHarness()
  // A malformed payload (not an object) cannot be trusted as the normalized value.
  harness.setSelectionResult({ ok: true, value: { selected: undefined } } as never)
  const result = await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'wanted' })
  assert.equal(result.outcome.kind, 'indeterminate')
  if (result.outcome.kind === 'indeterminate') assert.equal(result.outcome.error.code, 'session/model-result-invalid')
})

test('a superseded same-generation COMMITTED select still invalidates the model cache', async () => {
  const harness = modelHarness()
  await harness.catalog.loadDirectory()
  assert.deepEqual(harness.catalog.defaultSelection(), { provider: 'p', model: 'm-default' })
  const gates: Array<() => void> = []
  harness.setSelectionGate(() => new Promise<void>((resolve) => { gates.push(resolve) }))
  harness.queueSelectionResults(
    { ok: true, value: { selected: { provider: 'p', model: 'm1' } } },
    { ok: false, error: failure('session/model-unavailable', 'no') },
  )
  const a = harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'm1' })
  const b = harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'm2' })
  await Promise.resolve()
  gates[0]!(); gates[1]!()
  const [resultA, resultB] = await Promise.all([a, b])
  assert.equal(resultA.ownership, 'superseded')
  assert.equal(resultA.outcome.kind, 'committed')
  assert.equal(resultB.outcome.kind, 'rejected')
  // A committed on the SAME generation, so the Host default is unprovable even
  // though A lost local ownership; B was a refusal and invalidates nothing.
  assert.equal(harness.catalog.defaultSelection(), undefined,
    'a committed+superseded same-generation select must still invalidate the cached Host default')
})

test('an aborted directory read reports the LOCAL abort, not a stale Host failure', async () => {
  const harness = modelHarness()
  const controller = new AbortController()
  harness.setCatalogResult({ ok: false, error: failure('gateway/internal', 'host boom') })
  harness.setCatalogHook(() => controller.abort())
  await assert.rejects(harness.catalog.loadDirectory(controller.signal), /abort/i)
})

test('a superseded model-catalog read throws the typed SupersededReadError (not a generic error)', async () => {
  const { SupersededReadError } = await import('../../../src/runtime/read-error.ts')
  const harness = modelHarness()
  harness.setCatalogHook(() => harness.generation.set({ id: 2 }))
  await assert.rejects(harness.catalog.loadDirectory(), (error: unknown) => error instanceof SupersededReadError)
})

test('a THROWING selectModel transport failure settles indeterminate, never a rejected promise', async () => {
  const harness = modelHarness()
  harness.setSelectionThrow(new Error('transport exploded'))
  const result = await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'm1' })
  assert.equal(result.outcome.kind, 'indeterminate', 'a post-dispatch transport throw is not proof of non-commit')
})

test('copySelection rejects empty provider/model and a present non-string effort from an untrusted success', async () => {
  const harness = modelHarness()
  harness.setSelectionResult({ ok: true, value: { selected: { provider: '', model: 'm1' } } } as never)
  const emptyProvider = await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'wanted' })
  assert.equal(emptyProvider.outcome.kind, 'indeterminate', 'an empty provider is not a usable normalized selection')

  harness.setSelectionResult({ ok: true, value: { selected: { provider: 'p', model: 'm1', reasoningEffort: 123 } } } as never)
  const badEffort = await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'wanted' })
  assert.equal(badEffort.outcome.kind, 'indeterminate', 'a non-string effort must not be silently dropped into a commit')

  // `null` is a PRESENT value, not an absent one: treating it as "no effort"
  // would fabricate a committed selection from a malformed Host success.
  harness.setSelectionResult({ ok: true, value: { selected: { provider: 'p', model: 'm1', reasoningEffort: null } } } as never)
  const nullEffort = await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'wanted' })
  assert.equal(nullEffort.outcome.kind, 'indeterminate', 'a present null effort is unusable, never equivalent to absent')

  harness.setSelectionResult({ ok: true, value: { selected: { provider: 'p', model: 'm1', reasoningEffort: '' } } } as never)
  const emptyEffort = await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'wanted' })
  assert.equal(emptyEffort.outcome.kind, 'indeterminate', 'a present empty effort is unusable')
})

test('same connection, same id, replaced binding generation: the older select never owns the surface', async () => {
  const harness = modelHarness()
  let releaseGate!: () => void
  const gate = new Promise<void>((resolve) => { releaseGate = resolve })
  harness.setSelectionGate(() => gate)
  const pending = harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'm1' })
  await Promise.resolve()
  // The id is released and re-retained while the Host call is in flight: a NEW
  // Client binding generation exists on the SAME connection.
  harness.replaceBinding('session-a')
  harness.setProjection({ lastUsed: null, next: { provider: 'p', model: 'm2' } })
  releaseGate()
  const result = await pending
  // The Host settlement is real, but the replaced generation must not paint.
  assert.equal(result.outcome.kind, 'committed', 'a Host commit stays a real commit')
  assert.equal(result.ownership, 'superseded', 'binding PRESENCE must not authorize painting a replaced generation')
})

test('session/writer-held is a proven pre-commit model rejection with actionable guidance', async () => {
  const harness = modelHarness()
  harness.setSelectionResult({
    ok: false,
    error: { code: 'session/writer-held', message: 'internal writer diagnostic', details: { sessionId: 'session-a' } },
  })
  const result = await harness.catalog.selectSessionModel('session-a', { provider: 'p', model: 'wanted' })
  assert.equal(result.outcome.kind, 'rejected', 'a held writer proves the selection never committed')
  if (result.outcome.kind !== 'rejected') throw new Error('unreachable')
  assert.equal(result.outcome.error.code, 'session/writer-held')
  assert.deepEqual(result.outcome.error.details, { sessionId: 'session-a' })
  assert.ok(result.outcome.error.message.includes('already in use'),
    `the held-writer message must be actionable: ${result.outcome.error.message}`)
  assert.ok(!result.outcome.error.message.includes('another process'),
    'the guidance must not claim a specific holder process')
  // The REQUESTED value is never painted as a committed selection.
  assert.equal(result.outcome.kind === 'rejected' && 'value' in result.outcome, false)
  assert.equal(harness.calls.selections.length, 1, 'no automatic retry')
})
