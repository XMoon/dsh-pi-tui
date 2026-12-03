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
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type AcpCarrier,
  type AcpCarrierFacts,
  type QualificationClientHandle,
  type SplitProcessClient,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { makeProjectRoot } from '../../../support/split-process-skills-ui.ts'
import { AcpRawPeer } from '../../../support/split-acp-client.ts'

function exitOf(terminal: Record<string, any>): { code: number | null; signal: string | null } {
  return { code: terminal.code ?? null, signal: terminal.signal ?? null }
}

function stderrOf(terminal: Record<string, any>): string {
  return String(terminal.facts?.stderr ?? '')
}

function expectNoProtocolWire(facts: AcpCarrierFacts | undefined, label: string): void {
  expect(facts?.wire, `${label}: wire facts are present`).toBeDefined()
  expect(facts!.wire.complete, `${label}: the refusal drained its real stdout to EOF`).toBe(true)
  expect(facts!.wire.bytes, `${label}: the refusal wrote no protocol stdout`).toBe(0)
  expect(facts!.wire.valid, `${label}: zero bytes are a valid empty protocol stream`).toBe(true)
  expect(facts!.wire.frames, `${label}: the refusal wrote no ACP frames`).toBe(0)
}

function expectCompleteProtocolWire(facts: AcpCarrierFacts | undefined, label: string): void {
  expect(facts?.wire, `${label}: wire facts are present`).toBeDefined()
  expect(facts!.wire.complete, `${label}: the terminal drained the complete stdout`).toBe(true)
  expect(facts!.wire.valid, `${label}: stdout is complete NDJSON JSON-RPC`).toBe(true)
  expect(facts!.wire.frames, `${label}: stdout carries real ACP frames`).toBeGreaterThan(0)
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

async function waitForFrame(
  client: SplitProcessClient,
  predicate: (frame: string) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text().catch(() => '')
    if (predicate(frame)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the current frame never matched; frame=${JSON.stringify(frame.slice(-2500))}`)
    }
    await sleep(50)
  }
}

async function initializeBridge(bridge: AcpCarrier, label: string, expectedVersion: string) {
  const app = acp.client({ name: 'dsh-pi-tui-acp-transport-control' })
  const connection = app.connect(acp.ndJsonStream(bridge.writable, bridge.readable))
  const initialized = await connection.agent.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities: {},
  })
  expect(initialized.protocolVersion, `${label}: the public bridge speaks ACP v1`).toBe(1)
  expect(initialized.agentInfo?.name, `${label}: the installed agentInfo name`).toBe('dsh-pi-tui')
  expect(initialized.agentInfo?.version, `${label}: the installed agentInfo version`).toBe(expectedVersion)
  const facts = await waitForRelay(bridge, label)
  expectRealRelay(facts, label)
  return { connection, facts }
}

async function orderlyBridge(scene: SplitProcessScene, host: Parameters<SplitProcessScene['openAcpStdio']>[0], label: string): Promise<AcpCarrierFacts> {
  const bridge = await scene.openAcpStdio(host)
  const { facts } = await initializeBridge(bridge, label, scene.scope.bundleVersion)
  await bridge.endInput()
  const terminal = await bridge.waitTerminal(180_000)
  expect(exitOf(terminal), `${label}: orderly EOF exits 0`).toEqual({ code: 0, signal: null })
  expect(terminal.facts?.relayPid, `${label}: the same relay owns the terminal`).toBe(facts.relayPid)
  await bridge.close()
  return facts
}

test('the public stdio bridge refuses without a relay and serves the real public bytes', async () => {
  const scene: SplitProcessScene = await createSplitProcessScene()
  let foreignScene: SplitProcessScene | undefined
  let peer: QualificationClientHandle | undefined
  let client: SplitProcessClient | undefined
  let primary: unknown
  try {
    // ── Public help/usage never probes a Host and never starts a relay. ────
    const help = await scene.runAcpCli('help')
    expect(help.exit, 'acp --help exits 0').toEqual({ code: 0, signal: null })
    expect(help.stdout, 'acp --help lists stdio').toContain('stdio')
    expect(help.stderr, 'acp --help writes no stderr').toBe('')
    const bare = await scene.runAcpCli('bare')
    expect(bare.exit.code, 'bare acp refuses with exit 2').toBe(2)
    expect(bare.stdout, 'bare acp writes no stdout').toBe('')
    const session = await scene.runAcpCli('stdio-session')
    expect(session.exit.code, 'acp stdio --session refuses with exit 2').toBe(2)
    expect(session.stdout, 'the incompatible context writes no stdout').toBe('')
    const rootHelp = await scene.runAcpCli('root-help')
    expect(rootHelp.exit, 'root --help exits 0').toEqual({ code: 0, signal: null })
    expect(rootHelp.stdout.length, 'root --help carries its stable output').toBeGreaterThan(0)
    expect((await scene.publicScopeState()).hosts, 'help/usage starts no Host').toEqual([])

    // ── No Host: the command refuses before spawning the relay, with zero
    // stdout and the fixed missing-Host code. ──────────────────────────────
    const noHost = await scene.openAcpStdio()
    await noHost.drainOutput()
    const noHostTerminal = await noHost.waitTerminal(120_000)
    expect(exitOf(noHostTerminal), 'missing Host exit code').toEqual({ code: 3, signal: null })
    expect(stderrOf(noHostTerminal), 'missing Host refusal code').toContain('ACP_STDIO_HOST_NOT_READY')
    expectNoProtocolWire(noHostTerminal.facts, 'missing Host refusal')
    expect(noHostTerminal.facts?.relayPid, 'the missing-Host refusal captured no installed relay').toBeNull()
    await noHost.close()

    // ── Ready Host with the default-Off listener: no relay, fixed refusal. ──
    const host = await scene.startHost()
    const off = await scene.openAcpStdio(host)
    await off.drainOutput()
    const offTerminal = await off.waitTerminal(120_000)
    expect(exitOf(offTerminal), 'disabled listener exit code').toEqual({ code: 3, signal: null })
    expect(stderrOf(offTerminal), 'disabled listener refusal code').toContain('ACP_STDIO_LISTENER_DISABLED')
    expectNoProtocolWire(offTerminal.facts, 'disabled-listener refusal')
    expect(offTerminal.facts?.relayPid, 'the disabled-listener refusal captured no installed relay').toBeNull()
    await off.close()

    // A foreign isolated Profile with another real Host alive must still see
    // its OWN missing Host; it never borrows the sibling Scene's Host.
    foreignScene = await createSplitProcessScene()
    const foreign = await foreignScene.openAcpStdio()
    await foreign.drainOutput()
    const foreignTerminal = await foreign.waitTerminal(120_000)
    expect(exitOf(foreignTerminal), 'foreign Profile missing Host exit code').toEqual({ code: 3, signal: null })
    expect(stderrOf(foreignTerminal), 'foreign Profile reports HOST_NOT_READY').toContain('ACP_STDIO_HOST_NOT_READY')
    expectNoProtocolWire(foreignTerminal.facts, 'foreign Profile refusal')
    expect(foreignTerminal.facts?.relayPid, 'the foreign Profile captured no installed relay').toBeNull()
    expect((await foreignScene.publicScopeState()).hosts, 'foreign Profile never starts a Host').toEqual([])
    await foreign.close()

    // ── A real enabled listener; first prove the installed entry can be
    // missing without spawning a relay, then restore the exact bytes. ─────
    peer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
    expect(await scene.acpAccess(peer, true), 'the runtime listener is enabled').toMatchObject({ ok: true, status: 'enabled' })
    await scene.finishEntry(peer)
    peer = undefined
    const fault = await scene.setInstallationFault('acp-stdio-entry-absent')
    expect(fault.target, 'the fault targets the installed ACP stdio entry').toContain('dist/acp-stdio.mjs')
    const missing = await scene.openAcpStdio(host)
    await missing.drainOutput()
    const missingTerminal = await missing.waitTerminal(120_000)
    expect(exitOf(missingTerminal), 'missing installed entry exits 4').toEqual({ code: 4, signal: null })
    expect(stderrOf(missingTerminal), 'missing installed entry reports ENTRY_MISSING').toContain('ACP_STDIO_ENTRY_MISSING')
    expectNoProtocolWire(missingTerminal.facts, 'missing installed entry refusal')
    expect(missingTerminal.facts?.relayPid, 'the missing installed entry captured no installed relay').toBeNull()
    await missing.close()
    await scene.restoreInstallation()
    peer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
    expect(await scene.acpAccess(peer), 'the listener is still enabled after restoration').toMatchObject({ status: 'enabled' })
    await orderlyBridge(scene, host, 'the restored entry')

    // ── Mount the real TUI before the public transport journeys; it must stay
    // usable and the Host identity must survive every bridge/refusal. ──────
    const root = join(scene.workDir, 'stdio-tui')
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true, mode: 0o700 })
    client = await scene.startClient({
      label: 'acp-stdio-tui',
      cwd: makeProjectRoot(join(root, 'cwd')),
      home,
      cols: 120,
      rows: 40,
    })
    await waitForFrame(client, frame => frame.includes('❯'), 'the TUI composer')
    const sessionsBefore = new Set(await scene.sessionIds())
    const hostBefore = await scene.hostStatus(host)

    // A delayed Worker read must not lose the real bytes already written by the
    // Host: the one paused readable owner retains them until demand arrives.
    const delayedCarrier = await scene.openAcpRaw(host)
    const delayedWriter = delayedCarrier.writable.getWriter()
    await delayedWriter.write(Buffer.from(`${JSON.stringify({
      jsonrpc: '2.0', id: 77, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} },
    })}\n`))
    delayedWriter.releaseLock()
    await sleep(250)
    const delayedPeer = new AcpRawPeer(delayedCarrier)
    const delayedResponse = await delayedPeer.nextMessage(30_000)
    expect(delayedResponse.id, 'the delayed read receives the exact response id').toBe(77)
    expect(delayedResponse.result?.protocolVersion, 'the delayed read preserves the real ACP response').toBe(1)
    await delayedPeer.close()

    const bridge = await scene.openAcpStdio(host)
    const { facts: bridgeFacts } = await initializeBridge(bridge, 'the first public bridge', scene.scope.bundleVersion)
    const rawCarrier = await scene.openAcpRaw(host)
    const rawPeer = new AcpRawPeer(rawCarrier)
    expect((await rawPeer.initialize()).result?.protocolVersion, 'the sibling raw peer initializes ACP v1').toBe(1)
    await scene.probeAcpCarrierLive(rawCarrier, bridge)
    await rawPeer.close()
    // The TUI stays the ordinary live surface while the public bridge serves.
    await client.press('Ctrl+U')
    await client.type('bridge-still-live')
    await waitForFrame(client, frame => frame.includes('bridge-still-live'), 'the TUI draft after the bridge')
    await client.press('Ctrl+U')
    await bridge.endInput()
    const terminal = await bridge.waitTerminal(180_000)
    expect(terminal.kind, 'the public command exits naturally').toBe('exit')
    expect(exitOf(terminal), 'orderly client EOF exits 0').toEqual({ code: 0, signal: null })
    expectCompleteProtocolWire(terminal.facts, 'orderly public bridge')
    expect(terminal.facts?.relayPid, 'the same real relay owns the orderly terminal').toBe(bridgeFacts.relayPid)
    expect(terminal.facts?.parentPid, 'the same public parent owns the orderly terminal').toBe(bridgeFacts.parentPid)
    await bridge.close()
    const hostAfter = await scene.hostStatus(host)
    expect(hostAfter.localHost?.hostPid, 'the Host identity survives the bridge').toBe(hostBefore.localHost?.hostPid)
    expect(hostAfter.localHost?.instanceId).toBe(hostBefore.localHost?.instanceId)
    await waitForFrame(client, frame => frame.includes('❯'), 'the TUI composer after the bridge')

    // ── A real listener retirement while the client holds stdin open is not
    // an orderly EOF: the public command exits 4 with the fixed disconnect
    // class, and the unchanged Host still serves after re-enable. ────────────
    const held = await scene.openAcpStdio(host)
    const { connection: heldConnection, facts: heldFacts } = await initializeBridge(held, 'the held public bridge', scene.scope.bundleVersion)
    expect(await scene.acpAccess(peer, false), 'the listener is disabled under a held bridge').toMatchObject({
      ok: true,
      status: 'disabled',
    })
    const heldTerminal = await held.waitTerminal(180_000)
    expect(exitOf(heldTerminal).code, 'a real listener retirement exits 4').toBe(4)
    expect(stderrOf(heldTerminal), 'the disconnect carries the fixed host-disconnected class').toMatch(
      /ACP_STDIO_HOST_DISCONNECTED|ACP_STDIO_SOCKET_ERROR/u,
    )
    expectCompleteProtocolWire(heldTerminal.facts, 'host-disconnect public bridge')
    expect(heldTerminal.facts?.relayPid, 'the same held relay owns the disconnect terminal').toBe(heldFacts.relayPid)
    expect(heldTerminal.facts?.parentPid, 'the same held public parent owns the disconnect terminal').toBe(heldFacts.parentPid)
    await held.close()
    await heldConnection.closed.catch(() => undefined)
    expect(await scene.acpAccess(peer, true), 'the same Host re-enables after the disconnect').toMatchObject({
      ok: true,
      status: 'enabled',
    })
    await orderlyBridge(scene, host, 'the re-enabled public bridge')

    // ── A real downstream stdout failure exits 4 with the fixed EPIPE class,
    // leaves the Host/TUI untouched, and needs a fresh command afterward. ───
    const epipe = await scene.openAcpStdio(host)
    const { connection: epipeConnection } = await initializeBridge(epipe, 'the EPIPE public bridge', scene.scope.bundleVersion)
    await epipe.breakOutput()
    await Promise.race([
      epipeConnection.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      }).catch(() => undefined),
      sleep(10_000),
    ])
    const epipeTerminal = await epipe.waitTerminal(180_000)
    expect(exitOf(epipeTerminal), 'a broken downstream stdout exits 4').toEqual({ code: 4, signal: null })
    expect(stderrOf(epipeTerminal), 'the EPIPE class is fixed').toContain('ACP_STDIO_STDOUT_EPIPE')
    expect(epipeTerminal.facts?.wire.complete, 'the deliberately broken stdout tail is not claimed complete').toBe(false)
    await epipe.close()
    expect((await scene.hostStatus(host)).localHost?.hostPid, 'EPIPE never replaces the Host').toBe(hostBefore.localHost?.hostPid)
    await waitForFrame(client, frame => frame.includes('❯'), 'the TUI composer after EPIPE')

    // ── A parent-only SIGTERM is a real process terminal, never a fabricated
    // successful bridge; the Host/TUI are untouched. ───────────────────────
    const signalled = await scene.openAcpStdio(host)
    await initializeBridge(signalled, 'the signalled public bridge', scene.scope.bundleVersion)
    await signalled.signalParent('SIGTERM')
    const signalledTerminal = await signalled.waitTerminal(180_000)
    const signalledExit = exitOf(signalledTerminal)
    expect(signalledTerminal.kind, 'the parent-only SIGTERM produces a real exit terminal').toBe('exit')
    // The public PARENT is the installed `dsh` CLI, not the adapter relay.
    // The official DSH SIGTERM shutdown disposes the adapter and exits 0; the
    // adapter's own SIGTERM code 143 is internal to that child and is reaped by
    // this parent. The carrier's terminal is therefore the public parent's
    // exact production contract, and the relay group terminal is proven by
    // waitTerminal() after this assertion.
    expect(signalledExit, 'the public parent SIGTERM terminal').toEqual({ code: 0, signal: null })
    expectCompleteProtocolWire(signalledTerminal.facts, 'parent-SIGTERM public bridge')
    await signalled.close()
    expect((await scene.hostStatus(host)).localHost?.hostPid, 'the parent signal never touches the Host').toBe(hostBefore.localHost?.hostPid)
    await waitForFrame(client, frame => frame.includes('❯'), 'the TUI composer after the signal')

    // ── A replaced logical path is not a socket: the public command refuses
    // before a relay and the held listener serves again after restore. ──────
    const replaced = await scene.replaceAcpPath(host)
    expect(replaced.socket.isFile, 'the replaced logical path is a regular file').toBe(true)
    const unavailable = await scene.openAcpStdio(host)
    await unavailable.drainOutput()
    const unavailableTerminal = await unavailable.waitTerminal(120_000)
    expect(exitOf(unavailableTerminal), 'a non-socket logical path exits 3').toEqual({ code: 3, signal: null })
    expect(stderrOf(unavailableTerminal), 'the non-socket refusal is the fixed unavailable class').toContain('ACP_STDIO_LISTENER_UNAVAILABLE')
    expectNoProtocolWire(unavailableTerminal.facts, 'non-socket refusal')
    expect(unavailableTerminal.facts?.relayPid, 'the non-socket refusal captured no installed relay').toBeNull()
    await unavailable.close()
    const restored = await scene.restoreAcpPath(host)
    expect(restored.socket.isSocket, 'the exact live socket is restored').toBe(true)
    expect((await scene.hostStatus(host)).localHost?.hostPid, 'the path refusal never replaces the Host').toBe(hostBefore.localHost?.hostPid)
    await orderlyBridge(scene, host, 'the restored logical path')

    // ── Official Host stop while stdin is held is a true disconnect, not an
    // orderly EOF. The stopped Host is terminal; a fresh generation serves. ──
    await client.exitGracefully()
    client = undefined
    await scene.finishEntry(peer)
    peer = undefined
    const sessionsAfter = new Set(await scene.sessionIds())
    expect([...sessionsAfter].filter(id => !sessionsBefore.has(id)), 'the stdio journeys create no Session').toEqual([])
    const stopBridge = await scene.openAcpStdio(host)
    await initializeBridge(stopBridge, 'the Host-stop public bridge', scene.scope.bundleVersion)
    await scene.stopHost(host)
    const stopTerminal = await stopBridge.waitTerminal(180_000)
    expect(exitOf(stopTerminal).code, 'the Host stop closes the public bridge with exit 4').toBe(4)
    expect(stderrOf(stopTerminal), 'the Host stop is a true disconnect').toMatch(
      /ACP_STDIO_HOST_DISCONNECTED|ACP_STDIO_SOCKET_ERROR/u,
    )
    expectCompleteProtocolWire(stopTerminal.facts, 'Host-stop public bridge')
    await stopBridge.close()
    await scene.assertEntrySeatsFree()

    const cold = await scene.startHost()
    peer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
    expect(await scene.acpAccess(peer, true), 'the fresh Host enables the listener').toMatchObject({ ok: true, status: 'enabled' })
    await orderlyBridge(scene, cold, 'the fresh Host public bridge')
    await scene.finishEntry(peer)
    peer = undefined
    await scene.stopHost(cold)
  } catch (error) {
    primary = error
    throw error
  } finally {
    if (peer !== undefined) {
      try { await scene.finishEntry(peer) } catch { /* the Scene backstop owns the refuse path */ }
    }
    if (client !== undefined) {
      try { await client.exitGracefully() } catch { /* the Scene backstop owns the refuse path */ }
    }
    const results = await Promise.allSettled([
      scene.dispose(),
      ...(foreignScene === undefined ? [] : [foreignScene.dispose()]),
    ])
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failures.length > 0) {
      throw new AggregateError([...(primary === undefined ? [] : [primary]), ...failures.map(failure => failure.reason)],
        'ACP stdio bridge: test failure and Scene cleanup failure')
    }
  }
})

