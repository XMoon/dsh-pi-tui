/**
 * Optional ACP public management CLI integration.
 *
 * This file consumes the P4-I-owned public `daemon start/status/stop` fixture
 * and the existing public ACP CLI/stdio carrier. It proves the primary
 * same-home installed Profile. Amendment 02 retired the same-home second
 * named-Profile Process E2E; the routing obligation is covered by the
 * local-acp-control Headless Integration case, not repeated here.
 */

import { existsSync } from 'node:fs'

import * as acp from '@agentclientprotocol/sdk'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type AcpCarrier,
  type AcpControlNegativesFacts,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'

function statusFields(stdout: string): Record<string, string> {
  const fields: Record<string, string> = {}
  for (const line of stdout.split('\n')) {
    const index = line.indexOf('=')
    if (index > 0) fields[line.slice(0, index)] = line.slice(index + 1)
  }
  return fields
}

function expectStrictNegatives(facts: AcpControlNegativesFacts, state: 'enabled' | 'disabled'): void {
  expect(facts.ownerStatus).toBe(200)
  expect(facts.ownerState).toBe(state)
  expect(facts.ownerCacheControl).toBe('no-store')
  expect(facts.anonymousGet).toBe(401)
  expect(facts.anonymousControl).toBe(401)
  expect(facts.forgedGet).toBe(401)
  expect(facts.forgedControl).toBe(401)
  expect(facts.wrongInstance).toBe(409)
  expect(facts.unknownOp).toBe(400)
  expect(facts.extraField).toBe(400)
  expect(facts.oversize).toBe(400)
  expect(facts.wrongMethod).toBe(404)
  expect(facts.stateAfter).toBe(state)
}

function expectNoSecretOutput(text: string): void {
  expect(text).not.toMatch(/\/private\/|\/var\/|\/tmp\/|token|Cookie|connect/i)
  expect(text).not.toContain('acp-socket=')
}

async function openInitialized(scene: SplitProcessScene): Promise<{ carrier: AcpCarrier; connection: acp.ClientConnection }> {
  const carrier = await scene.openAcpStdio()
  const app = acp.client({ name: 'dsh-pi-tui-acp-cli' })
  const connection = app.connect(acp.ndJsonStream(carrier.writable, carrier.readable))
  const initialized = await connection.agent.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities: {},
  })
  expect(initialized.protocolVersion, 'the public SDK initializes ACP v1').toBe(1)
  expect(initialized.agentInfo?.name, 'the public SDK sees the installed agent name').toBe('dsh-pi-tui')
  expect(initialized.agentInfo?.version, 'the public SDK sees the installed bundle version').toBe(scene.scope.bundleVersion)
  return { carrier, connection }
}

