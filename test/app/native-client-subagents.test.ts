import assert from 'node:assert/strict'
import test from 'node:test'

import {
  prepareNativeSubagentActivity,
  settleNativeSubagentActivity,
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

async function map(
  sourceSnapshot: NativeSubagentSnapshotFacts,
  activityDeps: NativeSubagentActivityDeps,
  signal: AbortSignal,
) {
  const prepared = await prepareNativeSubagentActivity(sourceSnapshot, activityDeps, signal)
  return prepared === undefined ? { kind: 'abandoned' as const } : settleNativeSubagentActivity(prepared, activityDeps, signal)
}

test('an actual Session-list row is the activity authority and dispatches no state read', async () => {
  const source = deps({ roster: { ids: ['running', 'idle'], byId: { running: { running: true }, idle: { running: false } } } })
  const outcome = await map(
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
  const outcome = await map(snapshot([child('missing', 'inactive')]), source.deps, new AbortController().signal)
  assert.equal(outcome.kind, 'ok')
  if (outcome.kind !== 'ok') return
  assert.equal(outcome.value.parentAvailable, true)
  assert.deepEqual(outcome.value.descendants, [{ ...child('missing'), activity: 'running' }])
  assert.deepEqual(source.stateCalls, ['missing'])
})

test('a refused or invalid state sample becomes a branch diagnostic without erasing a successful sibling', async () => {
  const source = deps({
    roster: { ids: ['ok'], byId: { ok: { running: true } } },
    state: sessionId => sessionId === 'refused'
      ? { ok: false, error: new Error('subagent/unauthorized') }
      : { ok: true, value: { running: 'yes' } },
  })
  const sourceSnapshot = snapshot([
    child('ok', 'inactive', 'continuable'),
    child('refused'),
    { kind: 'diagnostic', id: 'corrupt', reason: 'corrupt', parentId: 'parent', depth: 1 },
    child('invalid', 'running', 'continuable'),
  ])
  const outcome = await map(sourceSnapshot, source.deps, new AbortController().signal)
  assert.equal(outcome.kind, 'ok')
  if (outcome.kind !== 'ok') return
  assert.deepEqual(outcome.value.descendants, [
    { ...child('ok', 'running', 'continuable') },
    { kind: 'diagnostic', id: 'refused', reason: 'unavailable', parentId: 'parent', depth: 1 },
    { kind: 'diagnostic', id: 'corrupt', reason: 'corrupt', parentId: 'parent', depth: 1 },
    { kind: 'diagnostic', id: 'invalid', reason: 'unavailable', parentId: 'parent', depth: 1 },
  ])
  assert.deepEqual(source.stateCalls, ['refused', 'invalid'])
})

test('external and unclassified native identities never reach the state endpoint', async () => {
  const source = deps({ roster: { ids: [], byId: {} } })
  const outcome = await map(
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

test('currentness loss while the first held state settles stops the next child dispatch', async () => {
  let current = true
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<NativeSubagentStateResult>()
  const source = deps({
    roster: { ids: [], byId: {} },
    state: async sessionId => {
      assert.equal(sessionId, 'first')
      started.resolve()
      return await release.promise
    },
    isCurrent: () => current,
  })
  const preparing = prepareNativeSubagentActivity(
    snapshot([child('first'), child('second')]),
    source.deps,
    new AbortController().signal,
  )
  await started.promise
  current = false
  release.resolve({ ok: true, value: { running: true } })
  assert.equal(await preparing, undefined)
  assert.deepEqual(source.stateCalls, ['first'])
})

test('a relevant actual row revoked after preparation is rejected at the synchronous sink', async () => {
  const roster: MutableRoster = {
    ids: ['sibling'],
    byId: { sibling: { running: true } },
  }
  const sample = Promise.withResolvers<NativeSubagentStateResult>()
  const activityDeps: NativeSubagentActivityDeps = {
    roster: () => roster,
    parentEvidence: () => false,
    state: async () => await sample.promise,
    isCurrent: () => true,
  }
  const preparing = prepareNativeSubagentActivity(snapshot([child('sibling'), child('missing')]), activityDeps, new AbortController().signal)
  sample.resolve({ ok: true, value: { running: true } })
  const prepared = await preparing
  assert.ok(prepared !== undefined)
  roster.byId = { sibling: { running: false } }
  assert.deepEqual(settleNativeSubagentActivity(prepared, activityDeps, new AbortController().signal), { kind: 'abandoned' })
})

test('a missing child becoming an actual row after preparation beats the older passive answer', async () => {
  const roster: MutableRoster = { ids: [], byId: {} }
  const sample = Promise.withResolvers<NativeSubagentStateResult>()
  const activityDeps: NativeSubagentActivityDeps = {
    roster: () => roster,
    parentEvidence: () => false,
    state: async () => await sample.promise,
    isCurrent: () => true,
  }
  const preparing = prepareNativeSubagentActivity(snapshot([child('missing')]), activityDeps, new AbortController().signal)
  sample.resolve({ ok: true, value: { running: true } })
  const prepared = await preparing
  assert.ok(prepared !== undefined)
  roster.ids = ['missing']
  roster.byId = { missing: { running: false } }
  assert.deepEqual(settleNativeSubagentActivity(prepared, activityDeps, new AbortController().signal), { kind: 'abandoned' })
})

test('an irrelevant roster change after preparation keeps a still-valid passive sample', async () => {
  const roster: MutableRoster = {
    ids: ['running'],
    byId: { running: { running: true } },
  }
  const sample = Promise.withResolvers<NativeSubagentStateResult>()
  const activityDeps: NativeSubagentActivityDeps = {
    roster: () => roster,
    parentEvidence: () => false,
    state: async () => await sample.promise,
    isCurrent: () => true,
  }
  const preparing = prepareNativeSubagentActivity(
    snapshot([child('running', 'inactive'), child('missing')]),
    activityDeps,
    new AbortController().signal,
  )
  sample.resolve({ ok: true, value: { running: true } })
  const prepared = await preparing
  assert.ok(prepared !== undefined)
  roster.ids = ['running', 'other']
  roster.byId = { ...roster.byId, other: { running: false } }
  const outcome = settleNativeSubagentActivity(prepared, activityDeps, new AbortController().signal)
  assert.equal(outcome.kind, 'ok')
  if (outcome.kind !== 'ok') return
  assert.deepEqual(outcome.value.descendants, [
    { ...child('running'), activity: 'running' },
    { ...child('missing'), activity: 'running' },
  ])
})

test('a revoked parent presence is not restored from an older snapshot at the sink', async () => {
  const roster: MutableRoster = {
    ids: [],
    byId: { parent: { running: false } },
  }
  const sample = Promise.withResolvers<NativeSubagentStateResult>()
  const activityDeps: NativeSubagentActivityDeps = {
    roster: () => roster,
    parentEvidence: () => false,
    state: async () => await sample.promise,
    isCurrent: () => true,
  }
  const preparing = prepareNativeSubagentActivity({
    parentSessionId: 'parent',
    parentAvailable: true,
    descendants: [child('missing')],
  }, activityDeps, new AbortController().signal)
  sample.resolve({ ok: true, value: { running: true } })
  const prepared = await preparing
  assert.ok(prepared !== undefined)
  roster.byId = {}
  const outcome = settleNativeSubagentActivity(prepared, activityDeps, new AbortController().signal)
  assert.equal(outcome.kind, 'ok')
  if (outcome.kind !== 'ok') return
  assert.equal(outcome.value.parentAvailable, false)
})
