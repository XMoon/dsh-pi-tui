import assert from 'node:assert/strict'
import { test } from 'vitest'
import type {
  SessionAssistantSettlementEntry,
  SessionEventChange,
  SessionEventLikeEntry,
  SessionEventWindow,
} from '@deepseek-ai/dsh-api-session-controller/client'
import {
  nativeSessionProjectionsOf,
  projectNativeSessionWindow,
} from '../../src/app/remote-process/native-client-window.ts'

function event(seq: number, label = `event-${String(seq)}`): SessionEventLikeEntry {
  return {
    type: 'event',
    event: {
      type: 'test/event',
      seq,
      time: seq,
      data: { label },
    },
  } as unknown as SessionEventLikeEntry
}

function source(
  entries: readonly SessionEventLikeEntry[],
  revision: number,
  change: SessionEventChange,
  onRead: () => void = () => {},
): SessionEventWindow {
  return {
    get entries() {
      onRead()
      return entries
    },
    hasMore: false,
    revision,
    change,
  }
}

const projectionValues = [
  'Native title',
  { active: true, pending: false },
  { uncachedInputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
  { pressureTokens: 10, projectedTokens: 20, contextWindow: 1000 },
  { active: [{ callId: 'call-1', questions: [{ id: 'q1', question: 'continue?' }], state: 'continued' }], settled: [] },
  { 'next-turn': [{ text: 'queued' }], 'next-step': [] },
] as const

test('a first cut validates once and publishes one serializable baseline', () => {
  const entries = [event(1), event(2), event(3)]
  let reads = 0
  const projected = projectNativeSessionWindow(source(entries, 4, { kind: 'replace', entries }, () => { reads += 1 }), undefined)
  assert.deepEqual(projected.window.change, { kind: 'baseline' })
  assert.deepEqual(JSON.parse(JSON.stringify(projected.window.entries)), projected.window.entries)
  assert.strictEqual(projected.window.entries, projected.window.entries)
  assert.equal(reads, 1)
})

test('adjacent append and settle deltas map only their actual entries until the consumer reads the full cut', () => {
  const initial = [event(1), event(2)]
  const first = projectNativeSessionWindow(source(initial, 2, { kind: 'replace', entries: initial }), undefined)
  let fullReads = 0
  const appendEntry = event(3)
  const second = projectNativeSessionWindow(source([...initial, appendEntry], 3, { kind: 'append', entries: [appendEntry] }, () => { fullReads += 1 }), first)
  assert.deepEqual(second.window.change, {
    kind: 'append',
    entries: [{ type: 'event', event: { type: 'test/event', seq: 3, time: 3, data: { label: 'event-3' } } }],
  })
  assert.equal(fullReads, 0)

  const settlement = {
    type: 'event',
    event: { type: 'assistant/message', seq: 4, time: 4, data: { message: { content: [] } } },
  } as unknown as SessionAssistantSettlementEntry
  const third = projectNativeSessionWindow(source([...initial, appendEntry, settlement], 4, {
    kind: 'settle-assistant',
    attemptId: 'attempt-1' as never,
    entry: settlement,
  }, () => { fullReads += 1 }), second)
  assert.equal(third.window.change.kind, 'settle-assistant')
  assert.equal(third.window.change.kind === 'settle-assistant' ? third.window.change.entry?.event.seq : undefined, 4)
  assert.equal(fullReads, 0)

  const all = third.window.entries
  assert.deepEqual(all.map(entry => entry.type === 'event' ? entry.event.seq : entry.event.seq), [1, 2, 3, 4])
  assert.equal(fullReads, 1)
  assert.strictEqual(third.window.entries, all)
  assert.equal(fullReads, 1)
})

test('a same-source publication is visible state and reuses the lazy cut at the same revision', () => {
  const initial = [event(1), event(2)]
  const first = projectNativeSessionWindow(source(initial, 2, { kind: 'replace', entries: initial }), undefined)
  let reads = 0
  const appended = event(3)
  const second = projectNativeSessionWindow(source([...initial, appended], 3, { kind: 'append', entries: [appended] }, () => { reads += 1 }), first)
  const stateOnly = projectNativeSessionWindow(second.source, second)
  const stateOnlyAgain = projectNativeSessionWindow(second.source, stateOnly)
  assert.deepEqual(stateOnlyAgain.window.change, { kind: 'state' })
  assert.equal(stateOnlyAgain.window.revision, 3)
  assert.equal(reads, 0)

  const entries = stateOnlyAgain.window.entries
  assert.equal(reads, 1)
  assert.strictEqual(stateOnlyAgain.window.entries, entries)
  assert.strictEqual(stateOnly.window.entries, entries)
  assert.strictEqual(second.window.entries, entries)
  assert.equal(reads, 1)

  const priorEntries = stateOnlyAgain.window.entries
  const later = projectNativeSessionWindow(source([...initial, appended, event(4)], 4, { kind: 'append', entries: [event(4)] }), stateOnlyAgain)
  assert.equal(later.window.revision, 4)
  assert.equal(later.window.change.kind, 'append')
  assert.deepEqual(priorEntries.map(entry => entry.type === 'event' ? entry.event.seq : entry.event.seq), [1, 2, 3])
})

test('settle without a durable entry keeps its discriminator without reading the full window', () => {
  const initial = [event(1)]
  const first = projectNativeSessionWindow(source(initial, 1, { kind: 'replace', entries: initial }), undefined)
  let reads = 0
  const second = projectNativeSessionWindow(source(initial, 2, {
    kind: 'settle-assistant',
    attemptId: 'attempt-2' as never,
  }, () => { reads += 1 }), first)
  assert.deepEqual(second.window.change, { kind: 'settle-assistant', attemptId: 'attempt-2' })
  assert.equal(reads, 0)
})

test('a gap, prepend, replace, or same-revision different cut is a complete baseline', () => {
  const initial = [event(1), event(2)]
  const first = projectNativeSessionWindow(source(initial, 2, { kind: 'replace', entries: initial }), undefined)
  const cases: ReadonlyArray<readonly [SessionEventWindow, typeof first]> = [
    [source(initial, 4, { kind: 'append', entries: [event(4)] }), first],
    [source(initial, 3, { kind: 'prepend', entries: [event(0)] }), first],
    [source(initial, 3, { kind: 'replace', entries: initial }), first],
    [source(initial, 2, { kind: 'replace', entries: initial }), first],
  ]
  for (const [cut, previous] of cases) {
    const projected = projectNativeSessionWindow(cut, previous)
    assert.deepEqual(projected.window.change, { kind: 'baseline' })
    assert.deepEqual(projected.window.entries.map(entry => entry.type === 'event' ? entry.event.seq : entry.event.seq),
      cut.entries.map(entry => entry.event.seq))
    assert.strictEqual(projected.window.entries, projected.window.entries)
  }
})

test('an invalid actual delta fails eagerly instead of hiding behind lazy full materialization', () => {
  const initial = [event(1)]
  const first = projectNativeSessionWindow(source(initial, 1, { kind: 'replace', entries: initial }), undefined)
  const invalid = event(2)
  ;(invalid.event.data as { label?: unknown }).label = undefined
  assert.throws(() => projectNativeSessionWindow(source(initial, 2, { kind: 'append', entries: [invalid] }), first), /expected JSON data/u)
})

test('projection values are current only for a ready read or an open idle Session', () => {
  const current = nativeSessionProjectionsOf('open', { state: 'idle', error: null, values: projectionValues })
  assert.equal(current.state, 'current')
  assert.deepEqual(current, {
    state: 'current',
    title: 'Native title',
    plan: { active: true, pending: false },
    tokenUsage: { uncachedInputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
    contextPressure: { pressureTokens: 10, projectedTokens: 20, contextWindow: 1000 },
    userQuestions: {
      active: [{ callId: 'call-1', questions: [{ id: 'q1', question: 'continue?' }], state: 'continued' }],
      settled: [],
    },
    inbox: { 'next-turn': [{ text: 'queued' }], 'next-step': [] },
  })

  const ready = nativeSessionProjectionsOf('cold', { state: 'ready', error: null, values: ['Cold title'] })
  assert.deepEqual(ready, { state: 'current', title: 'Cold title' })

  const nonCurrent = [
    ['cold', 'idle'],
    ['open', 'loading'],
    ['open', 'migration-required'],
  ] as const
  for (const [openState, rawState] of nonCurrent) {
    const unavailable = nativeSessionProjectionsOf(openState, { state: rawState, error: null, values: projectionValues })
    assert.deepEqual(unavailable, { state: 'unavailable', reason: rawState })
  }

  const failure = { code: 'gateway/internal', message: 'controlled terminal stream failure' }
  const errored = nativeSessionProjectionsOf('open', { state: 'error', error: failure, values: projectionValues })
  assert.deepEqual(errored, { state: 'unavailable', reason: 'error', error: failure })
})

test('current projection values keep their actual presence and null semantics', () => {
  const sparse = nativeSessionProjectionsOf('open', { state: 'idle', error: null, values: [null] })
  assert.deepEqual(sparse, { state: 'current', title: null })
  assert.deepEqual(nativeSessionProjectionsOf('open', { state: 'idle', error: null, values: [] }), { state: 'current' })
})
