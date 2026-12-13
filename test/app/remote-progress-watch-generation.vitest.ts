/**
 * H1 F3: the official Connection-generation lifecycle of the Remote
 * terminal-progress watch. These are the three transitions the Reviewer
 * required, driven deterministically through the official generation channel:
 *
 * - valid -> `undefined`: release immediately, stop the watch, start nothing;
 * - `undefined` -> new valid: start exactly ONE watch (requalification comes
 *   only from its opening Host snapshot);
 * - first arm already `undefined`: keep the official listener and create the
 *   first watch on the next generation.
 *
 * @module @xmoon76/dsh-pi-tui/remote-progress-watch-generation.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  armRemoteProgressWatchGeneration,
  type RemoteProgressWatchGenerationDeps,
} from '../../src/app/bootstrap/remote-progress-watch.ts'

interface Harness {
  readonly deps: RemoteProgressWatchGenerationDeps
  readonly events: unknown[]
  setGeneration(value: unknown): void
  notify(): void
  setOwnerGeneration(value: number): void
  setSession(value: string | undefined): void
  setCleanedUp(value: boolean): void
  readonly unsubscribed: () => number
}

function harness(initial: { generation: unknown; ownerGeneration?: number }): Harness {
  let generation = initial.generation
  let ownerGeneration = initial.ownerGeneration ?? 1
  let currentSession: string | undefined = 's1'
  let cleanedUp = false
  let unsubscribed = 0
  const listeners = new Set<() => void>()
  const events: unknown[] = []
  return {
    deps: {
      isCleanedUp: () => cleanedUp,
      currentSessionId: () => currentSession,
      ownerGeneration: () => ownerGeneration,
      sessionId: 's1',
      ownerGenerationAtInit: 1,
      connectionGeneration: () => generation,
      subscribeConnectionGeneration: listener => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
          unsubscribed += 1
        }
      },
      revokeQualification: () => { events.push('revoke') },
      failClosedPresentation: () => { events.push('fail-closed') },
      disposeWatch: () => { events.push('dispose-watch') },
      startWatch: value => { events.push(['start', value]) },
    },
    events,
    setGeneration: value => { generation = value },
    notify: () => { for (const listener of [...listeners]) listener() },
    setOwnerGeneration: value => { ownerGeneration = value },
    setSession: value => { currentSession = value },
    setCleanedUp: value => { cleanedUp = value },
    unsubscribed: () => unsubscribed,
  }
}

test('generation loss and recovery replace one watch with ordered release and fail-closed', () => {
  const first = { id: 1 }
  const second = { id: 2 }
  const third = { id: 3 }
  const h = harness({ generation: first })
  const lifecycle = armRemoteProgressWatchGeneration(h.deps)
  lifecycle.observeCurrent()
  assert.deepEqual(h.events, [['start', first]])
  h.setGeneration(undefined)
  h.notify()
  h.notify()
  const release = ['revoke', 'fail-closed', 'dispose-watch']
  assert.deepEqual(h.events, [['start', first], ...release])
  h.setGeneration(second)
  h.notify()
  h.notify()
  assert.deepEqual(h.events, [['start', first], ...release, ...release, ['start', second]])
  h.setGeneration(third)
  h.notify()
  assert.deepEqual(h.events, [['start', first], ...release, ...release, ['start', second], ...release, ['start', third]])
  lifecycle.dispose()
  lifecycle.dispose()
  assert.equal(h.unsubscribed(), 1)
  h.setGeneration(first)
  h.notify()
  assert.deepEqual(h.events.at(-1), ['start', third])
})

test('an initial outage keeps the subscription until the first recovered generation', () => {
  const h = harness({ generation: undefined })
  const lifecycle = armRemoteProgressWatchGeneration(h.deps)
  lifecycle.observeCurrent()
  h.notify()
  assert.deepEqual(h.events, [])
  assert.equal(h.unsubscribed(), 0)
  const recovered = { id: 2 }
  h.setGeneration(recovered)
  h.notify()
  h.notify()
  assert.deepEqual(h.events, ['revoke', 'fail-closed', 'dispose-watch', ['start', recovered]])
  lifecycle.dispose()
  assert.equal(h.unsubscribed(), 1)
})

for (const retire of ['owner generation', 'different session', 'cleanup'] as const) {
  test(`a retired owner (${retire}) cannot affect the Pane or watch`, () => {
    const first = { id: 1 }
    const h = harness({ generation: first })
    const lifecycle = armRemoteProgressWatchGeneration(h.deps)
    lifecycle.observeCurrent()
    if (retire === 'owner generation') h.setOwnerGeneration(2)
    else if (retire === 'different session') h.setSession('s2')
    else h.setCleanedUp(true)
    h.setGeneration({ id: 2 })
    h.notify()
    assert.deepEqual(h.events, [['start', first]])
    lifecycle.dispose()
    assert.equal(h.unsubscribed(), 1)
  })
}
