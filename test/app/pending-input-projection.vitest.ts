import assert from 'node:assert/strict'
import { test } from 'vitest'
import { DirectPendingInputReader } from '../../src/runtime/direct/pending-input-reader-direct.ts'
import { RemotePendingInputReader, type RemotePendingSessionFace, type RemotePendingSessionsSource } from '../../src/runtime/remote/pending-input-reader-remote.ts'
import { createObservableGenerationHarness } from '../support/remote-generation.ts'

const text = (value: string) => [{ type: 'text', text: value }]
function face(options: { running?: boolean; inbox?: unknown; onRead?: () => void }): RemotePendingSessionFace {
  return {
    getSnapshot: () => ({ running: options.running ?? false }),
    projections: {
      faceOf: key => {
        assert.equal(key, 'inbox')
        return { getSnapshot: () => { options.onRead?.(); return options.inbox } }
      },
    },
  }
}
function source(session: RemotePendingSessionFace): RemotePendingSessionsSource {
  return { binding: id => id === 'session-a' ? { session } : undefined }
}

test('both readers preserve official placement, order and user correlation independently of activity', () => {
  const nextTurn = [
    { id: 'q-user', content: text('A'), source: { kind: 'user', rpcId: 'req-1' } },
    { id: 'q-plugin', content: text('B'), source: { kind: 'plugin', rpcId: 'not-user' } },
    { id: 'q-empty', content: text('C'), source: { kind: 'user', rpcId: '' } },
  ]
  const nextStep = [
    { id: 's-user', content: text('D'), source: { kind: 'user', rpcId: 'req-2' } },
    { id: 's-missing', content: text('E'), source: { kind: 'user' } },
    { id: 's-invalid', content: text('F'), source: { kind: 'user', rpcId: 42 } },
    { id: 'c-plugin', content: text('G'), source: { kind: 'plugin' } },
    { id: 'c-model', content: text('H'), source: { kind: 'model' } },
    { id: 'c-tool', content: text('I'), source: { kind: 'tool' } },
    { id: 'c-unknown', content: text('J') },
  ]
  const items = [
    { id: 'q-user', placement: 'queued', content: text('A'), rpcId: 'req-1' },
    { id: 'q-plugin', placement: 'queued', content: text('B') },
    { id: 'q-empty', placement: 'queued', content: text('C'), rpcId: '' },
    { id: 's-user', placement: 'steering', content: text('D'), rpcId: 'req-2' },
    { id: 's-missing', placement: 'steering', content: text('E') },
    { id: 's-invalid', placement: 'steering', content: text('F') },
    { id: 'c-plugin', placement: 'context', content: text('G') },
    { id: 'c-model', placement: 'context', content: text('H') },
    { id: 'c-tool', placement: 'context', content: text('I') },
    { id: 'c-unknown', placement: 'context', content: text('J') },
  ]
  for (const running of [true, false]) {
    const generation = createObservableGenerationHarness()
    const direct = new DirectPendingInputReader(id => id === 'session-a' ? {
      session: { id }, status: running ? 'running' : 'idle', inbox: { nextTurn, nextStep },
    } : undefined)
    const remote = new RemotePendingInputReader(source(face({
      running, inbox: { 'next-turn': nextTurn, 'next-step': nextStep },
    })), generation.source)
    for (const reader of [direct, remote]) {
      assert.deepEqual(reader.snapshot('session-a'), { running, items })
      assert.equal(reader.snapshot('missing'), undefined)
    }
  }
})

test('Remote snapshots detach and freeze Client-owned nested content', () => {
  const generation = createObservableGenerationHarness()
  const content = text('original')
  const reader = new RemotePendingInputReader(source(face({
    inbox: { 'next-turn': [{ id: 'q-1', content, source: { kind: 'user' } }], 'next-step': [] },
  })), generation.source)
  const snapshot = reader.snapshot('session-a')
  assert.ok(snapshot)
  assert.deepEqual(snapshot.items[0]?.content, text('original'))
  assert.ok(Object.isFrozen(snapshot.items[0]?.content))
  assert.ok(Object.isFrozen(snapshot.items[0]?.content[0]))
  content[0]!.text = 'changed'
  assert.deepEqual(snapshot.items[0]?.content, text('original'))
  assert.deepEqual(reader.snapshot('session-a')?.items[0]?.content, text('changed'))
})

test('Remote absence of a projection baseline is empty, not an unavailable Session', () => {
  const generation = createObservableGenerationHarness()
  for (const inbox of [undefined, { 'next-turn': [], 'next-step': [] }]) {
    const reader = new RemotePendingInputReader(source(face({ inbox })), generation.source)
    assert.deepEqual(reader.snapshot('session-a'), { running: false, items: [] })
  }
})

test('Remote disconnect and replacement generation refuse stale snapshots, then allow a fresh read', () => {
  const generation = createObservableGenerationHarness()
  let reads = 0
  let replace = false
  const session = face({
    running: true,
    inbox: { 'next-turn': [{ id: 'q-1', content: text('A'), source: { kind: 'user' } }], 'next-step': [] },
    onRead: () => { reads += 1; if (replace) generation.set({ id: 2 }) },
  })
  const reader = new RemotePendingInputReader(source(session), generation.source)
  generation.set(undefined)
  assert.equal(reader.snapshot('session-a'), undefined)
  assert.equal(reads, 0, 'a disconnected reader does not borrow the old face')
  generation.set({ id: 1 })
  replace = true
  assert.equal(reader.snapshot('session-a'), undefined)
  assert.equal(reads, 1, 'the actual read raced a generation replacement')
  replace = false
  assert.deepEqual(reader.snapshot('session-a'), {
    running: true, items: [{ id: 'q-1', placement: 'queued', content: text('A') }],
  })
  assert.equal(reads, 2)
})

test('Remote present but malformed inbox values fail instead of hiding durable input', () => {
  const generation = createObservableGenerationHarness()
  for (const inbox of [
    null, [], 42,
    { 'next-turn': 'not-an-array', 'next-step': [] },
    { 'next-turn': [], 'next-step': { nope: true } },
    { 'next-turn': [] }, { 'next-step': [] },
  ]) {
    const reader = new RemotePendingInputReader(source(face({ inbox })), generation.source)
    assert.throws(() => reader.snapshot('session-a'), /inbox projection is malformed/u, JSON.stringify(inbox))
  }
})

test('Remote malformed rows fail instead of silently dropping a durable occurrence', () => {
  const generation = createObservableGenerationHarness()
  for (const row of [null, { id: '', content: text('x') }, { id: 'q-1', content: 'not-an-array' }, { content: text('x') }]) {
    const reader = new RemotePendingInputReader(source(face({
      inbox: { 'next-turn': [row], 'next-step': [] },
    })), generation.source)
    assert.throws(() => reader.snapshot('session-a'), /inbox projection is malformed/u, JSON.stringify(row))
  }
})
