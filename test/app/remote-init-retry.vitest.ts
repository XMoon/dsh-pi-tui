/**
 * S3-R0: the official-signal re-init of a Remote live surface whose cold hydrate
 * could not commit. Behavior-level witnesses for the production helper the
 * composition root arms (the transport-absent branch that a source lock alone
 * could not prove).
 *
 * @module @xmoon76/dsh-pi-tui/remote-init-retry.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { armRemoteInitRetry, type RemoteInitRetryDeps } from '../../src/app/bootstrap/remote-init-retry.ts'

interface Harness {
  readonly deps: RemoteInitRetryDeps
  readonly runs: number[]
  readonly listenerCount: () => number
  setConnectionGeneration(value: unknown): void
  setOwnerGeneration(value: number): void
  setCurrentSession(value: string | undefined): void
  setCleanedUp(value: boolean): void
  /** Deliver one official generation notification. */
  notify(): void
  /** Run the detached task(s) the helper scheduled. */
  flushDetached(): Promise<void>
}

function harness(initial: {
  readonly sessionId: string
  readonly ownerGeneration: number
  readonly connectionGeneration: unknown
}): Harness {
  let connectionGeneration = initial.connectionGeneration
  let ownerGeneration = initial.ownerGeneration
  let currentSession: string | undefined = initial.sessionId
  let cleanedUp = false
  const listeners = new Set<() => void>()
  const runs: number[] = []
  const detached: Array<() => Promise<void>> = []
  const deps: RemoteInitRetryDeps = {
    isCleanedUp: () => cleanedUp,
    currentSessionId: () => currentSession,
    ownerGeneration: () => ownerGeneration,
    connectionGeneration: () => connectionGeneration,
    subscribeConnectionGeneration: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    runInit: async () => { runs.push(ownerGeneration) },
    runDetached: (_name, run) => { detached.push(run) },
  }
  return {
    deps,
    runs,
    listenerCount: () => listeners.size,
    setConnectionGeneration: value => { connectionGeneration = value },
    setOwnerGeneration: value => { ownerGeneration = value },
    setCurrentSession: value => { currentSession = value },
    setCleanedUp: value => { cleanedUp = value },
    notify: () => { for (const listener of [...listeners]) listener() },
    flushDetached: async () => {
      const queued = detached.splice(0, detached.length)
      for (const run of queued) await run()
    },
  }
}

test('an armed retry waits for a usable generation and retires before running exactly once', async () => {
  const h = harness({ sessionId: 's1', ownerGeneration: 1, connectionGeneration: undefined })
  const armed = armRemoteInitRetry(h.deps, 's1', 1)
  assert.ok(armed !== undefined)
  h.notify()
  h.notify()
  await h.flushDetached()
  assert.deepEqual(h.runs, [])
  assert.equal(h.listenerCount(), 1)
  h.setConnectionGeneration({ id: 2 })
  h.notify()
  assert.equal(h.listenerCount(), 0)
  await h.flushDetached()
  h.notify()
  await h.flushDetached()
  assert.deepEqual(h.runs, [1])
  armed.dispose()
  assert.equal(h.listenerCount(), 0)
})

for (const move of ['before signal', 'before detached task'] as const) {
  test(`a same-id owner commit ${move} supersedes the failed attempt`, async () => {
    const h = harness({ sessionId: 's1', ownerGeneration: 1, connectionGeneration: undefined })
    armRemoteInitRetry(h.deps, 's1', 1)
    if (move === 'before signal') h.setOwnerGeneration(2)
    h.setConnectionGeneration({ id: 2 })
    h.notify()
    if (move === 'before detached task') h.setOwnerGeneration(2)
    await h.flushDetached()
    assert.deepEqual(h.runs, [])
    assert.equal(h.listenerCount(), 0)
  })
}

for (const retire of ['different session', 'cleanup', 'dispose'] as const) {
  test(`a retired attempt (${retire}) never re-inits`, async () => {
    const h = harness({ sessionId: 's1', ownerGeneration: 1, connectionGeneration: undefined })
    const armed = armRemoteInitRetry(h.deps, 's1', 1)!
    if (retire === 'different session') h.setCurrentSession('s2')
    else if (retire === 'cleanup') h.setCleanedUp(true)
    else armed.dispose()
    h.setConnectionGeneration({ id: 2 })
    h.notify()
    await h.flushDetached()
    assert.deepEqual(h.runs, [])
    assert.equal(h.listenerCount(), 0)
    if (retire === 'cleanup') assert.equal(armRemoteInitRetry(h.deps, 's1', 1), undefined)
  })
}
