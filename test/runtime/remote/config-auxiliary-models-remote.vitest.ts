/** Auxiliary-model Remote config adapter contract over the production mirror;
 * this fixture is not authenticated wire evidence. */
import assert from 'node:assert/strict'
import { test, onTestFinished } from 'vitest'
import {
  RemoteConfigPort,
  type RemoteConfigRuntimeSource,
  type RemoteSettingsPathOp,
} from '../../../src/runtime/remote/config-remote.ts'
import type { RemoteConnectionGeneration } from '../../../src/runtime/remote/session-reader-remote.ts'

const AUXILIARY_NS = 'auxiliary-model'
const TASK_NS = 'auxiliary-model-session-title'

type Namespace = { ns: string; value?: unknown; base?: unknown; user?: unknown; revision?: number }

interface FixtureOptions {
  readonly namespaces?: readonly Namespace[]
}

function defaultNamespaces(): Namespace[] {
  return [
    {
      ns: AUXILIARY_NS,
      base: { model: 'automatic' },
      user: { model: { provider: 'p', model: 'm1' }, reasoningEffort: 'high' },
      value: { model: { provider: 'p', model: 'm1' }, reasoningEffort: 'high' },
      revision: 3,
    },
    {
      ns: TASK_NS,
      base: { model: 'auxiliary' },
      user: { model: 'primary', reasoningEffort: 'low' },
      value: { model: 'primary', reasoningEffort: 'low' },
      revision: 7,
    },
  ]
}

function applyMutation(target: Namespace, ops: readonly RemoteSettingsPathOp[]): void {
  const user = { ...(target.user as Record<string, unknown> | undefined) }
  const base = target.base as Record<string, unknown>
  for (const op of ops) {
    assert.equal(op.path.length, 1, 'the typed adapter only writes whole fields')
    const field = op.path[0]!
    if (op.op === 'set') user[field] = structuredClone(op.value)
    else if (Object.hasOwn(base, field)) user[field] = structuredClone(base[field])
    else Reflect.deleteProperty(user, field)
  }
  target.user = user
  target.value = { ...base, ...user }
  target.revision = (target.revision ?? 0) + 1
}

function makePort(options: FixtureOptions = {}) {
  let snapshot: RemoteConnectionGeneration | undefined = { id: 1 } as RemoteConnectionGeneration
  const generationListeners = new Set<() => void>()
  const eventListeners = new Map<string, Set<() => void>>()
  const namespaces: Namespace[] = structuredClone(options.namespaces ?? defaultNamespaces()) as Namespace[]
  const calls: Array<{ ns: string; ops: readonly RemoteSettingsPathOp[]; revision: number | undefined }> = []
  let describeCalls = 0
  let failDescribe = false

  const settings = {
    describe: async () => {
      describeCalls += 1
      if (failDescribe) return { ok: false as const, error: { code: 'gateway/internal', message: 'settings read lost' } }
      return { ok: true as const, value: { writable: true, hasDocument: true, namespaces: structuredClone(namespaces) } }
    },
    update: async () => ({ ok: true as const, value: {} }),
    replace: async () => ({ ok: true as const, value: {} }),
    mutate: async (ns: string, ops: readonly RemoteSettingsPathOp[], revision: number | undefined) => {
      calls.push({ ns, ops: structuredClone(ops), revision })
      const target = namespaces.find(item => item.ns === ns)
      if (target === undefined) return { ok: false as const, error: { code: 'settings/absent', message: 'no section' } }
      if (revision !== target.revision) {
        return { ok: false as const, error: { code: 'settings/conflict', message: 'revision changed since it was read' } }
      }
      applyMutation(target, ops)
      return { ok: true as const, value: {} }
    },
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
    $on: (event: string, listener: () => void) => {
      let listeners = eventListeners.get(event)
      if (listeners === undefined) { listeners = new Set(); eventListeners.set(event, listeners) }
      listeners.add(listener)
      return () => { listeners!.delete(listener) }
    },
  }
  const generation = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      generationListeners.add(listener)
      return () => { generationListeners.delete(listener) }
    },
  }
  const port = new RemoteConfigPort({ remote, connection: { generation } } as unknown as RemoteConfigRuntimeSource)
  onTestFinished(() => port.dispose())
  return {
    port,
    calls,
    namespaces,
    get describeCalls() { return describeCalls },
    get generationIdentity() { return snapshot },
    setFailDescribe(value: boolean) { failDescribe = value },
    advanceGeneration() {
      snapshot = { id: 2 } as RemoteConnectionGeneration
      for (const listener of [...generationListeners]) listener()
    },
    disconnect() {
      snapshot = undefined
      for (const listener of [...generationListeners]) listener()
    },
    emit(event: string) {
      for (const listener of [...(eventListeners.get(event) ?? [])]) listener()
    },
  }
}

