/**
 * Split-process optional anchor: the public ACP stdio bridge.
 *
 * The real installed `dsh --profile pi-tui acp stdio` command is spawned by the
 * Scene Supervisor. The Worker drives the OFFICIAL ACP v1 SDK over the real
 * public stdin/stdout bytes; the relay and its process group stay owned by the
 * Supervisor. Refusals are proven before a relay exists, and a real listener
 * retirement is distinguished from an orderly client EOF.
 */

import * as acp from '@agentclientprotocol/sdk'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type AcpCarrier,
  type AcpCarrierFacts,
  type QualificationClientHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { AcpRawPeer } from '../../../support/split-acp-client.ts'

function exitOf(terminal: Record<string, any>): { code: number | null; signal: string | null } {
  return { code: terminal.code ?? null, signal: terminal.signal ?? null }
}

function stderrOf(terminal: Record<string, any>): string {
  return String(terminal.facts?.stderr ?? '')
}

async function waitForRelay(bridge: AcpCarrier, label: string): Promise<AcpCarrierFacts> {
  const started = Date.now()
  for (;;) {
    const facts = await bridge.facts()
    if (facts.relayPid !== null && facts.relayBirth !== null) return facts
    if (Date.now() - started >= 60_000) {
      throw new Error(`${label}: the public stdio command never exposed its installed relay identity`)
    }
    await sleep(50)
  }
}

function expectRealRelay(facts: AcpCarrierFacts, label: string): void {
  expect(facts.parentPid, `${label}: the public parent PID is real`).toBeGreaterThan(0)
  expect(facts.parentBirth, `${label}: the public parent kernel birth is real`).toBeTruthy()
  expect(facts.relayPid, `${label}: the relay PID is real`).toBeGreaterThan(0)
  expect(facts.relayBirth, `${label}: the relay kernel birth is real`).toBeTruthy()
  expect(facts.relayEntry, `${label}: the relay is the installed acp-stdio entry`).toContain('dist/acp-stdio.mjs')
  expect(facts.relayPid, `${label}: the relay is distinct from the public parent`).not.toBe(facts.parentPid)
}

