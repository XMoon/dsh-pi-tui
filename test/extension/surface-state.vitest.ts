/**
 * M2 contract gate: the surface state store and the first chrome outlets.
 * Immutable snapshots, selector-aware batched subscriptions, deterministic
 * outlet rendering from ledger contributions, and the host/chrome boundary
 * (plugins never touch components or the root layout).
 * @module @xmoon76/dsh-pi-tui/surface-state.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { SurfaceStateStore } from '../../src/extension/internal/surface-state.ts'

/** A store whose render sink records calls. */
function makeStore(): { store: SurfaceStateStore; renders: number[] } {
  const renders: number[] = []
  const store = new SurfaceStateStore({ requestRender: () => { renders.push(1) } })
  return { store, renders }
}

const flushStateNotifications = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
}

test('snapshots are immutable and deep-frozen', () => {
  const { store } = makeStore()
  store.set({ activity: { working: true, queuedCount: 2, taskCount: 0, childAgentCount: 0, todoCount: 0 } })
  const state = store.get()
  const activity = state.activity
  assert.equal(activity.working, true)
  assert.throws(() => { (activity as { working: boolean }).working = false }, TypeError)
  assert.ok(Object.isFrozen(activity))
  // P2-1: the OUTER state object is frozen too, not just its slices — the
  // public contract is "deeply frozen snapshots".
  assert.ok(Object.isFrozen(state), 'the outer SurfaceStateValues must be frozen (P2-1)')
  assert.throws(() => { (state as { surface: unknown }).surface = {} }, TypeError)
})

test('the nested display-subject snapshot is deep-frozen, content-stable and clear-aware (M3-5 PR1)', async () => {
  // The additive `session.displaySubject` is the first NESTED snapshot on the
  // Stable surface state: the "deeply frozen snapshots" contract must cover it,
  // and a content-equal republish must not churn the slice identity.
  const { store } = makeStore()
  const base = {
    workspaceRoot: '/w', cwd: '/w', planMode: false, busy: false, viewerMode: true, turns: 1, steps: 1,
  }
  const subject = () => ({
    sessionId: 'child-1', title: 'child', workspaceRoot: '/w', cwd: '/w', turns: 1, steps: 1, todoCount: 1,
  })
  store.set({ session: { ...base, displaySubject: subject() } })
  const first = store.get().session
  const nested = first.displaySubject
  assert.ok(nested !== undefined, 'the display subject must be published')
  assert.ok(Object.isFrozen(nested), 'the nested displaySubject must be frozen (deep-frozen snapshots)')
  assert.throws(() => { (nested as { todoCount: number }).todoCount = 9 }, TypeError)
  assert.equal(first.displaySubject?.todoCount, 1, 'the rejected mutation must not reach later readers')
  // A content-equal republish reuses the published nested object: the slice
  // identity stays and no notification fires.
  store.set({ session: { ...base, displaySubject: subject() } })
  assert.equal(store.get().session, first, 'a content-equal nested republish must not break the slice identity')
  // A REAL change still publishes.
  store.set({ session: { ...base, displaySubject: { ...subject(), todoCount: 2 } } })
  assert.notEqual(store.get().session, first, 'a real nested change must publish')
  assert.equal(store.get().session.displaySubject?.todoCount, 2)
  // Clearing the display subject publishes too (viewer exit).
  store.set({ session: { ...base, viewerMode: false } })
  assert.equal(store.get().session.displaySubject, undefined)

  // A DELETION-ONLY republish is a REAL change (M3-5 PR1 review R8): the
  // production snapshot encodes "fact unavailable" / "summary hidden" by
  // OMITTING the optional key, so dropping `model`/`permission`/`branch`/
  // `todoSummary` while the required facts stay identical must publish a fresh
  // frozen nested object and NOT reuse the stale one.
  const rich = {
    sessionId: 'child-1', title: 'child', workspaceRoot: '/w', cwd: '/w',
    model: 'deepseek/x', permission: 'read-only', branch: 'main',
    turns: 1, steps: 1, todoCount: 2, todoSummary: '2 active · a',
  }
  store.set({ session: { ...base, displaySubject: rich } })
  const richSlice = store.get().session
  assert.equal(richSlice.displaySubject?.todoSummary, '2 active · a')
  let notifications = 0
  await flushStateNotifications()
  store.subscribe({ select: state => state.session, notify: () => { notifications += 1 } })
  assert.equal(notifications, 1)
  store.set({
    session: {
      ...base,
      displaySubject: { sessionId: 'child-1', title: 'child', workspaceRoot: '/w', cwd: '/w', turns: 1, steps: 1, todoCount: 2 },
    },
  })
  const clearedSlice = store.get().session
  assert.notEqual(clearedSlice, richSlice, 'a deletion-only republish must publish a new slice')
  assert.equal(clearedSlice.displaySubject?.model, undefined, 'the cleared model must not survive')
  assert.equal(clearedSlice.displaySubject?.permission, undefined)
  assert.equal(clearedSlice.displaySubject?.branch, undefined)
  assert.equal(clearedSlice.displaySubject?.todoSummary, undefined, 'the hidden summary must not survive')
  assert.ok(!('todoSummary' in (clearedSlice.displaySubject ?? {})), 'the stale optional key must be gone')
  assert.ok(Object.isFrozen(clearedSlice.displaySubject))
  await flushStateNotifications()
  assert.equal(notifications, 2, 'the deletion-only change must notify its subscribers once')
})

