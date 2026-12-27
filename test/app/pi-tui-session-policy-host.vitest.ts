/**
 * L2 the private `piTuiSessionPolicy` Host bridge over the REAL
 * official `ctx.approval` and `ctx.sandboxPolicy` services, dispatched
 * through the REAL Typert Gateway with explicit peers, against REAL
 * production AgentLoop agents created through the harness registry.
 *
 * The approval service is mounted from the installed official package (the
 * same row the production Host runs); the sandbox-policy service is the one
 * the fixture already composes. The two-Client OS-process proof is the
 * split-process `session-policy` suite (M6-1 F8 L6).
 *
 *
 * @module @xmoon76/dsh-pi-tui/pi-tui-session-policy-host.vitest
 */

import { hostConnection } from '../support/host-connection.ts'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { createRemoteHostRuntime } from '../support/m3-inprocess/host-runtime.ts'
import { createRemoteApplicationHostFixture } from '../support/remote-application-fixture.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import { PI_TUI_SESSION_POLICY_NAMESPACE } from '../../src/runtime/remote/pi-tui-session-policy-contract.ts'
import type { SessionPolicyRead, SessionPolicySetOutcome } from '../../src/runtime/session-policy-port.ts'

type Host = Awaited<ReturnType<typeof createRemoteApplicationHostFixture>>

const SESSION_A = 'f8-policy-session-a'
const SESSION_B = 'f8-policy-session-b'

interface HostFixture {
  readonly ctx: Host['ctx']
  readonly peerOwner: PeerScope
  readonly peerSecondOwner: PeerScope
  readonly nonOwner: PeerScope
  invoke(method: string, args: Record<string, unknown>, peer?: PeerScope): Promise<unknown>
  dispose(): Promise<void>
}

async function hostFixture(life: TestLifecycle, presetId: string, options: { readonly withoutSandbox?: boolean } = {}): Promise<HostFixture> {
  const host = await createRemoteApplicationHostFixture(life, presetId, options.withoutSandbox === true ? { withoutSandbox: true } : {})
  // The H07 composition omits the sandbox provider on purpose; the unrelated
  // workspace-files prerequisite the in-process carrier asserts is stubbed so
  // only the sandbox axis is absent.
  if (options.withoutSandbox === true) host.ctx.provide('workspaceFiles', {} as never)
  // The REAL official approval service row (the same plugin the production
  // Host mounts); its projection seam (`sessionProjections`) is already live.
  const approval = await import('@deepseek-ai/dsh-user-approval')
  await host.ctx.plugin((approval as unknown as { default: unknown }).default as never, {} as never)
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  const connection = hostConnection(host.ctx)
  const peerOwner = connection.browserPeer
  const peerSecondOwner = connection.createPeer({ principal: { kind: 'owner' } })
  const nonOwner = connection.createPeer({ principal: { kind: 'viewer' } } as never)
  const gateway = host.ctx.typertGateway
  return {
    ctx: host.ctx,
    peerOwner,
    peerSecondOwner,
    nonOwner,
    invoke: (method, args, peer = peerOwner) => gateway.invoke({
      namespace: PI_TUI_SESSION_POLICY_NAMESPACE,
      method,
      args,
      peer,
      signal: new AbortController().signal,
    }),
    dispose: async () => {
      await Promise.all([peerSecondOwner.dispose(), nonOwner.dispose()])
      await hostRuntime.dispose()
      await host.dispose()
    },
  }
}

/** Create one REAL production agent for `sessionId` through the registry. */
async function createLiveAgent(host: HostFixture, sessionId: string, cwd: string): Promise<void> {
  await host.ctx.agents.create({
    sessionId: SessionId(sessionId),
    agentOptions: { provider: 'smoke', model: 'smoke' },
    meta: { cwd },
  })
}

function readOf(result: unknown): SessionPolicyRead {
  return result as SessionPolicyRead
}

