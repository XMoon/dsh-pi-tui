import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test } from 'vitest'
import {
  RemoteSidechatPort,
  type RemoteSidechatEligibilityEntry,
  type RemoteSidechatNamespace,
  type RemoteSidechatSessionStatusSource,
} from '../../../src/runtime/remote/sidechat-remote.ts'
import type {
  RemoteConnectionGeneration,
  RemoteSessionListRow,
  RemoteSessionListState,
  RemoteSessionProjectionSnapshot,
} from '../../../src/runtime/remote/session-reader-remote.ts'
import { unavailableSidechatPort } from '../../../src/runtime/sidechat-port.ts'

type ForkResult = Awaited<ReturnType<RemoteSidechatNamespace['fork']>>
type ArchiveResult = Awaited<ReturnType<RemoteSidechatNamespace['archiveUnused']>>

function observable<T>(initial: T) {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    source: {
      getSnapshot: (): T => snapshot,
      subscribe(listener: () => void): () => void {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    set(next: T): void {
      snapshot = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: (): number => listeners.size,
  }
}

function createStatusSource(initial: Record<string, boolean | undefined> = {}) {
  const running = new Map<string, boolean | undefined>(Object.entries(initial))
  const listeners = new Set<() => void>()
  const source: RemoteSidechatSessionStatusSource = {
    runningOf: sessionId => running.get(sessionId),
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return {
    source,
    set(sessionId: string, value: boolean | undefined): void {
      if (value === undefined) running.delete(sessionId)
      else running.set(sessionId, value)
      for (const listener of [...listeners]) listener()
    },
    listenerCount: (): number => listeners.size,
  }
}

function createEligibilitySource(initial: RemoteSidechatEligibilityEntry[] = []) {
  let current = initial
  const listeners = new Set<() => void>()
  return {
    source: {
      current: (): readonly RemoteSidechatEligibilityEntry[] => current,
      subscribe: (listener: () => void): () => void => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    set(next: RemoteSidechatEligibilityEntry[]): void {
      current = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: (): number => listeners.size,
  }
}

function listState(patch: Partial<RemoteSessionListState> = {}): RemoteSessionListState {
  return { ids: [], byId: {}, phase: 'ready', projectionsBySession: {}, ...patch }
}

function row(id: string, patch: Partial<RemoteSessionListRow> = {}): RemoteSessionListRow {
  return { id, running: false, updatedAt: 0, ...patch }
}

function projection(
  sideConversations: unknown,
  state: RemoteSessionProjectionSnapshot['state'] = 'ready',
): RemoteSessionProjectionSnapshot {
  return { state, values: { sideConversations } }
}

function createNamespace(
  forkResult: () => Promise<ForkResult> = async () => ({ ok: true, value: { sessionId: 'side-created' } }),
  archiveResult: () => Promise<ArchiveResult> = async () => ({ ok: true, value: { archived: true } }),
): { namespace: RemoteSidechatNamespace; forks: unknown[]; archives: unknown[] } {
  const forks: unknown[] = []
  const archives: unknown[] = []
  return {
    namespace: {
      fork(request) {
        forks.push(request)
        return forkResult()
      },
      archiveUnused(request) {
        archives.push(request)
        return archiveResult()
      },
    },
    forks,
    archives,
  }
}

function createHarness(options: {
  namespace?: RemoteSidechatNamespace | null
  list?: RemoteSessionListState
  generation?: RemoteConnectionGeneration | undefined
  archiveEligibility?: (sessionId: string) => 'current' | 'archived' | 'unknown'
  statuses?: Record<string, boolean | undefined>
  eligibility?: RemoteSidechatEligibilityEntry[]
  refreshProjections?: ((sessionId: string) => Promise<void>) | null
} = {}) {
  const list = observable(options.list ?? listState())
  const generation = observable<RemoteConnectionGeneration | undefined>(
    'generation' in options ? options.generation : { id: 1 },
  )
  const archive = observable<void>(undefined)
  const status = createStatusSource(options.statuses)
  const eligibility = createEligibilitySource(options.eligibility)
  const namespace = options.namespace === null
    ? undefined
    : options.namespace ?? createNamespace().namespace
  const refreshCalls: string[] = []
  const refreshProjections = options.refreshProjections === null
    ? undefined
    : options.refreshProjections ?? (async (sessionId: string) => { refreshCalls.push(sessionId) })
  const port = new RemoteSidechatPort({
    ...(namespace === undefined ? {} : { namespace }),
    sessions: {
      list: list.source,
      ...(refreshProjections === undefined ? {} : { refreshProjections }),
    },
    generation: generation.source,
    ...(options.archiveEligibility === undefined ? {} : { archiveEligibility: options.archiveEligibility }),
    archiveSubscribe: archive.source.subscribe,
    sessionBrowserStatus: status.source,
    forwardedAnswerEligibility: eligibility.source.current,
    subscribeForwardedAnswerEligibility: eligibility.source.subscribe,
  })
  return {
    port,
    list,
    generation,
    archive,
    status,
    eligibility,
    refreshCalls,
  }
}

test('the sidechat port reports availability only while its namespace is mounted and not disposed', async () => {
  const mounted = createHarness()
  assert.equal(mounted.port.available(), true)
  mounted.port.dispose()
  assert.equal(mounted.port.available(), false)
  assert.equal(createHarness({ namespace: null }).port.available(), false)

  const unavailable = unavailableSidechatPort()
  assert.equal(unavailable.available(), false)
  assert.deepEqual(await unavailable.fork('parent'), { kind: 'unavailable' })
  assert.deepEqual(await unavailable.archiveUnused('side'), { kind: 'unavailable' })
  assert.equal(await unavailable.waitUntilListed('side'), 'disconnected')
  assert.deepEqual(unavailable.readSideConversations('parent'), { availability: 'unavailable', items: [] })
  let notified = 0
  const off = unavailable.subscribeSideConversations('parent', () => { notified += 1 })
  off()
  assert.equal(notified, 0)
  await unavailable.refreshProjections('parent')
  unavailable.dispose()
})

test('fork sends the parent and optional title prefix and returns the created session', async () => {
  const requests: unknown[] = []
  const { namespace } = createNamespace(async () => ({ ok: true, value: { sessionId: 'side-created' } }))
  const originalFork = namespace.fork
  namespace.fork = (request) => {
    requests.push(request)
    return originalFork(request)
  }
  const h = createHarness({ namespace })
  assert.deepEqual(await h.port.fork('parent-1', { titlePrefix: 'Side' }), {
    kind: 'forked',
    sessionId: 'side-created',
  })
  assert.deepEqual(await h.port.fork('parent-2'), {
    kind: 'forked',
    sessionId: 'side-created',
  })
  assert.deepEqual(requests[0], { sessionId: 'parent-1', titlePrefix: 'Side' })
  assert.deepEqual(requests[1], { sessionId: 'parent-2' })
  assert.equal('titlePrefix' in (requests[1] as object), false)
})

test('fork maps explicit Host failure codes into the semantic outcomes', async () => {
  const cases: Array<{
    readonly code: string
    readonly details?: Readonly<Record<string, unknown>>
    readonly expected: string
    readonly sessionId?: string
  }> = [
    { code: 'session/fork-unavailable', expected: 'no-started-turn' },
    { code: 'gateway/bad-request', expected: 'refused' },
    { code: 'remote-access/denied', expected: 'refused' },
    { code: 'session/not-found', expected: 'not-found' },
    { code: 'gateway/cancelled', expected: 'cancelled' },
    { code: 'gateway/invocation-unavailable', expected: 'unavailable' },
    { code: 'gateway/internal', expected: 'indeterminate' },
  ]
  for (const entry of cases) {
    const { namespace } = createNamespace(async () => ({
      ok: false,
      error: {
        code: entry.code,
        message: `failed ${entry.code}`,
        ...(entry.details === undefined ? {} : { details: entry.details }),
      },
    }))
    const h = createHarness({ namespace })
    const outcome = await h.port.fork('parent')
    assert.equal(outcome.kind, entry.expected, entry.code)
    if ('message' in outcome) {
      assert.equal(outcome.message, `failed ${entry.code}`)
    }
  }
})

test('fork surfaces a published child when workspace attachment failed', async () => {
  const { namespace } = createNamespace(async () => ({
    ok: false,
    error: {
      code: 'session/workspace-attach-failed',
      message: 'child was forked but could not attach',
      details: { sessionId: 'side-child', workspaceId: 'workspace-1' },
    },
  }))
  const h = createHarness({ namespace })
  assert.deepEqual(await h.port.fork('parent'), {
    kind: 'forked-workspace-attach-failed',
    sessionId: 'side-child',
    message: 'child was forked but could not attach',
  })
})

test('fork never fabricates success for malformed, thrown, indeterminate or disconnected outcomes', async () => {
  const unknown = createHarness({
    namespace: createNamespace(async () => ({ ok: false, error: { code: 'gateway/internal', message: 'boom' } })).namespace,
  })
  assert.deepEqual(await unknown.port.fork('parent'), { kind: 'indeterminate', message: 'boom' })

  const thrown = createHarness({
    namespace: createNamespace(async () => { throw new Error('transport failed') }).namespace,
  })
  assert.deepEqual(await thrown.port.fork('parent'), { kind: 'indeterminate', message: 'transport failed' })

  const syncThrown = createHarness({
    namespace: {
      fork() { throw new Error('sync fork failure') },
      async archiveUnused() { return { ok: true, value: { archived: true } } },
    },
  })
  assert.deepEqual(await syncThrown.port.fork('parent'), {
    kind: 'indeterminate',
    message: 'sync fork failure',
  })

  const missingId = createHarness({
    namespace: createNamespace(async () => ({ ok: true, value: { sessionId: '' } })).namespace,
  })
  assert.equal((await missingId.port.fork('parent')).kind, 'indeterminate')

  const disconnected = createHarness({
    generation: undefined,
    namespace: createNamespace(async () => ({ ok: true, value: { sessionId: 'unexpected' } })).namespace,
  })
  assert.deepEqual(await disconnected.port.fork('parent'), { kind: 'failed', message: 'not connected' })

  let resolveFork!: (result: ForkResult) => void
  const deferred = new Promise<ForkResult>((resolve) => { resolveFork = resolve })
  const changingGeneration = createHarness({
    namespace: createNamespace(() => deferred).namespace,
  })
  const pending = changingGeneration.port.fork('parent')
  changingGeneration.generation.set({ id: 2 })
  resolveFork({ ok: false, error: { code: 'gateway/internal', message: 'old generation failed' } })
  assert.deepEqual(await pending, { kind: 'indeterminate', message: 'old generation failed' })

  let resolveSuccess!: (result: ForkResult) => void
  const successDeferred = new Promise<ForkResult>((resolve) => { resolveSuccess = resolve })
  const successAfterReconnect = createHarness({
    namespace: createNamespace(() => successDeferred).namespace,
  })
  const successPending = successAfterReconnect.port.fork('parent')
  successAfterReconnect.generation.set({ id: 2 })
  resolveSuccess({ ok: true, value: { sessionId: 'side-real' } })
  assert.deepEqual(await successPending, { kind: 'forked', sessionId: 'side-real' })
})

test('fork respects cancellation, pre-dispatch preconditions and disposal', async () => {
  const calls: unknown[] = []
  let rejectFork!: (error: unknown) => void
  const namespace: RemoteSidechatNamespace = {
    fork(request) {
      calls.push(request)
      return new Promise<ForkResult>((resolve, reject) => {
        rejectFork = reject
      })
    },
    async archiveUnused() { return { ok: true, value: { archived: true } } },
  }
  const h = createHarness({ namespace })

  const aborted = new AbortController()
  aborted.abort(new Error('cancelled before dispatch'))
  assert.deepEqual(await h.port.fork('parent', { signal: aborted.signal }), { kind: 'cancelled' })
  assert.equal(calls.length, 0)

  const controller = new AbortController()
  const pending = h.port.fork('parent', { signal: controller.signal })
  assert.equal(calls.length, 1)
  controller.abort()
  assert.deepEqual(await pending, { kind: 'cancelled' })
  rejectFork(new Error('late host rejection'))
  await Promise.resolve()

  const unavailable = createHarness({ namespace: null })
  assert.deepEqual(await unavailable.port.fork('parent'), { kind: 'unavailable' })

  h.port.dispose()
  assert.deepEqual(await h.port.fork('parent'), { kind: 'cancelled' })
  assert.equal(calls.length, 1)
})

test('waitUntilListed settles on a listed row, signal abort, generation loss or disposal without leaking listeners', async () => {
  const fast = createHarness({ list: listState({ byId: { child: row('child') } }) })
  assert.equal(await fast.port.waitUntilListed('child'), 'listed')
  assert.equal(fast.list.listenerCount(), 0)
  assert.equal(fast.generation.listenerCount(), 0)

  const waiting = createHarness()
  const pending = waiting.port.waitUntilListed('child')
  assert.equal(waiting.list.listenerCount(), 1)
  assert.equal(waiting.generation.listenerCount(), 1)
  waiting.list.set(listState({ ids: ['child'], byId: { child: row('child') } }))
  assert.equal(await pending, 'listed')
  assert.equal(waiting.list.listenerCount(), 0)
  assert.equal(waiting.generation.listenerCount(), 0)

  const abortedHarness = createHarness()
  const controller = new AbortController()
  const abortedPending = abortedHarness.port.waitUntilListed('child', controller.signal)
  controller.abort()
  assert.equal(await abortedPending, 'cancelled')
  assert.equal(abortedHarness.list.listenerCount(), 0)
  assert.equal(abortedHarness.generation.listenerCount(), 0)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)

  const preAborted = new AbortController()
  preAborted.abort()
  assert.equal(await abortedHarness.port.waitUntilListed('child', preAborted.signal), 'cancelled')
  assert.equal(abortedHarness.list.listenerCount(), 0)

  const changed = createHarness()
  const changedPending = changed.port.waitUntilListed('child')
  changed.generation.set({ id: 2 })
  assert.equal(await changedPending, 'disconnected')
  assert.equal(changed.list.listenerCount(), 0)
  assert.equal(changed.generation.listenerCount(), 0)

  const lost = createHarness()
  const lostPending = lost.port.waitUntilListed('child')
  lost.generation.set(undefined)
  assert.equal(await lostPending, 'disconnected')
  assert.equal(lost.list.listenerCount(), 0)

  const disposed = createHarness()
  const first = disposed.port.waitUntilListed('child-1')
  const second = disposed.port.waitUntilListed('child-2')
  disposed.port.dispose()
  assert.equal(await first, 'cancelled')
  assert.equal(await second, 'cancelled')
  assert.equal(disposed.list.listenerCount(), 0)
  assert.equal(disposed.generation.listenerCount(), 0)
  assert.equal(await disposed.port.waitUntilListed('child'), 'cancelled')

  const noGeneration = createHarness({ generation: undefined })
  assert.equal(await noGeneration.port.waitUntilListed('child'), 'disconnected')
})

test('archiveUnused maps Host archived, kept and explicit failure outcomes', async () => {
  const archived = createHarness({ namespace: createNamespace(undefined, async () => ({ ok: true, value: { archived: true } })).namespace })
  assert.deepEqual(await archived.port.archiveUnused('side-1'), { kind: 'archived' })

  const kept = createHarness({ namespace: createNamespace(undefined, async () => ({ ok: true, value: { archived: false } })).namespace })
  assert.deepEqual(await kept.port.archiveUnused('side-1'), { kind: 'kept' })

  const cases: Array<{ readonly code: string; readonly expected: string }> = [
    { code: 'session/not-found', expected: 'not-found' },
    { code: 'gateway/bad-request', expected: 'refused' },
    { code: 'remote-access/denied', expected: 'refused' },
    { code: 'gateway/cancelled', expected: 'cancelled' },
    { code: 'gateway/invocation-unavailable', expected: 'unavailable' },
    { code: 'gateway/internal', expected: 'indeterminate' },
  ]
  for (const entry of cases) {
    const h = createHarness({
      namespace: createNamespace(undefined, async () => ({
        ok: false,
        error: { code: entry.code, message: `failed ${entry.code}` },
      })).namespace,
    })
    const outcome = await h.port.archiveUnused('side-1')
    assert.equal(outcome.kind, entry.expected, entry.code)
    if ('message' in outcome) {
      assert.equal(outcome.message, `failed ${entry.code}`)
    }
  }
})

test('archiveUnused refuses malformed or unknown archived flags as indeterminate', async () => {
  for (const value of [
    null,
    undefined,
    {},
    { archived: 'true' },
    { archived: 1 },
    { archived: null },
  ]) {
    const h = createHarness({
      namespace: createNamespace(undefined, async () => ({
        ok: true,
        value: value as never,
      })).namespace,
    })
    const outcome = await h.port.archiveUnused('side-1')
    assert.equal(outcome.kind, 'indeterminate', JSON.stringify(value))
    if (outcome.kind === 'indeterminate') {
      assert.match(outcome.message, /invalid archived flag/u)
    }
  }
})

test('archiveUnused respects preconditions, cancellation, thrown errors and indeterminate outcomes', async () => {
  const requests: unknown[] = []
  let resolveArchive!: (result: ArchiveResult) => void
  let rejectArchive!: (error: unknown) => void
  const namespace: RemoteSidechatNamespace = {
    async fork() { return { ok: true, value: { sessionId: 'unused' } } },
    archiveUnused(request) {
      requests.push(request)
      return new Promise<ArchiveResult>((resolve, reject) => {
        resolveArchive = resolve
        rejectArchive = reject
      })
    },
  }
  const h = createHarness({ namespace })
  const aborted = new AbortController()
  aborted.abort()
  assert.deepEqual(await h.port.archiveUnused('side-1', { signal: aborted.signal }), { kind: 'cancelled' })
  assert.equal(requests.length, 0)

  const controller = new AbortController()
  const pending = h.port.archiveUnused('side-1', { signal: controller.signal })
  assert.deepEqual(requests[0], { sessionId: 'side-1' })
  controller.abort()
  assert.deepEqual(await pending, { kind: 'cancelled' })
  rejectArchive(new Error('late rejection'))
  await Promise.resolve()
  resolveArchive({ ok: true, value: { archived: true } })
  await Promise.resolve()

  const thrown = createHarness({
    namespace: createNamespace(undefined, async () => { throw new Error('archive transport failed') }).namespace,
  })
  assert.deepEqual(await thrown.port.archiveUnused('side-1'), {
    kind: 'indeterminate',
    message: 'archive transport failed',
  })

  const syncThrown = createHarness({
    namespace: {
      async fork() { return { ok: true, value: { sessionId: 'unused' } } },
      archiveUnused() { throw new Error('sync archive failure') },
    },
  })
  assert.deepEqual(await syncThrown.port.archiveUnused('side-1'), {
    kind: 'indeterminate',
    message: 'sync archive failure',
  })

  const disconnected = createHarness({
    generation: undefined,
    namespace: createNamespace(undefined, async () => ({ ok: true, value: { archived: true } })).namespace,
  })
  assert.deepEqual(await disconnected.port.archiveUnused('side-1'), { kind: 'failed', message: 'not connected' })

  const unavailable = createHarness({ namespace: null })
  assert.deepEqual(await unavailable.port.archiveUnused('side-1'), { kind: 'unavailable' })

  h.port.dispose()
  assert.deepEqual(await h.port.archiveUnused('side-1'), { kind: 'cancelled' })
})

test('readSideConversations distinguishes all five availability states without fabricating an empty list', () => {
  const expected = (creation: ReturnType<typeof createHarness>, availability: string): void => {
    assert.deepEqual(creation.port.readSideConversations('parent'), { availability, items: [] })
  }
  expected(createHarness({ namespace: null }), 'unavailable')
  const disposed = createHarness()
  disposed.port.dispose()
  expected(disposed, 'unavailable')
  expected(createHarness({ generation: undefined }), 'disconnected')
  expected(createHarness({ list: listState({ phase: 'pending' }) }), 'loading')
  expected(createHarness({ list: listState({ projectionsBySession: {} }) }), 'projection-missing')
  for (const state of ['loading', 'error', 'migration-required'] as const) {
    expected(createHarness({
      list: listState({ projectionsBySession: { parent: projection(['side-1'], state) } }),
    }), 'projection-missing')
  }
  expected(createHarness({
    list: listState({ projectionsBySession: { parent: { state: 'ready', values: {} } } }),
  }), 'projection-missing')
  expected(createHarness({
    list: listState({ projectionsBySession: { parent: { state: 'ready', values: { sideConversations: 'bad' } } } }),
  }), 'projection-missing')

  for (const state of ['idle', 'ready'] as const) {
    const ready = createHarness({
      list: listState({ projectionsBySession: { parent: projection([], state) } }),
    })
    assert.deepEqual(ready.port.readSideConversations('parent'), { availability: 'ready', items: [] })
  }
})

test('readSideConversations filters, maps live status and sorts attention, running and idle rows deterministically', () => {
  const ids: unknown[] = [
    'missing-row',
    42,
    'archived-side',
    'idle-b',
    'idle-a',
    'idle-a',
    'run-new',
    'run-old',
    'attn-plan',
    'attn-question',
    'attn-approval',
    'attn-no-live',
    'idle-overridden',
  ]
  const rows: Record<string, RemoteSessionListRow> = {
    'archived-side': row('archived-side', { title: 'Archived', updatedAt: 999 }),
    'idle-b': row('idle-b', { title: 'Idle B', displayTitle: 'Idle B', updatedAt: 500 }),
    'idle-a': row('idle-a', { title: 'Idle A', displayTitle: 'Idle A', updatedAt: 500 }),
    'run-new': row('run-new', { updatedAt: 300 }),
    'run-old': row('run-old', { title: 'Run Old', updatedAt: 100, running: true }),
    'attn-plan': row('attn-plan', { title: 'Plan', updatedAt: 10, running: true }),
    'attn-question': row('attn-question', { title: 'Question', updatedAt: 20 }),
    'attn-approval': row('attn-approval', { title: 'Approval', displayTitle: 'Approval Display', updatedAt: 30 }),
    'attn-no-live': row('attn-no-live', { title: 'No Live', updatedAt: 40, running: true }),
    'idle-overridden': row('idle-overridden', { title: 'Overridden', updatedAt: 600, running: true }),
  }
  const eligibility: RemoteSidechatEligibilityEntry[] = [
    { sessionId: 'attn-plan', kind: 'question', subtype: 'plan-review', live: true },
    { sessionId: 'attn-question', kind: 'question', live: true },
    { sessionId: 'attn-question', kind: 'question', subtype: 'plan-review', live: true },
    { sessionId: 'attn-question', kind: 'approval', live: false } as unknown as RemoteSidechatEligibilityEntry,
    { sessionId: 'attn-approval', kind: 'question', live: true },
    { sessionId: 'attn-approval', kind: 'approval', live: true },
    { sessionId: 'attn-no-live', kind: 'approval', live: false } as unknown as RemoteSidechatEligibilityEntry,
  ]
  const h = createHarness({
    list: listState({
      ids: Object.keys(rows),
      byId: rows,
      projectionsBySession: { parent: projection(ids) },
    }),
    archiveEligibility: sessionId => sessionId === 'archived-side' ? 'archived' : sessionId === 'idle-a' ? 'unknown' : 'current',
    statuses: { 'run-new': true, 'idle-overridden': false },
    eligibility,
  })
  const snapshot = h.port.readSideConversations('parent')
  assert.equal(snapshot.availability, 'ready')
  assert.deepEqual(snapshot.items.map(item => item.sessionId), [
    'attn-approval',
    'attn-question',
    'attn-plan',
    'run-new',
    'run-old',
    'attn-no-live',
    'idle-overridden',
    'idle-a',
    'idle-b',
  ])
  assert.deepEqual(snapshot.items[0], {
    sessionId: 'attn-approval',
    parentSessionId: 'parent',
    title: 'Approval',
    displayTitle: 'Approval Display',
    updatedAt: 30,
    running: false,
    status: 'attention',
    attentionKind: 'approval',
    firstUseIndex: 10,
  })
  const question = snapshot.items.find(item => item.sessionId === 'attn-question')
  assert.equal(question?.attentionKind, 'question')
  assert.equal(question?.firstUseIndex, 9)
  const plan = snapshot.items.find(item => item.sessionId === 'attn-plan')
  assert.equal(plan?.attentionKind, 'plan-review')
  const runNew = snapshot.items.find(item => item.sessionId === 'run-new')
  assert.deepEqual(runNew, {
    sessionId: 'run-new',
    parentSessionId: 'parent',
    displayTitle: 'run-new',
    updatedAt: 300,
    running: true,
    status: 'running',
    firstUseIndex: 6,
  })
  assert.equal('title' in (runNew ?? {}), false)
  const runOld = snapshot.items.find(item => item.sessionId === 'run-old')
  assert.equal(runOld?.displayTitle, 'Run Old')
  assert.equal(runOld?.running, true)
  const noLive = snapshot.items.find(item => item.sessionId === 'attn-no-live')
  assert.equal(noLive?.status, 'running')
  assert.equal(noLive?.attentionKind, undefined)
  const overridden = snapshot.items.find(item => item.sessionId === 'idle-overridden')
  assert.equal(overridden?.running, false)
  assert.equal(overridden?.status, 'idle')
})

test('subscribeSideConversations multiplexes the five sources while listeners exist and releases on dispose', () => {
  const h = createHarness()
  let firstEvents = 0
  let secondEvents = 0
  const offFirst = h.port.subscribeSideConversations('parent-1', () => { firstEvents += 1 })
  const offSecond = h.port.subscribeSideConversations('parent-2', () => { secondEvents += 1 })
  assert.equal(h.list.listenerCount(), 1)
  assert.equal(h.generation.listenerCount(), 1)
  assert.equal(h.archive.listenerCount(), 1)
  assert.equal(h.status.listenerCount(), 1)
  assert.equal(h.eligibility.listenerCount(), 1)

  h.list.set(listState({ ids: ['side-1'] }))
  h.generation.set({ id: 2 })
  h.archive.set(undefined)
  h.status.set('side-1', true)
  h.eligibility.set([{ sessionId: 'side-1', kind: 'approval', live: true }])
  assert.equal(firstEvents, 5)
  assert.equal(secondEvents, 5)

  offFirst()
  assert.equal(h.list.listenerCount(), 1)
  h.list.set(listState({ ids: ['side-2'] }))
  assert.equal(firstEvents, 5)
  assert.equal(secondEvents, 6)

  offSecond()
  offSecond()
  assert.equal(h.list.listenerCount(), 0)
  assert.equal(h.generation.listenerCount(), 0)
  assert.equal(h.archive.listenerCount(), 0)
  assert.equal(h.status.listenerCount(), 0)
  assert.equal(h.eligibility.listenerCount(), 0)
  h.list.set(listState({ ids: ['side-3'] }))
  assert.equal(secondEvents, 6)

  const offAgain = h.port.subscribeSideConversations('parent', () => { firstEvents += 1 })
  assert.equal(h.list.listenerCount(), 1)
  h.port.dispose()
  assert.equal(h.list.listenerCount(), 0)
  assert.equal(h.generation.listenerCount(), 0)
  assert.equal(h.archive.listenerCount(), 0)
  assert.equal(h.status.listenerCount(), 0)
  assert.equal(h.eligibility.listenerCount(), 0)
  offAgain()
  h.list.set(listState({ ids: ['side-4'] }))
  assert.equal(firstEvents, 5)
  const offAfterDispose = h.port.subscribeSideConversations('parent', () => { firstEvents += 1 })
  offAfterDispose()
  assert.equal(h.list.listenerCount(), 0)
})

test('refreshProjections is a no-op without an available source and single-flights per generation and parent', async () => {
  const noNamespace = createHarness({ namespace: null })
  await noNamespace.port.refreshProjections('parent')
  assert.equal(noNamespace.refreshCalls.length, 0)
  const disconnected = createHarness({ generation: undefined })
  await disconnected.port.refreshProjections('parent')
  assert.equal(disconnected.refreshCalls.length, 0)
  const disposed = createHarness()
  disposed.port.dispose()
  await disposed.port.refreshProjections('parent')
  assert.equal(disposed.refreshCalls.length, 0)
  const missingRefresh = createHarness({ refreshProjections: null })
  await missingRefresh.port.refreshProjections('parent')

  const pendingCalls: Array<{ sessionId: string; resolve: () => void }> = []
  const h = createHarness({
    refreshProjections: (sessionId) => new Promise<void>((resolve) => {
      pendingCalls.push({ sessionId, resolve })
    }),
  })
  const first = h.port.refreshProjections('parent')
  const same = h.port.refreshProjections('parent')
  assert.equal(first, same, 'the same generation and parent reuses the in-flight promise')
  assert.equal(pendingCalls.length, 1)
  const otherParent = h.port.refreshProjections('other-parent')
  assert.equal(pendingCalls.length, 2)
  assert.equal(pendingCalls[1]?.sessionId, 'other-parent')
  h.generation.set({ id: 2 })
  const nextGeneration = h.port.refreshProjections('parent')
  assert.equal(pendingCalls.length, 3, 'a replacement generation starts its own refresh')
  assert.notEqual(nextGeneration, first)
  for (const call of pendingCalls) call.resolve()
  await Promise.all([first, otherParent, nextGeneration])

  const afterSettlement = h.port.refreshProjections('parent')
  assert.equal(pendingCalls.length, 4, 'settlement clears the single-flight entry')
  pendingCalls[3]?.resolve()
  await afterSettlement
})

test('refreshProjections propagates failures and clears the single-flight entry for retry', async () => {
  let attempts = 0
  const failure = new Error('projection refresh failed')
  const h = createHarness({
    refreshProjections: async () => {
      attempts += 1
      if (attempts === 1) throw failure
      if (attempts === 2) throw new Error('second failure')
    },
  })
  await assert.rejects(h.port.refreshProjections('parent'), error => error === failure)
  await assert.rejects(h.port.refreshProjections('parent'), /second failure/u)
  await h.port.refreshProjections('parent')
  assert.equal(attempts, 3)

  let thrownAttempts = 0
  const thrown = createHarness({
    refreshProjections: (() => {
      thrownAttempts += 1
      if (thrownAttempts === 1) throw new Error('synchronous refresh failure')
      return Promise.resolve()
    }) as unknown as (sessionId: string) => Promise<void>,
  })
  await assert.rejects(thrown.port.refreshProjections('parent'), /synchronous refresh failure/u)
  await thrown.port.refreshProjections('parent')
  assert.equal(thrownAttempts, 2)
})
