/**
 * the private `piTuiSessionPolicy` namespace through the
 * PRODUCTION Host row, the REAL rc.2 Gateway Client remote and the real
 * in-process carrier.
 *
 * ```text
 * real official ctx.approval / ctx.sandboxPolicy (production AgentLoop agents)
 *   -> PiTuiSessionPolicyHostService (production Host row)
 *   -> gateway carrier (production generated Client Remote)
 *   -> RemoteSessionPolicyPort (production Client code)
 *   -> typed read / exact-session approval write
 * ```
 *
 * This is NOT a fake namespace: the Host bridge and the generated Client
 * remote are the production ones; only the model is the fixture stand-in.
 * The two real OS-process Clients are the split-process `session-policy`
 * suite (L6).
 *
 * @module @xmoon76/dsh-pi-tui/pi-tui-session-policy-wire.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createRemoteClientRuntime, type RemoteClientRuntime } from '../support/m3-inprocess/client-runtime.ts'
import { createRemoteHostRuntime, type RemoteHostRuntime } from '../support/m3-inprocess/host-runtime.ts'
import { createRemoteApplicationHostFixture } from '../support/remote-application-fixture.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import { RemoteSessionPolicyPort } from '../../src/runtime/remote/session-policy-remote.ts'
import { RemoteConfigWriteLifetime } from '../../src/runtime/remote/config-write-lifetime.ts'
import { RemoteConfigPort } from '../../src/runtime/remote/config-remote.ts'

type Host = Awaited<ReturnType<typeof createRemoteApplicationHostFixture>>

const SESSION_A = 'f8-wire-session-a'
const SESSION_B = 'f8-wire-session-b'

interface Wire {
  readonly host: Host
  readonly hostRuntime: RemoteHostRuntime
  readonly client: RemoteClientRuntime
  readonly port: RemoteSessionPolicyPort
  readonly config: RemoteConfigPort
  dispose(): Promise<void>
}

async function mountWire(
  life: TestLifecycle,
  presetId: string,
  fault: { readonly match: (url: string) => boolean } | undefined = undefined,
): Promise<Wire> {
  const host = await createRemoteApplicationHostFixture(life, presetId)
  // The REAL official approval service row.
  const approval = await import('@deepseek-ai/dsh-user-approval')
  await host.ctx.plugin((approval as unknown as { default: unknown }).default as never, {} as never)
  const workRootA = life.tempDir('f8-wire-a-')
  await host.ctx.agents.create({
    sessionId: SessionId(SESSION_A),
    agentOptions: { provider: 'smoke', model: 'smoke' },
    meta: { cwd: workRootA },
  })
  await host.ctx.agents.create({
    sessionId: SessionId(SESSION_B),
    agentOptions: { provider: 'smoke', model: 'smoke' },
    meta: { cwd: life.tempDir('f8-wire-b-') },
  })
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  if (fault !== undefined) {
    // ONE-SHOT carrier fault: the request still reaches the Host (the official
    // setter really ran), but the answer never returns to the Client.
    const originalFetch = hostRuntime.carrier.fetch
    let injected = false
    hostRuntime.carrier.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      const response = await originalFetch(input, init)
      if (!injected && fault.match(url)) {
        injected = true
        throw new Error('simulated carrier loss after the Host committed the call')
      }
      return response
    }
  }
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  const writeLifetime = new RemoteConfigWriteLifetime()
  const port = new RemoteSessionPolicyPort(
    client.remote.piTuiSessionPolicy,
    client.connection.generation,
    writeLifetime,
  )
  // The SAME lifetime instance the production assembly hands the ConfigPort.
  const config = new RemoteConfigPort({ remote: client.remote, connection: { generation: client.connection.generation } }, { writeLifetime })
  let disposed = false
  return {
    host,
    hostRuntime,
    client,
    port,
    config,
    dispose: async () => {
      if (disposed) return
      disposed = true
      config.dispose()
      await client.dispose()
      await hostRuntime.dispose()
      await host.dispose()
    },
  }
}

test('official approval no-op and exact-session changes cross the generated Client wire without touching sandbox', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const wire = await mountWire(life, 'policy-wire')
  try {
    const changes: Array<{ id: string; policy: string }> = []
    wire.host.ctx.on('session/event', (session, event) => {
      if (event.type === 'approval/policy') changes.push({ id: session.id, policy: String(event.data.policy) })
    })
    const before = await wire.port.read(SESSION_A)
    const beforeB = await wire.port.read(SESSION_B)
    assert.ok(before.kind === 'ready' && before.approval.state === 'ready' && before.sandbox.state === 'ready')
    assert.deepEqual(before.approval, { state: 'ready', effective: 'ask' })
    assert.equal(beforeB.kind, 'ready')
    assert.equal(beforeB.sessionId, SESSION_B)
    assert.deepEqual(beforeB.approval, { state: 'ready', effective: 'ask' })
    assert.deepEqual(beforeB.sandbox, before.sandbox)
    assert.deepEqual(await wire.port.setApproval(SESSION_A, 'ask'), { kind: 'applied', sessionId: SESSION_A })
    assert.deepEqual(await wire.port.read(SESSION_A), before)
    assert.deepEqual(changes, [])

    assert.deepEqual(await wire.port.setApproval(SESSION_A, 'never'), { kind: 'applied', sessionId: SESSION_A })
    assert.deepEqual(await wire.port.read(SESSION_A), {
      kind: 'ready', sessionId: SESSION_A,
      approval: { state: 'ready', effective: 'never', override: 'never' },
      sandbox: before.sandbox,
    })
    assert.deepEqual(await wire.port.read(SESSION_B), beforeB)
    assert.deepEqual(await wire.port.read('ghost'), { kind: 'unavailable', sessionId: 'ghost', reason: 'session-not-live' })
    assert.deepEqual(await wire.port.setApproval('ghost', 'never'), { kind: 'refused', reason: 'session-not-live' })

    assert.deepEqual(await wire.port.setApproval(SESSION_A, 'ask'), { kind: 'applied', sessionId: SESSION_A })
    assert.deepEqual(await wire.port.read(SESSION_A), {
      ...before, approval: { state: 'ready', effective: 'ask', override: 'ask' },
    })
    assert.deepEqual(changes, [{ id: SESSION_A, policy: 'never' }, { id: SESSION_A, policy: 'ask' }])
  } finally {
    await wire.dispose()
  }
})

test('a Host-committed approval write whose ACK is lost is UNCONFIRMED and never replayed', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  let setRequests = 0
  const wire = await mountWire(life, 'f8-wire-ack-loss', {
    match: url => {
      if (!url.includes('piTuiSessionPolicy/setApproval')) return false
      setRequests += 1
      return true
    },
  })
  try {
    const outcome = await wire.port.setApproval(SESSION_A, 'never')
    assert.equal(outcome.kind, 'unconfirmed', 'a lost ACK is unconfirmed, never refused/not-sent')
    assert.equal(setRequests, 1, 'exactly ONE dispatch — no retry')
    // The Host REALLY committed: the durable official projection reads never.
    const read = await wire.port.read(SESSION_A)
    assert.ok(read.kind === 'ready' && read.approval.state === 'ready')
    assert.equal(read.approval.effective, 'never', 'the Host commit happened even though the Client never saw the ACK')
  } finally {
    await wire.dispose()
  }
})

test('the shared accepted-write lifetime is observable through hasUnsettledWrites', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  let releaseRead: (() => void) | undefined
  const gate = new Promise<void>(resolve => { releaseRead = resolve })
  const wire = await mountWire(life, 'f8-wire-lifetime')
  try {
    const original = wire.hostRuntime.carrier.fetch
    wire.hostRuntime.carrier.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url.includes('piTuiSessionPolicy/setApproval')) await gate
      return original(input, init)
    }
    assert.equal(wire.config.hasUnsettledWrites(), false)
    const write = wire.port.setApproval(SESSION_A, 'never')
    // The ConfigPort reads the SAME counter the policy write brackets.
    assert.equal(wire.config.hasUnsettledWrites(), true, 'the shared lifetime observes the in-flight policy write')
    releaseRead?.()
    assert.deepEqual(await write, { kind: 'applied', sessionId: SESSION_A })
    assert.equal(wire.config.hasUnsettledWrites(), false, 'the write released the lifetime exactly once')
  } finally {
    await wire.dispose()
  }
})