function outcomeOf(result: unknown): SessionPolicySetOutcome {
  return result as SessionPolicySetOutcome
}

test('a non-owner peer and a malformed policy are refused before any service read', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await hostFixture(life, 'f8-host-h06')
  try {
    await createLiveAgent(host, SESSION_A, life.tempDir('f8-h06-'))
    let mutations = 0
    host.ctx.on('session/event', (_session, event) => {
      if (event.type === 'approval/policy') mutations += 1
    })
    // The Gateway's OWN remote-access decision refuses a non-owner peer
    // BEFORE the Host method runs (outer door); the service's Owner gate is
    // the inner door (both are real refusals with zero service reads).
    await assert.rejects(() => host.invoke('read', { sessionId: SESSION_A }, host.nonOwner), /denied|restricted to the authenticated Owner/u)
    await assert.rejects(() => host.invoke('setApproval', { sessionId: SESSION_A, policy: 'never' }, host.nonOwner), /denied|restricted to the authenticated Owner/u)
    // The strict parameter codec refuses a malformed policy before the Host
    // method runs at all.
    await assert.rejects(() => host.invoke('setApproval', { sessionId: SESSION_A, policy: 'always' }))
    await assert.rejects(() => host.invoke('read', { sessionId: '' }))
    const read = readOf(await host.invoke('read', { sessionId: SESSION_A }, host.peerSecondOwner))
    assert.ok(read.kind === 'ready' && read.approval.state === 'ready')
    assert.equal(read.approval.effective, 'ask')
    assert.equal(read.approval.override, undefined)
    assert.equal(mutations, 0)
    assert.deepEqual(await host.invoke('setApproval', { sessionId: SESSION_A, policy: 'never' }, host.peerSecondOwner),
      { kind: 'applied', sessionId: SESSION_A })
    assert.equal(mutations, 1)
  } finally {
    await host.dispose()
  }
})

test('a missing exact session is a definite unavailable/refused fact, never a guessed default', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await hostFixture(life, 'f8-host-h08')
  try {
    await createLiveAgent(host, SESSION_A, life.tempDir('f8-h08-'))
    assert.deepEqual(readOf(await host.invoke('read', { sessionId: 'f8-ghost' })), {
      kind: 'unavailable', sessionId: 'f8-ghost', reason: 'session-not-live',
    })
    assert.deepEqual(outcomeOf(await host.invoke('setApproval', { sessionId: 'f8-ghost', policy: 'never' })), {
      kind: 'refused', reason: 'session-not-live',
    })
  } finally {
    await host.dispose()
  }
})

test('an unknown configured approval default fails the read', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await hostFixture(life, 'f8-host-h09')
  try {
    await createLiveAgent(host, SESSION_A, life.tempDir('f8-h09-'))
    const approval = host.ctx.approval as unknown as { config: { policy?: string } }
    const original = approval.config.policy
    approval.config.policy = 'sometimes'
    try {
      await assert.rejects(() => host.invoke('read', { sessionId: SESSION_A }),
        /unknown policy|gateway\/internal|internal/iu)
    } finally {
      approval.config.policy = original
    }
  } finally {
    await host.dispose()
  }
})

test('a Host with approval but no sandbox service still reads the approval side', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await hostFixture(life, 'f8-host-h07', { withoutSandbox: true })
  try {
    await createLiveAgent(host, SESSION_A, life.tempDir('f8-h07-'))
    const read = readOf(await host.invoke('read', { sessionId: SESSION_A }))
    assert.ok(read.kind === 'ready', 'the Host bridge itself remains readable without the sandbox service')
    assert.ok(read.approval.state === 'ready', 'the available approval side keeps its proven fact')
    assert.deepEqual(read.sandbox, { state: 'unavailable', reason: 'service-not-installed' },
      'the missing sandbox service is THAT side\'s unavailable fact, never a fabricated mode')
  } finally {
    await host.dispose()
  }
})
