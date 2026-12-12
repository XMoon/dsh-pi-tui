import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createSessionPolicyObservation } from '../../src/app/command/session-policy-observation.ts'
import type { SessionPolicyRead } from '../../src/runtime/session-policy-port.ts'

function ready(sessionId: string, effective: 'ask' | 'never' = 'never'): SessionPolicyRead {
  return { kind: 'ready', sessionId, approval: { state: 'ready', effective }, sandbox: { state: 'ready', effective: 'read-only' } }
}

function fixture() {
  let generation = {}
  let current = 's1'
  let allowed = true
  const reads: Array<{ sessionId: string; signal: AbortSignal; gate: ReturnType<typeof Promise.withResolvers<SessionPolicyRead>> }> = []
  const observation = createSessionPolicyObservation({
    read(sessionId, signal) {
      const gate = Promise.withResolvers<SessionPolicyRead>()
      reads.push({ sessionId, signal: signal!, gate })
      return gate.promise
    },
    generation: () => generation,
    isSubjectCurrent: id => id === current,
    canStartRead: () => allowed,
    diag: { debug() {}, info() {}, warn() {}, error() {}, dispose() {} },
  })
  return {
    observation, reads,
    replaceGeneration: () => { generation = {} },
    setCurrent: (id: string) => { current = id },
    allow: (value: boolean) => { allowed = value },
  }
}

test('display refresh admits exactly one read, revocation is silent to Host, and re-entry waits for the owner-commit fence', async t => {
  const { observation, reads, allow } = fixture()
  t.onTestFinished(() => observation.dispose())
  const events: string[] = []
  let committed = Promise.withResolvers<void>()
  const off = observation.subscribe(event => {
    events.push(event)
    if (event === 'committed') committed.resolve()
  })
  assert.deepEqual(observation.readSnapshot('s1'), { kind: 'checking' })
  assert.deepEqual(observation.readSnapshot('s1'), { kind: 'checking' })
  assert.equal(reads.length, 1)
  reads[0]!.gate.resolve(ready('s1', 'ask'))
  await committed.promise
  assert.deepEqual(observation.readSnapshot('s1'), { kind: 'ready', read: ready('s1', 'ask') })
  allow(false)
  observation.invalidate('s1')
  assert.deepEqual(observation.readSnapshot('s1'), { kind: 'checking' })
  assert.equal(reads.length, 1)
  allow(true)
  committed = Promise.withResolvers<void>()
  assert.deepEqual(observation.readSnapshot('s1'), { kind: 'checking' })
  assert.equal(reads.length, 2)
  reads[1]!.gate.resolve(ready('s1', 'never'))
  await committed.promise
  assert.deepEqual(observation.readSnapshot('s1'), { kind: 'ready', read: ready('s1', 'never') })
  off()
  allow(false)
  observation.invalidate()
  assert.deepEqual(observation.readSnapshot('s1'), { kind: 'checking' })
  assert.deepEqual(events, ['committed', 'invalidated', 'committed'])
})

for (const oldOutcome of ['success', 'failure'] as const) {
  test(`a superseded ${oldOutcome} cannot overwrite newer truth and releases its controller`, async t => {
    const { observation, reads } = fixture()
    t.onTestFinished(() => observation.dispose())
    const first = observation.refresh('s1')
    const second = observation.refresh('s1')
    reads[1]!.gate.resolve(ready('s1', 'ask'))
    const expected = { kind: 'ready', read: ready('s1', 'ask') }
    assert.deepEqual(await second, expected)
    if (oldOutcome === 'success') reads[0]!.gate.resolve(ready('s1', 'never'))
    else reads[0]!.gate.reject(new Error('old Host failure'))
    assert.deepEqual(await first, expected)
    assert.deepEqual(observation.readSnapshot('s1'), expected)
    observation.dispose()
    assert.equal(reads[0]!.signal.aborted, false)
    assert.equal(reads[1]!.signal.aborted, false)
  })
}

for (const replaced of ['generation', 'subject'] as const) {
  test(`a ${replaced} change during a read revokes the old answer; fresh current subject can recover`, async t => {
    const h = fixture()
    t.onTestFinished(() => h.observation.dispose())
    const pending = h.observation.refresh('s1')
    if (replaced === 'generation') h.replaceGeneration()
    else h.setCurrent('s2')
    h.reads[0]!.gate.resolve(ready('s1'))
    assert.deepEqual(await pending, { kind: 'unavailable', reason: 'session-not-live' })
    const id = replaced === 'generation' ? 's1' : 's2'
    h.observation.invalidate()
    const current = h.observation.refresh(id)
    h.reads[1]!.gate.resolve(ready(id, 'ask'))
    assert.deepEqual(await current, { kind: 'ready', read: ready(id, 'ask') })
    if (id !== 's1') {
      h.allow(false)
      assert.deepEqual(h.observation.readSnapshot('s1'), { kind: 'checking' })
    }
  })
}

test('live read failure is explicit; disposal aborts an owned pending read and prevents late publication', async () => {
  const { observation, reads } = fixture()
  const events: string[] = []
  observation.subscribe(event => events.push(event))
  const failed = observation.refresh('s1')
  reads[0]!.gate.reject(new Error('boom'))
  assert.deepEqual(await failed, { kind: 'failed', reason: 'boom' })
  observation.invalidate()
  const pending = observation.refresh('s1')
  observation.dispose()
  observation.dispose()
  assert.equal(reads[0]!.signal.aborted, false)
  assert.equal(reads[1]!.signal.aborted, true)
  reads[1]!.gate.resolve(ready('s1'))
  assert.deepEqual(await pending, { kind: 'checking' })
  assert.deepEqual(await observation.refresh('s1'), { kind: 'checking' })
  assert.equal(reads.length, 2)
  assert.deepEqual(events, ['committed', 'invalidated'])
})
