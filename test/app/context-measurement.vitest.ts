import assert from 'node:assert/strict'
import { test } from 'vitest'
import { ContextMeasurementCoordinator } from '../../src/domain/status/context-measurement.ts'
import { contextRefreshKind } from '../../src/index.ts'
import { ownerSource } from '../support/owner-modules.ts'

// The actual StatusRuntime integration is covered by status-display-subject;
// these cases retain the coordinator's independent cache/result contract.
test('a zero measurement is fresh, but a clean-cache read is only last-known', () => {
  const coordinator = new ContextMeasurementCoordinator()
  let reads = 0
  const read = () => { reads += 1; return 0 }
  coordinator.bind('a')
  assert.deepEqual(coordinator.measureResult('a', read), { value: 0, observation: 'fresh' })
  coordinator.bind('a')
  assert.deepEqual(coordinator.measureResult('a', read), { value: 0, observation: 'last-known' })
  assert.equal(reads, 1)
  coordinator.markDirty()
  assert.deepEqual(coordinator.measureResult('a', read), { value: 0, observation: 'fresh' })
  assert.equal(reads, 2)
})

test('unavailable and throwing readers preserve last-good and allow a retry through either API', () => {
  const coordinator = new ContextMeasurementCoordinator()
  const unavailable = () => undefined
  const throwing = () => { throw new Error('backend unavailable') }
  coordinator.bind('a')
  assert.deepEqual(coordinator.measureResult('a', unavailable), { value: undefined, observation: 'unavailable' })
  assert.deepEqual(coordinator.measureResult('a', throwing), { value: undefined, observation: 'unavailable' })
  assert.equal(coordinator.isDirty(), true)
  assert.equal(coordinator.measure('a', () => 70), 70)
  assert.equal(coordinator.isDirty(), false)
  coordinator.markDirty()
  assert.deepEqual(coordinator.measureResult('a', unavailable), { value: 70, observation: 'last-known' })
  assert.equal(coordinator.measure('a', throwing), 70)
  assert.equal(coordinator.isDirty(), true)
  assert.deepEqual(coordinator.measureResult('a', () => 80), { value: 80, observation: 'fresh' })
  assert.equal(coordinator.isDirty(), false)
})

test('foreign and unbound sessions cannot read or measure a previous Session value', () => {
  const coordinator = new ContextMeasurementCoordinator()
  coordinator.bind('a')
  coordinator.measure('a', () => 50)
  coordinator.bind('b')
  assert.equal(coordinator.valueFor('a'), undefined)
  assert.equal(coordinator.valueFor('b'), undefined)
  // The readers swallow errors; count invocations separately from their outcome.
  let reads = 0
  const read = () => { reads += 1; return 10 }
  assert.deepEqual(coordinator.measureResult('a', read), { value: undefined, observation: 'unavailable' })
  assert.equal(coordinator.measure('a', read), undefined)
  assert.equal(reads, 0)
  assert.deepEqual(coordinator.measureResult('b', read), { value: 10, observation: 'fresh' })
  coordinator.bind(undefined)
  assert.equal(coordinator.valueFor('b'), undefined)
  assert.deepEqual(coordinator.measureResult('b', read), { value: undefined, observation: 'unavailable' })
  assert.equal(coordinator.measure('b', read), undefined)
  assert.equal(reads, 1)
})

test('contextRefreshKind distinguishes measurement boundaries from cheap refreshes', () => {
  for (const event of ['step/start', 'turn/end', 'compaction/end']) {
    assert.equal(contextRefreshKind(event), 'measure', event)
  }
  for (const event of [
    'turn/start', 'user/message', 'assistant/chunk', 'assistant/message',
    'tool/call', 'tool/result', 'subagent/start', 'subagent/end', 'agent/status',
    'session/end-seed', 'compaction/start', 'llm/retry', 'command/run',
  ]) {
    assert.equal(contextRefreshKind(event), 'cheap', event)
  }
})

test('the application owners do not acquire the Direct tokenMeter service', () => {
  // Retain only the independent forbidden-service-read boundary, not the
  // names, textual placement or implementation of StatusRuntime functions.
  const source = ownerSource().replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ')
  assert.ok(!source.includes("ctx.get('tokenMeter')"))
})