test('selectors fire only on slice CHANGE and delivery is batched', async () => {
  const { store, renders } = makeStore()
  const seen: Array<{ working: boolean; queuedCount: number }> = []
  let count = 0
  const disposer = store.subscribe({
    select: state => state.activity,
    notify: (value) => { seen.push({ working: value.working, queuedCount: value.queuedCount }); count += 1 },
  })
  // First delivery is synchronous with the initial snapshot.
  assert.equal(count, 1)
  assert.equal(seen[0]?.working, false)
  // Two writes in one tick → ONE batched notification with the final state.
  store.set({ activity: { working: true, queuedCount: 0, taskCount: 0, childAgentCount: 0, todoCount: 0 } })
  store.set({ activity: { working: true, queuedCount: 3, taskCount: 0, childAgentCount: 0, todoCount: 0 } })
  assert.equal(count, 1, 'no notification before the microtask')
  await flushStateNotifications()
  assert.equal(count, 2, 'exactly one batched notification')
  assert.deepEqual(seen[1], { working: true, queuedCount: 3 })
  assert.equal(renders.length, 1, 'the batched change requests one render')
  store.set({ activity: { working: true, queuedCount: 3, taskCount: 0, childAgentCount: 0, todoCount: 0 } })
  store.set({ surface: { ...store.get().surface, width: 100 } })
  await flushStateNotifications()
  assert.equal(count, 2, 'equal activity and unrelated slice changes do not notify')
  assert.equal(renders.length, 1)
  disposer()
  // After dispose: no more notifications.
  store.set({ activity: { working: false, queuedCount: 0, taskCount: 0, childAgentCount: 0, todoCount: 0 } })
  await flushStateNotifications()
  assert.equal(count, 2)
})

test('a throwing initial notification is rolled back and never leaks a subscription', async () => {
  const { store, renders } = makeStore()
  let calls = 0
  assert.throws(() => store.subscribe({
    select: state => state.activity,
    notify: () => { calls += 1; throw new Error('initial listener boom') },
  }), /initial listener boom/)
  assert.equal(calls, 1)
  store.set({ activity: { working: true, queuedCount: 0, taskCount: 0, childAgentCount: 0, todoCount: 0 } })
  await flushStateNotifications()
  assert.equal(calls, 1, 'the rolled-back listener must not be notified again')
  assert.equal(renders.length, 0, 'no live subscriber changed → no render request')
})

test('a throwing subscriber in a batched delivery is isolated; later subscribers and requestRender still run', async () => {
  const { store, renders } = makeStore()
  let throwing = 0
  let after = 0
  let last: string | undefined
  store.subscribe({
    select: state => state.activity,
    notify: () => {
      throwing += 1
      if (throwing > 1) throw new Error('batched listener boom')
    },
  })
  store.subscribe({
    select: state => state.activity,
    notify: () => { after += 1 },
  })
  store.subscribe({
    select: state => state.session,
    notify: session => { last = session.workspaceRoot },
  })
  store.set({
    activity: { working: true, queuedCount: 0, taskCount: 0, childAgentCount: 0, todoCount: 0 },
    session: { ...store.get().session, workspaceRoot: '/after-throw' },
  })
  await flushStateNotifications()
  assert.equal(throwing, 2)
  assert.equal(after, 2, 'a listener after the throwing one still receives the change')
  assert.equal(last, '/after-throw', 'a listener selected on another slice still receives the change')
  assert.equal(renders.length, 1, 'the loop still requests a render after isolating the throw')
})