test('the real public daemon and ACP CLI expose strict status, control and stdio lifecycle', async () => {
  const scene = await createSplitProcessScene({ independentDaemon: 'plain' })
  let startedHostPid: number | undefined
  let startedHostBirth: string | undefined
  let startedInstanceId: string | undefined
  let liveCarrier: AcpCarrier | undefined
  let hostRunning = false
  let primary: unknown
  try {
    // Absent Host: read-only status is stopped, no instance/Host/seat is created.
    const stopped = await scene.runIndependentDaemon('status')
    expect(stopped.exit).toEqual({ code: 0, signal: null })
    expect(statusFields(stopped.stdout)).toMatchObject({ host: 'stopped' })
    expect(stopped.scope.liveHosts).toEqual([])
    expect(stopped.scope.liveClients).toEqual([])
    expect(stopped.scope.registry).toBe('absent')
    expect(stopped.scope.launch).toBe('absent')
    expect(stopped.scope.hostSeatHeld).toBe(false)
    expect(stopped.scope.adminSeatHeld).toBe(false)
    expect(await scene.sessionIds()).toEqual([])

    for (const verb of ['status', 'enable', 'disable'] as const) {
      const refused = await scene.runAcpCli(verb)
      expect(refused.exit, `${verb} without a Host must exit 3`).toEqual({ code: 3, signal: null })
      expect(refused.stdout, `${verb} must write no Host/instance data`).toBe('')
      expect(refused.stderr).toContain('HOST_NOT_RUNNING')
      expect(refused.stderr).toMatch(/daemon start/u)
      expectNoSecretOutput(refused.stdout)
      expectNoSecretOutput(refused.stderr)
    }
    const afterRefusals = await scene.runIndependentDaemon('status')
    expect(statusFields(afterRefusals.stdout)).toMatchObject({ host: 'stopped' })
    expect(afterRefusals.scope.liveHosts, 'refused ACP commands start no Host').toEqual([])
    expect(afterRefusals.scope.liveClients, 'refused ACP commands start no Client').toEqual([])
    expect(afterRefusals.scope.registry).toBe('absent')
    expect(afterRefusals.scope.launch).toBe('absent')
    expect(afterRefusals.scope.hostSeatHeld).toBe(false)
    expect(afterRefusals.scope.adminSeatHeld).toBe(false)
    expect(await scene.sessionIds(), 'refused ACP commands create no Session').toEqual([])

    // Real P4-I public daemon start; the default ACP listener is Off.
    const cold = await scene.runIndependentDaemon('start')
    expect(cold.exit).toEqual({ code: 0, signal: null })
    expect(cold.stderr).toBe('')
    const host = cold.host
    expect(host).not.toBeNull()
    startedHostPid = host!.pid
    startedHostBirth = host!.birth
    startedInstanceId = host!.instanceId
    hostRunning = true
    expect(await scene.sessionIds(), 'daemon start creates no business Session').toEqual([])

    const initialStatus = await scene.runIndependentDaemon('status')
    expect(initialStatus.exit).toEqual({ code: 0, signal: null })
    const initialFields = statusFields(initialStatus.stdout)
    expect(initialFields).toMatchObject({
      host: 'ready',
      pid: String(host!.pid),
      acp: 'disabled',
    })
    expect(initialFields['acp-socket']).toBeUndefined()
    expect((await scene.acpEndpointFacts()).socket.present).toBe(false)

    const acpOff = await scene.runAcpCli('status')
    expect(acpOff.exit).toEqual({ code: 0, signal: null })
    expect(acpOff.stdout).toBe('acp=disabled\n')
    expect(acpOff.stderr).toBe('')
    expectNoSecretOutput(acpOff.stdout)

    // Signed Owner Cookie and the real ACP routes: read/control negatives must
    // not leak a Cookie/path and must not change the Off listener.
    const negatives: AcpControlNegativesFacts = await scene.acpControlNegatives()
    expectStrictNegatives(negatives, 'disabled')
    expect(negatives.ownerInstanceId).toBe(startedInstanceId)
    expect((await scene.acpEndpointFacts()).socket.present).toBe(false)

    // Public enable: exact single-line stdout, real socket, same Host.
    const enabled = await scene.runAcpCli('enable')
    expect(enabled.exit).toEqual({ code: 0, signal: null })
    expect(enabled.stdout).toBe('acp=enabled\n')
    expect(enabled.stderr).toBe('')
    expectNoSecretOutput(enabled.stdout)
    const enabledEndpoint = await scene.acpEndpointFacts()
    expect(enabledEndpoint.socket.present).toBe(true)
    expect(enabledEndpoint.socket.isSocket).toBe(true)
    expect((enabledEndpoint.socket.mode ?? 0) & 0o777).toBe(0o600)
    expect(enabledEndpoint.occupant).toBeNull()

    const enabledDaemon = await scene.runIndependentDaemon('status')
    const enabledFields = statusFields(enabledDaemon.stdout)
    expect(enabledFields).toMatchObject({
      host: 'ready',
      pid: String(host!.pid),
      acp: 'enabled',
      'acp-socket': enabledEndpoint.endpoint,
    })

    // Real public stdio + official SDK while enabled.
    const first = await openInitialized(scene)
    liveCarrier = first.carrier
    expect((await first.carrier.facts()).relayPid).toBeTypeOf('number')

    // The same strict Owner-only negatives while Enabled must not admit a
    // foreign/forged/oversize request or disturb the live peer/endpoint.
    const enabledNegatives = await scene.acpControlNegatives()
    expectStrictNegatives(enabledNegatives, 'enabled')
    expect(enabledNegatives.ownerInstanceId).toBe(startedInstanceId)
    const afterNegatives = await scene.acpEndpointFacts()
    expect(afterNegatives.socket.present).toBe(true)
    expect({ dev: afterNegatives.socket.dev, ino: afterNegatives.socket.ino })
      .toEqual({ dev: enabledEndpoint.socket.dev, ino: enabledEndpoint.socket.ino })
    const listed = await first.connection.agent.request('session/list', {})
    expect(Array.isArray((listed as { sessions?: unknown }).sessions), 'the held public peer still serves a legal roundtrip').toBe(true)

    // A real disable while the public peer stays connected must close the
    // natural public parent as EXT_HOST_DISCONNECTED, not hang or leak.
    const disabled = await scene.runAcpCli('disable')
    expect(disabled.exit).toEqual({ code: 0, signal: null })
    expect(disabled.stdout).toBe('acp=disabled\n')
    expect(disabled.stderr).toBe('')
    const terminal = await first.carrier.waitTerminal(60_000)
    first.connection.close()
    expect(terminal.kind).toBe('exit')
    expect(terminal.code).toBe(4)
    expect(terminal.signal).toBeNull()
    expect(terminal.facts?.wire.complete, 'the held disconnect drained complete stdout').toBe(true)
    expect(terminal.facts?.wire.valid, 'the held disconnect stdout is complete NDJSON JSON-RPC').toBe(true)
    expect(terminal.facts?.wire.frames, 'the held disconnect carried real ACP frames').toBeGreaterThan(0)
    expect((await scene.acpEndpointFacts()).socket.present).toBe(false)
    expect(existsSync(enabledEndpoint.endpoint)).toBe(false)

    const afterDisable = await scene.runIndependentDaemon('status')
    const afterFields = statusFields(afterDisable.stdout)
    expect(afterFields).toMatchObject({ host: 'ready', pid: String(host!.pid), acp: 'disabled' })
    expect(afterFields['acp-socket']).toBeUndefined()
    const hostStill = afterDisable.host
    expect(hostStill?.pid).toBe(startedHostPid)
    expect(hostStill?.birth).toBe(startedHostBirth)
    expect(hostStill?.instanceId).toBe(startedInstanceId)

    const offRefusal = await scene.openAcpStdio()
    await offRefusal.drainOutput()
    const offTerminal = await offRefusal.waitTerminal(60_000)
    expect(offTerminal.kind).toBe('exit')
    expect(offTerminal.code).toBe(3)
    expect(offTerminal.signal).toBeNull()
    expect(offTerminal.facts?.stderr ?? '').toContain('ACP_STDIO_LISTENER_DISABLED')
    expect(offTerminal.facts?.wire.complete, 'the Off refusal drained its stdout to EOF').toBe(true)
    expect(offTerminal.facts?.wire.bytes, 'the Off refusal wrote no protocol bytes').toBe(0)
    expect(offTerminal.facts?.wire.valid, 'zero bytes are a valid empty protocol stream').toBe(true)
    expect(offTerminal.facts?.wire.frames, 'the Off refusal wrote no ACP frames').toBe(0)
    await offRefusal.close().catch(() => undefined)

    // Re-enable and prove a fresh public peer can close naturally, not only by
    // an abnormal carrier teardown.
    const reenabled = await scene.runAcpCli('enable')
    expect(reenabled.stdout).toBe('acp=enabled\n')
    const fresh = await openInitialized(scene)
    await fresh.carrier.endInput()
    const freshTerminal = await fresh.carrier.waitTerminal(60_000)
    expect(freshTerminal.kind).toBe('exit')
    expect(freshTerminal.code).toBe(0)
    expect(freshTerminal.signal).toBeNull()
    expect(freshTerminal.facts?.wire.complete, 'the fresh SDK session drained its complete stdout').toBe(true)
    expect(freshTerminal.facts?.wire.valid, 'the fresh SDK stdout is complete NDJSON JSON-RPC').toBe(true)
    expect(freshTerminal.facts?.wire.frames, 'the fresh SDK session carried real ACP frames').toBeGreaterThan(0)
    fresh.connection.close()

    // Official stop: no Host, no endpoint, and the ACP CLI refuses again.
    const stoppedHost = await scene.runIndependentDaemon('stop')
    expect(stoppedHost.exit).toEqual({ code: 0, signal: null })
    expect(stoppedHost.scope.liveHosts).toEqual([])
    expect(stoppedHost.scope.registry).toBe('absent')
    expect(stoppedHost.scope.launch).toBe('absent')
    hostRunning = false
    expect((await scene.acpEndpointFacts()).socket.present).toBe(false)
    for (const verb of ['status', 'enable'] as const) {
      const refused = await scene.runAcpCli(verb)
      expect(refused.exit).toEqual({ code: 3, signal: null })
      expect(refused.stdout).toBe('')
      expect(refused.stderr).toContain('HOST_NOT_RUNNING')
    }
    expect(await scene.sessionIds()).toEqual([])
  } catch (error) {
    primary = error
    throw error
  } finally {
    if (liveCarrier !== undefined) await liveCarrier.close().catch(() => undefined)
    if (hostRunning) {
      try { await scene.runIndependentDaemon('stop') } catch (error) {
        if (primary === undefined) primary = error
      }
    }
    try { await scene.dispose() } catch (error) {
      if (primary === undefined) primary = error
    }
    if (primary !== undefined) throw primary
  }
})
