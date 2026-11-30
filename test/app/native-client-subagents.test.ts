import assert from 'node:assert/strict'
import test from 'node:test'

import {
  mapNativeSubagentActivity,
  type NativeSubagentActivityDeps,
  type NativeSubagentActivityRoster,
  type NativeSubagentSnapshotFacts,
  type NativeSubagentStateResult,
} from '../../src/app/remote-process/native-client-subagents.ts'

function child(id: string, activity: 'running' | 'inactive' = 'inactive', mode: 'one-shot' | 'continuable' | 'external' = 'one-shot') {
  return {
    kind: 'child' as const,
    id,
    mode,
    activity,
    hasChildren: false,
    parentId: 'parent',
    depth: 1,
    path: `lead/${id}`,
  }
}

function snapshot(descendants: NativeSubagentSnapshotFacts['descendants']): NativeSubagentSnapshotFacts {
  return { parentSessionId: 'parent', parentAvailable: false, descendants }
}

interface MutableRoster {
  ids: string[]
  byId: Record<string, { running: boolean }>
}

function deps(options: {
  roster: NativeSubagentActivityRoster
  state?: (sessionId: string) => NativeSubagentStateResult | Promise<NativeSubagentStateResult>
  parentEvidence?: boolean
  isCurrent?: () => boolean
}): { readonly deps: NativeSubagentActivityDeps; readonly stateCalls: string[] } {
  const stateCalls: string[] = []
  return {
    stateCalls,
    deps: {
      roster: () => options.roster,
      parentEvidence: () => options.parentEvidence ?? false,
      state: async (sessionId) => {
        stateCalls.push(sessionId)
        const result = options.state?.(sessionId)
        return result === undefined ? { ok: false, error: new Error('unexpected state call') } : await result
      },
      isCurrent: options.isCurrent ?? (() => true),
    },
  }
}

test('an actual Session-list row is the activity authority and dispatches no state read', async () => {
  const source = deps({ roster: { ids: ['running', 'idle'], byId: { running: { running: true }, idle: { running: false } } } })
  const outcome = await mapNativeSubagentActivity(
    snapshot([child('running', 'inactive'), child('idle', 'running', 'continuable')]),
    source.deps,
    new AbortController().signal,
  )
  assert.equal(outcome.kind, 'ok')
  if (outcome.kind !== 'ok') return
  assert.deepEqual(outcome.value.descendants.map(entry => entry.kind === 'child' ? [entry.id, entry.activity] : null), [
    ['running', 'running'],
    ['idle', 'inactive'],
  ])
  assert.deepEqual(source.stateCalls, [])
})

test('a fallback row is not activity evidence; one passive state read decides a missing child', async () => {
  const source = deps({
    roster: { ids: [], byId: { missing: { running: false } } },
    state: () => ({ ok: true, value: { running: true } }),
    parentEvidence: true,
  })
  const outcome = await mapNativeSubagentActivity(snapshot([child('missing', 'inactive')]), source.deps, new AbortController().signal)
  assert.equal(outcome.kind, 'ok')
  if (outcome.kind !== 'ok') return
  assert.equal(outcome.value.parentAvailable, true)
  assert.deepEqual(outcome.value.descendants, [{ ...child('missing'), activity: 'running' }])
  assert.deepEqual(source.stateCalls, ['missing'])
})

test('a refused or invalid state sample becomes a branch diagnostic without erasing siblings', async () => {
  const source = deps({
    roster: { ids: [], byId: {} },
    state: sessionId => sessionId === 'refused'
      ? { ok: false, error: new Error('subagent/unauthorized') }
      : { ok: true, value: { running: 'yes' } },
  })
  const sourceSnapshot = snapshot([
    child('refused'),
    { kind: 'diagnostic', id: 'corrupt', reason: 'corrupt', parentId: 'parent', depth: 1 },
    child('invalid', 'running', 'continuable'),
  ])
  const outcome = await mapNativeSubagentActivity(sourceSnapshot, source.deps, new AbortController().signal)
  assert.equal(outcome.kind, 'ok')
  if (outcome.kind !== 'ok') return
  assert.deepEqual(outcome.value.descendants, [
    { kind: 'diagnostic', id: 'refused', reason: 'unavailable', parentId: 'parent', depth: 1 },
    { kind: 'diagnostic', id: 'corrupt', reason: 'corrupt', parentId: 'parent', depth: 1 },
    { kind: 'diagnostic', id: 'invalid', reason: 'unavailable', parentId: 'parent', depth: 1 },
  ])
  assert.deepEqual(source.stateCalls, ['refused', 'invalid'])
})

