import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createDirectOwnerRegistry } from '../../src/app/direct/owner-registry.ts'
import { createDirectOwnerRetirement } from '../../src/app/direct/owner-retirement.ts'
import { createSessionOwnershipCore } from '../../src/app/session/ownership-core.ts'
import type { SessionOwnerRef } from '../../src/app/session/subject.ts'
import type { Diag } from '../../src/runtime/process/diagnostics.ts'
import type { SessionHandle } from '../../src/runtime/session-lifecycle-port.ts'

const fakeDiag: Diag = {
  debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {},
}

interface CancelCall {
  readonly cause: unknown
  readonly options: unknown
}

interface FakeAgent {
  readonly id: string
  readonly session: { readonly id: string }
  readonly status: string
  readonly calls: CancelCall[]
  cancel(cause: unknown, options?: unknown): void
}

function fakeAgent(sessionId: string, agentId: string): FakeAgent {
  const calls: CancelCall[] = []
  return {
    id: agentId,
    session: { id: sessionId },
    status: 'running',
    calls,
    cancel: (cause: unknown, options?: unknown): void => { calls.push({ cause, options }) },
  }
}

function fakeHandle(agent: FakeAgent, sessionId: string): SessionHandle {
  return {
    session: { id: sessionId },
    direct: { agent, ownerHandle: { dispose: () => {} } },
  } as unknown as SessionHandle
}

function harness() {
  const core = createSessionOwnershipCore({ isSurfaceDisposed: () => false, resetForGeneration: () => {} })
  const registry = createDirectOwnerRegistry(core.owner)
  let aborted = false
  const retirement = createDirectOwnerRetirement({
    owners: registry,
    diag: fakeDiag,
    isLifecycleAborted: () => aborted,
    drainContinuableDescendants: async () => {},
    flushSession: async () => {},
    parkHandle: () => {},
    takeAllParkedOwners: () => [],
  })
  const ownerOf = (agent: FakeAgent, sessionId: string): SessionOwnerRef => {
    const owner = registry.fromHandle(fakeHandle(agent, sessionId))
    assert.ok(owner !== undefined, 'a Direct handle must map to an owner')
    return owner
  }
  return {
    ownerOf,
    core,
    registry,
    retirement,
    setAborted: (next: boolean): void => { aborted = next },
  }
}


test('Direct ownership follows the exact Agent and latest handle, not the Session ID', () => {
  const h = harness()
  const a = fakeAgent('session-a', 'agent-a')
  const b = fakeAgent('session-a', 'agent-b')
  const first = fakeHandle(a, 'session-a')
  const ownerA = h.registry.fromHandle(first)!
  const second = fakeHandle(a, 'session-a')
  assert.equal(h.registry.fromHandle(second), ownerA)
  assert.equal(h.registry.handleOf(ownerA), second.direct?.ownerHandle)
  const ownerB = h.ownerOf(b, 'session-a')
  assert.notEqual(ownerB, ownerA)
  assert.equal(h.registry.sessionId(ownerB), 'session-a')
  assert.equal(h.registry.completionIdentity(ownerB), 'agent-b')
  assert.equal(h.registry.currentDirectAttachment(), undefined)
  h.core.setCurrentOwner(ownerA, 'session-a')
  assert.equal(h.registry.currentDirectAttachment(), a)
  h.core.setCurrentOwner(ownerB, 'session-a')
  assert.equal(h.registry.currentDirectAttachment(), b)
  h.core.setCurrentOwner(undefined, undefined)
  assert.equal(h.registry.currentDirectAttachment(), undefined)
})

test('control and navigation stop address the exact captured Agent and preserve its pending inbox', async () => {
  const h = harness()
  const a = fakeAgent('session-a', 'agent-a')
  const b = fakeAgent('session-a', 'agent-b')
  const ownerA = h.ownerOf(a, 'session-a')
  const ownerB = h.ownerOf(b, 'session-a')
  h.core.setCurrentOwner(ownerB, 'session-a')
  assert.deepEqual(await h.retirement.cancel(ownerA), { kind: 'committed', value: undefined })
  assert.deepEqual(b.calls, [])
  assert.deepEqual(await h.retirement.cancelForNavigation(ownerB), { kind: 'committed' })
  const stop = [{ cause: { kind: 'user' }, options: { keepInbox: true } }]
  assert.deepEqual(a.calls, stop)
  assert.deepEqual(b.calls, stop)
})

test('shutdown refuses both stop audiences before dispatch', async () => {
  const h = harness()
  const a = fakeAgent('session-a', 'agent-a')
  const owner = h.ownerOf(a, 'session-a')
  h.setAborted(true)
  assert.deepEqual(await h.retirement.cancel(owner), { kind: 'cancelled' })
  assert.deepEqual(await h.retirement.cancelForNavigation(owner), { kind: 'cancelled' })
  assert.deepEqual(a.calls, [])
})

test('a throwing Agent stop remains indeterminate for control and navigation', async () => {
  const h = harness()
  const a = fakeAgent('session-a', 'agent-a')
  let calls = 0
  a.cancel = (): never => { calls += 1; throw new Error('cancel exploded midway') }
  const owner = h.ownerOf(a, 'session-a')
  const outcome = await h.retirement.cancel(owner)
  assert.equal(outcome.kind, 'indeterminate')
  assert.equal(outcome.kind === 'indeterminate' ? outcome.error.code : undefined, 'session/cancel-indeterminate')
  assert.deepEqual(await h.retirement.cancelForNavigation(owner), { kind: 'indeterminate', detail: 'cancel exploded midway' })
  assert.equal(calls, 2, 'one dispatch for each explicit request, no replay')
})
