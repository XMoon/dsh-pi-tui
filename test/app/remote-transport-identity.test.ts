/**
 * The Remote transport-identity contract (host-client.md currentness).
 *
 * `RemoteSessionFacts.captureTransportToken`/`isTransportTokenCurrent` fence a
 * visible commit against the Connection generation PLUS the exact Session
 * binding. A sessionless surface is a REAL identity state: it has no Session
 * binding by definition, and the ordinary exit path asks whether its captured
 * transport identity is still current before committing an exit. That identity
 * must therefore be captured as an EXPLICIT sessionless kind and stay current
 * within the same Connection generation, while a real Session identity still
 * requires the exact binding object.
 *
 * Regression: the predicate used to reject every token whose binding was
 * absent, so a sessionless daemon Client's identity was ALWAYS stale and the
 * whole-Host exit commit was silently dropped. No existing test exercised the
 * real capture/currentness pair with the empty-session sentinel; the exit-intent
 * harness injected a fake `isScopeCurrent`, and the attachment harness only
 * captured a real Session id.
 *
 * @module @xmoon76/dsh-pi-tui/remote-transport-identity.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { createRemotePresentationSource } from '../../src/app/remote/presentation-source.ts'
import type { RemoteBackendRuntime } from '../../src/app/remote/runtime.ts'
import type { ExperimentalRemoteRuntime } from '../support/m3-inprocess/runtime.ts'

/** The empty-Session sentinel the sessionless application facts pass. */
const SESSIONLESS = ''

interface TransportHarness {
  readonly facts: {
    captureTransportToken(sessionId: string): unknown
    isTransportTokenCurrent(sessionId: string, token: unknown): boolean
  }
  newBinding(): object
  setBinding(sessionId: string, binding: object | undefined): void
  setGeneration(generation: object | undefined): void
}

/**
 * Build the REAL Remote presentation bundle over a borrow-only sessions face.
 * `retain` throws by construction: a transport-identity read borrows the
 * official binding service and must never cold-open a Session.
 */
function transportHarness(): TransportHarness {
  const bindings = new Map<string, object>()
  const makeBinding = (): object => ({
    session: {
      getSnapshot: () => ({ running: false }),
      readAttachment: async () => { throw new Error('the transport identity test reads no attachment') },
    },
  })
  bindings.set('session-1', makeBinding())
  let generation: object | undefined = { id: 'generation-1' }

  const sessions = {
    binding: (id: string): object | undefined => bindings.get(id),
    retain: (): never => { throw new Error('a transport identity read must never retain a Session') },
    list: { subscribe: () => () => {} },
  }
  const wire = {
    client: {
      sessions,
      connection: { generation: { getSnapshot: () => generation, subscribe: () => () => {} } },
      jobs: { state: { getSnapshot: () => ({ rows: {} }), subscribe: () => () => {} } },
      remote: {
        commands: { list: async () => ({ ok: true, value: [] }) },
        skills: { list: async () => ({ ok: true, value: { skills: [] } }) },
      },
    },
  } as unknown as ExperimentalRemoteRuntime
  const backendRuntime = {
    semantics: {
      sessionReader: { sessionStatus: () => undefined },
      presentationReader: {
        read: async () => undefined,
        loadOlder: async () => undefined,
        loadThrough: async () => undefined,
      },
    },
  } as unknown as RemoteBackendRuntime

  const facts = createRemotePresentationSource(wire.client, backendRuntime).sessionFacts
  return {
    facts,
    newBinding: makeBinding,
    setBinding(sessionId, binding) {
      if (binding === undefined) bindings.delete(sessionId)
      else bindings.set(sessionId, binding)
    },
    setGeneration(next) { generation = next },
  }
}

test('a sessionless surface transport identity stays current under the SAME Connection generation', () => {
  const harness = transportHarness()
  const token = harness.facts.captureTransportToken(SESSIONLESS)

  assert.equal(harness.facts.isTransportTokenCurrent(SESSIONLESS, token), true,
    'a sessionless surface has a real identity: same generation + no bound Session is current')
})

test('a Connection generation rollover retires the sessionless and the Session-bound identity', () => {
  const harness = transportHarness()
  const sessionless = harness.facts.captureTransportToken(SESSIONLESS)
  const bound = harness.facts.captureTransportToken('session-1')
  harness.setGeneration({ id: 'generation-2' })

  assert.equal(harness.facts.isTransportTokenCurrent(SESSIONLESS, sessionless), false,
    'a superseded generation never keeps the sessionless identity current')
  assert.equal(harness.facts.isTransportTokenCurrent('session-1', bound), false,
    'a superseded generation never keeps a Session identity current')
})

test('a real Session identity requires the EXACT binding and rejects a missing one', () => {
  const harness = transportHarness()
  const token = harness.facts.captureTransportToken('session-1')
  assert.equal(harness.facts.isTransportTokenCurrent('session-1', token), true,
    'the same binding object is the current identity')

  harness.setBinding('session-1', harness.newBinding())
  assert.equal(harness.facts.isTransportTokenCurrent('session-1', token), false,
    'a same-id replacement binding retires the old identity')

  harness.setBinding('session-1', undefined)
  const missing = harness.facts.captureTransportToken('session-1')
  assert.equal(harness.facts.isTransportTokenCurrent('session-1', missing), false,
    'a missing binding is never a current Session identity')
})

test('the sessionless identity kind never authorizes a real Session id (and vice versa)', () => {
  const harness = transportHarness()
  const sessionless = harness.facts.captureTransportToken(SESSIONLESS)
  const bound = harness.facts.captureTransportToken('session-1')

  assert.equal(harness.facts.isTransportTokenCurrent('session-1', sessionless), false,
    'a sessionless token cannot stand in for a Session identity')
  assert.equal(harness.facts.isTransportTokenCurrent(SESSIONLESS, bound), false,
    'a Session token cannot stand in for the sessionless identity')
})