test('external and unclassified native identities never reach the state endpoint', async () => {
  const source = deps({ roster: { ids: [], byId: {} } })
  const outcome = await mapNativeSubagentActivity(
    snapshot([
      child('external', 'running', 'external'),
      { kind: 'diagnostic', id: 'unknown', reason: 'unsupported', parentId: 'parent', depth: 1 },
    ]),
    source.deps,
    new AbortController().signal,
  )
  assert.equal(outcome.kind, 'ok')
  if (outcome.kind !== 'ok') return
  assert.deepEqual(outcome.value.descendants, [
    { kind: 'diagnostic', id: 'external', reason: 'unsupported', parentId: 'parent', depth: 1 },
    { kind: 'diagnostic', id: 'unknown', reason: 'unsupported', parentId: 'parent', depth: 1 },
  ])
  assert.deepEqual(source.stateCalls, [])
})

test('a currentness change during the async sample abandons the whole result', async () => {
  let current = true
  const source = deps({
    roster: { ids: [], byId: {} },
    state: () => {
      current = false
      return { ok: true, value: { running: true } }
    },
    isCurrent: () => current,
  })
  const outcome = await mapNativeSubagentActivity(snapshot([child('missing')]), source.deps, new AbortController().signal)
  assert.deepEqual(outcome, { kind: 'abandoned' })
  assert.deepEqual(source.stateCalls, ['missing'])
})

test('a relevant actual row revoked while a passive state is pending abandons the old sample', async () => {
  const roster: MutableRoster = {
    ids: ['sibling'],
    byId: { sibling: { running: true } },
  }
  const started = Promise.withResolvers<void>()
  const sample = Promise.withResolvers<NativeSubagentStateResult>()
  const outcomePromise = mapNativeSubagentActivity(
    snapshot([child('sibling', 'inactive'), child('missing')]),
    {
      roster: () => roster,
      parentEvidence: () => false,
      state: async () => {
        started.resolve()
        return await sample.promise
      },
      isCurrent: () => true,
    },
    new AbortController().signal,
  )
  await started.promise
  roster.byId = { sibling: { running: false } }
  sample.resolve({ ok: true, value: { running: true } })
  assert.deepEqual(await outcomePromise, { kind: 'abandoned' })
})

test('a missing child becoming an actual row beats the older passive answer', async () => {
  const roster: MutableRoster = { ids: [], byId: {} }
  const started = Promise.withResolvers<void>()
  const sample = Promise.withResolvers<NativeSubagentStateResult>()
  const outcomePromise = mapNativeSubagentActivity(snapshot([child('missing')]), {
    roster: () => roster,
    parentEvidence: () => false,
    state: async () => {
      started.resolve()
      return await sample.promise
    },
    isCurrent: () => true,
  }, new AbortController().signal)
  await started.promise
  roster.ids = ['missing']
  roster.byId = { missing: { running: false } }
  sample.resolve({ ok: true, value: { running: true } })
  assert.deepEqual(await outcomePromise, { kind: 'abandoned' })
})

test('an irrelevant roster change keeps a still-valid passive sample', async () => {
  const roster: MutableRoster = {
    ids: ['running'],
    byId: { running: { running: true } },
  }
  const started = Promise.withResolvers<void>()
  const sample = Promise.withResolvers<NativeSubagentStateResult>()
  const outcomePromise = mapNativeSubagentActivity(
    snapshot([child('running', 'inactive'), child('missing')]),
    {
      roster: () => roster,
      parentEvidence: () => false,
      state: async () => {
        started.resolve()
        return await sample.promise
      },
      isCurrent: () => true,
    },
    new AbortController().signal,
  )
  await started.promise
  roster.ids = ['running', 'other']
  roster.byId = { ...roster.byId, other: { running: false } }
  sample.resolve({ ok: true, value: { running: true } })
  const outcome = await outcomePromise
  assert.equal(outcome.kind, 'ok')
  if (outcome.kind !== 'ok') return
  assert.deepEqual(outcome.value.descendants, [
    { ...child('running'), activity: 'running' },
    { ...child('missing'), activity: 'running' },
  ])
})

test('a revoked parent presence is not restored from an older snapshot', async () => {
  const roster: MutableRoster = {
    ids: [],
    byId: { parent: { running: false } },
  }
  const started = Promise.withResolvers<void>()
  const sample = Promise.withResolvers<NativeSubagentStateResult>()
  const sourceSnapshot: NativeSubagentSnapshotFacts = {
    parentSessionId: 'parent',
    parentAvailable: true,
    descendants: [child('missing')],
  }
  const outcomePromise = mapNativeSubagentActivity(sourceSnapshot, {
    roster: () => roster,
    parentEvidence: () => false,
    state: async () => {
      started.resolve()
      return await sample.promise
    },
    isCurrent: () => true,
  }, new AbortController().signal)
  await started.promise
  roster.byId = {}
  sample.resolve({ ok: true, value: { running: true } })
  const outcome = await outcomePromise
  assert.equal(outcome.kind, 'ok')
  if (outcome.kind !== 'ok') return
  assert.equal(outcome.value.parentAvailable, false)
})