test('the public stdio bridge refuses without a relay and exits naturally on client EOF', async () => {
  const scene: SplitProcessScene = await createSplitProcessScene()
  let peer: QualificationClientHandle | undefined
  let primary: unknown
  try {
    // ── No Host: the command refuses before spawning the relay, with zero
    // stdout and the fixed missing-Host code. ──────────────────────────────
    const noHost = await scene.openAcpStdio()
    const noHostTerminal = await noHost.waitTerminal(120_000)
    expect(exitOf(noHostTerminal), 'missing Host exit code').toEqual({ code: 3, signal: null })
    expect(stderrOf(noHostTerminal), 'missing Host refusal code').toContain('ACP_STDIO_HOST_NOT_READY')
    expect(noHostTerminal.facts?.bytesIn, 'missing Host writes no protocol stdout').toBe(0)
    expect(noHostTerminal.facts?.relayPid, 'the missing-Host refusal never starts a relay').toBeNull()
    await noHost.close()

    // ── Ready Host with the default-Off listener: no relay, fixed refusal. ──
    const host = await scene.startHost()
    const off = await scene.openAcpStdio(host)
    const offTerminal = await off.waitTerminal(120_000)
    expect(exitOf(offTerminal), 'disabled listener exit code').toEqual({ code: 3, signal: null })
    expect(stderrOf(offTerminal), 'disabled listener refusal code').toContain('ACP_STDIO_LISTENER_DISABLED')
    expect(offTerminal.facts?.bytesIn, 'disabled listener writes no protocol stdout').toBe(0)
    expect(offTerminal.facts?.relayPid, 'the disabled-listener refusal never starts a relay').toBeNull()
    await off.close()

    // ── A real enabled listener + the official SDK over the public bytes. ──
    peer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
    expect(await scene.acpAccess(peer, true), 'the runtime listener is enabled').toMatchObject({ ok: true, status: 'enabled' })
    const bridge = await scene.openAcpStdio(host)
    const app = acp.client({ name: 'dsh-pi-tui-acp-transport-control' })
    const connection = app.connect(acp.ndJsonStream(bridge.writable, bridge.readable))
    const initialized = await connection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
    })
    expect(initialized.protocolVersion, 'the public bridge speaks ACP v1').toBe(1)
    expect(initialized.agentInfo.name, 'the public bridge reaches the same Host front door').toBe('dsh-pi-tui')
    expect(initialized.agentInfo.version, 'the handshake names the installed bundle version').toBe(scene.scope.bundleVersion)
    const bridgeFacts = await waitForRelay(bridge, 'the first public bridge')
    expectRealRelay(bridgeFacts, 'the first public bridge')
    const rawCarrier = await scene.openAcpRaw(host)
    const rawPeer = new AcpRawPeer(rawCarrier)
    expect((await rawPeer.initialize()).result?.protocolVersion, 'the sibling raw peer initializes ACP v1').toBe(1)
    await scene.probeAcpCarrierLive(rawCarrier, bridge)
    await rawPeer.close()
    const hostBefore = await scene.hostStatus(host)
    // Real client-first EOF: half-close stdin only, never SDK.close/endInput.
    await bridge.endInput()
    const terminal = await bridge.waitTerminal(180_000)
    expect(terminal.kind, 'the public command exits naturally').toBe('exit')
    expect(exitOf(terminal), 'orderly client EOF exits 0').toEqual({ code: 0, signal: null })
    expect(terminal.facts?.bytesIn, 'the successful bridge carried real stdout frames').toBeGreaterThan(0)
    expect(terminal.facts?.relayPid, 'the same real relay owns the orderly terminal').toBe(bridgeFacts.relayPid)
    expect(terminal.facts?.parentPid, 'the same public parent owns the orderly terminal').toBe(bridgeFacts.parentPid)
    const hostAfter = await scene.hostStatus(host)
    expect(hostAfter.localHost?.hostPid, 'the Host identity survives the bridge').toBe(hostBefore.localHost?.hostPid)
    expect(hostAfter.localHost?.instanceId).toBe(hostBefore.localHost?.instanceId)
    await bridge.close()

    // ── A real listener retirement while the client holds stdin open is not
    // an orderly EOF: the public command exits 4 with the fixed disconnect
    // class, and the unchanged Host still serves after re-enable. ────────────
    const held = await scene.openAcpStdio(host)
    const heldConnection = acp.client({ name: 'dsh-pi-tui-acp-transport-control' })
      .connect(acp.ndJsonStream(held.writable, held.readable))
    const heldInit = await heldConnection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
    })
    expect(heldInit.protocolVersion, 'the held bridge initialized before the disconnect').toBe(1)
    const heldFacts = await waitForRelay(held, 'the held public bridge')
    expectRealRelay(heldFacts, 'the held public bridge')
    expect(await scene.acpAccess(peer, false), 'the listener is disabled under a held bridge').toMatchObject({
      ok: true,
      status: 'disabled',
    })
    const heldTerminal = await held.waitTerminal(180_000)
    expect(exitOf(heldTerminal).code, 'a real listener retirement exits 4').toBe(4)
    expect(stderrOf(heldTerminal), 'the disconnect carries the fixed host-disconnected class').toMatch(
      /ACP_STDIO_HOST_DISCONNECTED|ACP_STDIO_SOCKET_ERROR/u,
    )
    expect(heldTerminal.facts?.relayPid, 'the same held relay owns the disconnect terminal').toBe(heldFacts.relayPid)
    expect(heldTerminal.facts?.parentPid, 'the same held public parent owns the disconnect terminal').toBe(heldFacts.parentPid)
    await held.close()
    expect(await scene.acpAccess(peer, true), 'the same Host re-enables after the disconnect').toMatchObject({
      ok: true,
      status: 'enabled',
    })
    const fresh = await scene.openAcpStdio(host)
    const freshConnection = acp.client({ name: 'dsh-pi-tui-acp-transport-control' })
      .connect(acp.ndJsonStream(fresh.writable, fresh.readable))
    expect((await freshConnection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
    })).protocolVersion).toBe(1)
    const freshFacts = await waitForRelay(fresh, 'the fresh public bridge')
    expectRealRelay(freshFacts, 'the fresh public bridge')
    expect(freshFacts.relayPid, 'a fresh command is a fresh relay process').not.toBe(heldFacts.relayPid)
    await fresh.endInput()
    expect(exitOf(await fresh.waitTerminal(180_000)), 'the fresh bridge exits 0').toEqual({ code: 0, signal: null })
    await fresh.close()

    await scene.finishEntry(peer)
    peer = undefined
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    if (peer !== undefined) {
      try { await scene.finishEntry(peer) } catch { /* the Scene backstop owns the refuse path */ }
    }
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) {
        throw new AggregateError([primary, cleanupError], 'ACP stdio bridge: test failure and Scene cleanup failure')
      }
      throw cleanupError
    }
  }
})