test('the shared default and a task override project ready values with exact overrides', async () => {
  const fixture = makePort()
  await fixture.port.describe()

  const shared = fixture.port.auxiliaryModels.readDefault()
  assert.equal(shared.kind, 'ready')
  if (shared.kind !== 'ready') return
  assert.equal(shared.generation, fixture.generationIdentity)
  assert.equal(shared.revision, 3)
  assert.deepEqual(shared.effective, { model: { provider: 'p', model: 'm1' }, reasoningEffort: 'high' })
  assert.deepEqual(shared.inherited, { model: 'automatic' })
  assert.deepEqual(shared.overridden, { model: true, reasoningEffort: true })

  const task = fixture.port.auxiliaryModels.readTask(TASK_NS)
  assert.equal(task.kind, 'ready')
  if (task.kind !== 'ready') return
  assert.equal(task.revision, 7)
  assert.deepEqual(task.effective, { model: 'primary', reasoningEffort: 'low' })
  assert.deepEqual(task.inherited, { model: 'auxiliary' })
  assert.deepEqual(task.overridden, { model: true, reasoningEffort: true })
})

test('malformed auxiliary values and empty reasoningEffort stay unreadable', async () => {
  const fixtures = [
    { base: { model: 'automatic' }, value: { model: { provider: '', model: 'm1' } }, ns: AUXILIARY_NS },
    { base: { model: 'automatic' }, value: { model: { provider: 'p', model: '' } }, ns: AUXILIARY_NS },
    { base: { model: 'automatic' }, value: { model: 'automatic', reasoningEffort: '' }, ns: AUXILIARY_NS },
    { base: { model: 'automatic' }, value: { model: 'nonsense' }, ns: AUXILIARY_NS },
    { base: { model: 'auxiliary' }, value: { model: 'nonsense' }, ns: TASK_NS },
    { base: { model: 'auxiliary' }, value: { reasoningEffort: '' }, ns: TASK_NS },
  ]
  for (const entry of fixtures) {
    const fixture = makePort({
      namespaces: [{ ns: entry.ns, base: entry.base, value: entry.value, revision: 1 }],
    })
    await fixture.port.describe()
    const read = entry.ns === AUXILIARY_NS
      ? fixture.port.auxiliaryModels.readDefault()
      : fixture.port.auxiliaryModels.readTask(entry.ns)
    assert.equal(read.kind, 'unreadable', `${entry.ns} malformed value must be unreadable`)
  }
})

test('a stale mirror keeps the last-known namespace as unreadable and a missing namespace is unavailable', async () => {
  const fixture = makePort()
  await fixture.port.describe()
  assert.equal(fixture.port.auxiliaryModels.readDefault().kind, 'ready')

  fixture.setFailDescribe(true)
  fixture.emit('settings/document-updated')
  assert.equal(fixture.port.readiness(), 'stale')
  assert.equal(fixture.port.auxiliaryModels.readDefault().kind, 'unreadable',
    'an observed namespace stays visible on a stale mirror, reported not current')
  assert.equal(fixture.port.auxiliaryModels.readTask(TASK_NS).kind, 'unreadable')

  const missing = makePort({ namespaces: [] })
  await missing.port.describe()
  assert.equal(missing.port.auxiliaryModels.readDefault().kind, 'unavailable')
  assert.equal(missing.port.auxiliaryModels.readTask(TASK_NS).kind, 'unavailable')
})

test('a missing task namespace is unavailable and an invalid task namespace is rejected before dispatch', async () => {
  const fixture = makePort()
  await fixture.port.describe()
  assert.equal(fixture.port.auxiliaryModels.readTask('auxiliary-model-missing').kind, 'unavailable')
  for (const ns of ['agent-team', 'auxiliary-model-']) {
    assert.equal(fixture.port.auxiliaryModels.readTask(ns).kind, 'unavailable')
    const outcome = await fixture.port.auxiliaryModels.mutateTask(ns, { kind: 'clear-effort' }, 3, fixture.generationIdentity as object)
    assert.equal(outcome.kind, 'rejected')
  }
  assert.equal(fixture.calls.length, 0, 'invalid namespaces never reach the wire')
})

