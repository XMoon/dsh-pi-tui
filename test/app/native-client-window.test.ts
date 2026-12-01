import assert from 'node:assert/strict'
import test from 'node:test'
import type {
  SessionAssistantSettlementEntry,
  SessionEventChange,
  SessionEventLikeEntry,
  SessionEventWindow,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { projectNativeSessionWindow } from '../../src/app/remote-process/native-client-window.ts'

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

test('a first cut validates once and shares one serializable full array with replace', () => {
  const entries = [event(1), event(2), event(3)]
  let reads = 0
  const projected = projectNativeSessionWindow(source(entries, 4, { kind: 'replace', entries }, () => { reads += 1 }), undefined, true)
  assert.equal(projected.reconcileRequired, true)
  assert.equal(projected.window.change.kind, 'replace')
  assert.strictEqual(projected.window.entries, projected.window.change.kind === 'replace' ? projected.window.change.entries : undefined)
  assert.deepEqual(JSON.parse(JSON.stringify(projected.window.entries)), projected.window.entries)
  assert.strictEqual(projected.window.entries, projected.window.entries)
  assert.equal(reads, 1)
})

test('adjacent append and settle deltas map only their actual entries until the consumer reads the full cut', () => {
  const initial = [event(1), event(2)]
  const first = projectNativeSessionWindow(source(initial, 2, { kind: 'replace', entries: initial }), undefined, true)
  let fullReads = 0
  const appendEntry = event(3)
  const second = projectNativeSessionWindow(source([...initial, appendEntry], 3, { kind: 'append', entries: [appendEntry] }, () => { fullReads += 1 }), first, true)
  assert.equal(second.reconcileRequired, false)
  assert.deepEqual(second.window.change, { kind: 'append', entries: [{ type: 'event', event: { type: 'test/event', seq: 3, time: 3, data: { label: 'event-3' } } }] })
  assert.equal(fullReads, 0)

  const settlement = {
    type: 'event',
    event: { type: 'assistant/message', seq: 4, time: 4, data: { message: { content: [] } } },
  } as unknown as SessionAssistantSettlementEntry
  const third = projectNativeSessionWindow(source([...initial, appendEntry, settlement], 4, {
    kind: 'settle-assistant',
    attemptId: 'attempt-1' as never,
    entry: settlement,
  }, () => { fullReads += 1 }), second, true)
  assert.equal(third.reconcileRequired, false)
  assert.equal(third.window.change.kind, 'settle-assistant')
  assert.equal(third.window.change.kind === 'settle-assistant' ? third.window.change.entry?.event.seq : undefined, 4)
  assert.equal(fullReads, 0)

  const all = third.window.entries
  assert.deepEqual(all.map(entry => entry.type === 'event' ? entry.event.seq : entry.event.seq), [1, 2, 3, 4])
  assert.equal(fullReads, 1)
  assert.strictEqual(third.window.entries, all)
  assert.equal(fullReads, 1)
})

test('state-only publication reuses the lazy cut and emits an empty append at the same revision', () => {
  const initial = [event(1), event(2)]
  const first = projectNativeSessionWindow(source(initial, 2, { kind: 'replace', entries: initial }), undefined, true)
  let reads = 0
  const appended = event(3)
  const second = projectNativeSessionWindow(source([...initial, appended], 3, { kind: 'append', entries: [appended] }, () => { reads += 1 }), first, true)
  const stateOnly = projectNativeSessionWindow(second.source, second, true)
  const stateOnlyAgain = projectNativeSessionWindow(second.source, stateOnly, true)
  assert.equal(stateOnly.reconcileRequired, false)
  assert.equal(stateOnlyAgain.reconcileRequired, false)
  assert.deepEqual(stateOnlyAgain.window.change, { kind: 'append', entries: [] })
  assert.equal(stateOnlyAgain.window.revision, 3)
  assert.equal(reads, 0)

  const entries = stateOnlyAgain.window.entries
  assert.equal(reads, 1)
  assert.strictEqual(stateOnlyAgain.window.entries, entries)
  assert.strictEqual(stateOnly.window.entries, entries)
  assert.strictEqual(second.window.entries, entries)
  assert.equal(reads, 1)

  const later = projectNativeSessionWindow(source([...initial, appended, event(4)], 4, { kind: 'append', entries: [event(4)] }), stateOnlyAgain, true)
  assert.deepEqual(entries.map(entry => entry.type === 'event' ? entry.event.seq : entry.event.seq), [1, 2, 3])
  assert.equal(later.window.revision, 4)
})

test('settle without a durable entry keeps its discriminator without reading the full window', () => {
  const initial = [event(1)]
  const first = projectNativeSessionWindow(source(initial, 1, { kind: 'replace', entries: initial }), undefined, true)
  let reads = 0
  const second = projectNativeSessionWindow(source(initial, 2, {
    kind: 'settle-assistant',
    attemptId: 'attempt-2' as never,
  }, () => { reads += 1 }), first, true)
  assert.deepEqual(second.window.change, { kind: 'settle-assistant', attemptId: 'attempt-2' })
  assert.equal(second.reconcileRequired, false)
  assert.equal(reads, 0)
})

test('a gap, prepend, replacement, or same-revision different cut reconciles with a complete projection', () => {
  const initial = [event(1), event(2)]
  const first = projectNativeSessionWindow(source(initial, 2, { kind: 'replace', entries: initial }), undefined, true)
  const cases: Array<{ readonly source: SessionEventWindow; readonly previous: typeof first }> = [
    { source: source(initial, 4, { kind: 'append', entries: [event(4)] }), previous: first },
    { source: source(initial, 3, { kind: 'prepend', entries: [event(0)] }), previous: first },
    { source: source(initial, 3, { kind: 'replace', entries: initial }), previous: first },
    { source: source(initial, 2, { kind: 'replace', entries: initial }), previous: first },
  ]
  for (const item of cases) {
    const projected = projectNativeSessionWindow(item.source, item.previous, true)
    assert.equal(projected.reconcileRequired, true)
    assert.equal(projected.window.change.kind, 'replace')
    assert.strictEqual(projected.window.entries, projected.window.change.kind === 'replace' ? projected.window.change.entries : undefined)
  }
  const rolled = projectNativeSessionWindow(source(initial, 3, { kind: 'append', entries: [event(3)] }), first, false)
  assert.equal(rolled.reconcileRequired, true)
  assert.equal(rolled.window.change.kind, 'replace')
})

test('an invalid actual delta fails eagerly instead of hiding behind lazy full materialization', () => {
  const initial = [event(1)]
  const first = projectNativeSessionWindow(source(initial, 1, { kind: 'replace', entries: initial }), undefined, true)
  const invalid = event(2)
  ;(invalid.event.data as { label?: unknown }).label = undefined
  assert.throws(() => projectNativeSessionWindow(source(initial, 2, { kind: 'append', entries: [invalid] }), first, true), /expected JSON data/u)
})