test('set-model sends set model and unset reasoningEffort in ONE atomic batch', async () => {
  const fixture = makePort()
  await fixture.port.describe()
  const shared = fixture.port.auxiliaryModels.readDefault()
  assert.equal(shared.kind, 'ready')
  if (shared.kind !== 'ready') return
  const outcome = await fixture.port.auxiliaryModels.mutateDefault(
    { kind: 'set-model', model: { provider: 'p', model: 'm2' } }, shared.revision, shared.generation,
  )
  assert.equal(outcome.kind, 'accepted')
  assert.deepEqual(fixture.calls[0], {
    ns: AUXILIARY_NS,
    ops: [
      { op: 'set', path: ['model'], value: { provider: 'p', model: 'm2' } },
      { op: 'unset', path: ['reasoningEffort'] },
    ],
    revision: 3,
  })
  const readback = fixture.port.auxiliaryModels.readDefault()
  assert.equal(readback.kind, 'ready')
  if (readback.kind === 'ready') {
    assert.equal(readback.effective.reasoningEffort, undefined)
    assert.deepEqual(readback.effective, { model: { provider: 'p', model: 'm2' } })
  }
})

test('set-effort writes only reasoningEffort and clear-effort only unsets it', async () => {
  const fixture = makePort()
  await fixture.port.describe()
  const shared = fixture.port.auxiliaryModels.readDefault()
  if (shared.kind !== 'ready') return
  await fixture.port.auxiliaryModels.mutateDefault({ kind: 'set-effort', reasoningEffort: 'low' }, shared.revision, shared.generation)
  assert.deepEqual(fixture.calls[0]?.ops, [{ op: 'set', path: ['reasoningEffort'], value: 'low' }])
  const again = fixture.port.auxiliaryModels.readDefault()
  if (again.kind !== 'ready') return
  await fixture.port.auxiliaryModels.mutateDefault({ kind: 'clear-effort' }, again.revision, again.generation)
  assert.deepEqual(fixture.calls[1]?.ops, [{ op: 'unset', path: ['reasoningEffort'] }])
})

test('mutateTask routes its exact ops to the task namespace and validates empty routes', async () => {
  const fixture = makePort()
  await fixture.port.describe()
  const task = fixture.port.auxiliaryModels.readTask(TASK_NS)
  if (task.kind !== 'ready') return
  await fixture.port.auxiliaryModels.mutateTask(TASK_NS, { kind: 'set-model', model: 'auxiliary' }, task.revision, task.generation)
  assert.deepEqual(fixture.calls[0], {
    ns: TASK_NS,
    ops: [{ op: 'set', path: ['model'], value: 'auxiliary' }, { op: 'unset', path: ['reasoningEffort'] }],
    revision: 7,
  })
  const empty = await fixture.port.auxiliaryModels.mutateTask(TASK_NS, { kind: 'set-model', model: { provider: '', model: 'm' } }, task.revision, task.generation)
  assert.equal(empty.kind, 'rejected')
  const emptyEffort = await fixture.port.auxiliaryModels.mutateTask(TASK_NS, { kind: 'set-effort', reasoningEffort: '' }, task.revision, task.generation)
  assert.equal(emptyEffort.kind, 'rejected')
  assert.equal(fixture.calls.length, 1, 'invalid mutations never dispatch')
})

test('a stale revision conflicts and a replaced generation is rejected before dispatch', async () => {
  const fixture = makePort()
  await fixture.port.describe()
  const shared = fixture.port.auxiliaryModels.readDefault()
  if (shared.kind !== 'ready') return
  const conflict = await fixture.port.auxiliaryModels.mutateDefault(
    { kind: 'set-model', model: 'automatic' }, shared.revision + 1, shared.generation,
  )
  assert.equal(conflict.kind, 'conflict')
  assert.equal(fixture.calls.length, 0)

  fixture.advanceGeneration()
  const stale = await fixture.port.auxiliaryModels.mutateDefault(
    { kind: 'set-model', model: 'automatic' }, shared.revision, shared.generation,
  )
  assert.equal(stale.kind, 'rejected')
  assert.equal(fixture.calls.length, 0)
})
