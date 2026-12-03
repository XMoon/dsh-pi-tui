/**
 * Split-process business anchor: ACP runtime control through the real surface.
 *
 * The real `/acp` Settings page drives the same Host-entry controller the
 * private authenticated Peer reaches through the official Remote contract. The
 * page's risk confirmation owns the destructive transition, Cancel keeps the
 * live socket/peer, and neither path replaces the Host or creates a Session.
 */

import { existsSync, mkdirSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type QualificationClientHandle,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { makeProjectRoot } from '../../../support/split-process-skills-ui.ts'
import { AcpRawPeer } from '../../../support/split-acp-client.ts'

function endpointPath(scene: SplitProcessScene): string {
  return process.platform === 'darwin'
    ? join('/private/tmp', `dpt-${String(process.getuid?.())}-${scene.scope.scopeId.slice(0, 40)}`, 'acp.sock')
    : join(scene.scopeDir, 'acp.sock')
}

async function waitForGone(path: string, label: string, timeoutMs = 60_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (!existsSync(path)) return
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: path is still present: ${path}`)
    await sleep(50)
  }
}

async function waitForPresent(path: string, label: string, timeoutMs = 60_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (existsSync(path)) return
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: path never appeared: ${path}`)
    await sleep(50)
  }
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

async function selectRow(client: SplitProcessClient, text: string): Promise<string> {
  for (let step = 0; step < 10; step += 1) {
    const frame = await client.text()
    const focused = frame.split('\n').find(line => line.includes(text) && /(?:^|\s)>/u.test(line))
    if (focused !== undefined) return frame
    const before = frame
    await client.press('Down')
    await waitForFrame(client, next => next !== before, `${text} focus step ${String(step + 1)}`)
  }
  throw new Error(`the page never focused the ${JSON.stringify(text)} row`)
}

function mutationStartCount(records: Array<Record<string, any>>): number {
  return records.filter(record => record.m4a0 === 'qualification' && record.op === 'acp-mutation-start').length
}

async function waitForNewMutationStart(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  before: number,
  timeoutMs = 60_000,
): Promise<void> {
  const started = Date.now()
  for (;;) {
    const records = await scene.entryRecords(host)
    if (mutationStartCount(records) > before) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error('the controller never entered a NEW accepted ACP mutation')
    }
    await sleep(50)
  }
}

test('the real /acp page controls the live listener while the Peer keeps its own route', async () => {
  const scene = await createSplitProcessScene()
  let client: SplitProcessClient | undefined
  let peer: QualificationClientHandle | undefined
  let primary: unknown
  try {
    const host = await scene.startHost()
    const root = join(scene.workDir, 'runtime-control')
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true, mode: 0o700 })
    const cwd = makeProjectRoot(join(root, 'cwd'))
    client = await scene.startClient({ label: 'acp-runtime-tui', cwd, home, cols: 120, rows: 40 })
    peer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
    const endpoint = endpointPath(scene)
    const hostBefore = await scene.hostStatus(host)
    const sessionsBefore = new Set(await scene.sessionIds())
    expect(existsSync(endpoint), 'a default-Off Host has no endpoint').toBe(false)
    expect(await scene.acpAutoStart(peer), 'the default preference is Off').toMatchObject({
      ok: true,
      autoStart: false,
      userOverridden: false,
    })

    // ── Opening /acp is a typed Settings deep link: it paints the page but
    // binds no socket and writes no preference. ─────────────────────────────
    await client.submit('/acp')
    await waitForFrame(client, frame => frame.includes('Settings · Host · ACP access'), 'the /acp page mounts')
    await waitForFrame(client, frame => /Listener\s+Disabled/u.test(frame), 'the listener reads disabled')
    expect(existsSync(endpoint), 'opening /acp binds no socket').toBe(false)
    expect(await scene.acpAutoStart(peer), 'opening /acp writes no preference').toMatchObject({ autoStart: false })

    // ── The painted Enable action reaches the same controller the Peer reads. ─
    await selectRow(client, 'Enable ACP')
    await client.press('Enter')
    await waitForFrame(client, frame => /Listener\s+Enabled/u.test(frame), 'the page paints the enabled listener')
    await waitForPresent(endpoint, 'the page-enabled endpoint')
    expect(await scene.acpAccess(peer), 'the Peer reads the page-enabled state').toMatchObject({ ok: true, status: 'enabled' })
    const enabledInfo = lstatSync(endpoint)
    expect(enabledInfo.isSocket(), 'the enabled endpoint is a socket').toBe(true)
    expect(enabledInfo.mode & 0o777, 'the enabled endpoint is 0600').toBe(0o600)
    const held = new AcpRawPeer(await scene.openAcpRaw(host))
    expect((await held.initialize()).result?.protocolVersion, 'the page-enabled endpoint serves ACP v1').toBe(1)

    // ── Stage Disable → the risk copy → Escape Cancel keeps the held peer and
    // the SAME live socket inode; no write is dispatched. ───────────────────
    await selectRow(client, 'Disable ACP')
    await client.press('Enter')
    await waitForFrame(client, frame => /Confirm \[Enter\]/u.test(frame) && /disconnect/iu.test(frame),
      'the disable risk copy and Confirm affordance are painted')
    await client.press('Escape')
    await waitForFrame(client, frame => /Listener\s+Enabled/u.test(frame), 'Cancel returns to the enabled ready page')
    const cancelledInfo = lstatSync(endpoint)
    expect(cancelledInfo.dev, 'Cancel keeps the same socket device').toBe(enabledInfo.dev)
    expect(cancelledInfo.ino, 'Cancel keeps the same live socket inode').toBe(enabledInfo.ino)
    expect((await held.initialize()).error, 'the held peer still answers after Cancel').toBeDefined()
    expect(await scene.acpAccess(peer), 'the Peer still reads enabled after Cancel').toMatchObject({ status: 'enabled' })

    // ── Stage again and confirm: the real socket retires, the held peer closes,
    // and the same Host/TUI remain. ─────────────────────────────────────────
    await selectRow(client, 'Disable ACP')
    await client.press('Enter')
    await waitForFrame(client, frame => /Confirm \[Enter\]/u.test(frame),
      'the disable confirmation is painted')
    await client.press('Enter')
    await waitForGone(endpoint, 'the confirmed page disable retires the endpoint')
    const heldTerminal = await held.waitTerminal(60_000)
    expect(heldTerminal.kind, 'the held peer observes the real socket close').toBe('socket-close')
    await waitForFrame(client, frame => /Listener\s+Disabled/u.test(frame), 'the page paints the disabled listener')
    expect(await scene.acpAccess(peer), 'the Peer reads the confirmed disabled state').toMatchObject({ status: 'disabled' })
    const hostAfter = await scene.hostStatus(host)
    expect(hostAfter.localHost?.hostPid, 'the confirmed toggle keeps the same Host PID').toBe(hostBefore.localHost?.hostPid)
    expect(hostAfter.localHost?.instanceId, 'the confirmed toggle keeps the same Host instance').toBe(hostBefore.localHost?.instanceId)
    const sessionsAfter = new Set(await scene.sessionIds())
    expect([...sessionsAfter].filter(id => !sessionsBefore.has(id)), 'opening/toggling the page creates no Session').toEqual([])

    // ── The private Peer independently controls the SAME controller. ────────
    expect(await scene.acpAccess(peer, true), 'the Peer enables the listener').toMatchObject({ ok: true, status: 'enabled' })
    await waitForPresent(endpoint, 'the Peer-enabled endpoint')
    const peerRaw = new AcpRawPeer(await scene.openAcpRaw(host))
    expect((await peerRaw.initialize()).result?.protocolVersion, 'the Peer-enabled endpoint serves ACP v1').toBe(1)
    await peerRaw.close()
    expect(await scene.acpAccess(peer, false), 'the Peer disables the listener').toMatchObject({ status: 'disabled' })
    await waitForGone(endpoint, 'the Peer-disabled endpoint')

    // ── Leave the Settings workspace through the real Esc ladder, then exit
    // the ordinary TUI normally. ───────────────────────────────────────────
    for (let step = 0; step < 5; step += 1) {
      const frame = await client.text()
      if (!frame.includes('Settings ·')) break
      const before = frame
      await client.press('Escape')
      await waitForFrame(client, next => next !== before, `Settings Esc step ${String(step + 1)}`)
    }
    expect((await client.text()).includes('Settings ·'), 'the Settings workspace closes with the Esc ladder').toBe(false)
    await client.exitGracefully()
    client = undefined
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
    if (client !== undefined) {
      try { await client.exitGracefully() } catch { /* the Scene backstop owns the refuse path */ }
    }
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) {
        throw new AggregateError([primary, cleanupError], 'ACP runtime control: test failure and Scene cleanup failure')
      }
      throw cleanupError
    }
  }
})

test('an accepted ACP mutation interrupted by a real Host-first stop keeps a truthful terminal', async () => {
  const scene = await createSplitProcessScene()
  let peer: QualificationClientHandle | undefined
  let primary: unknown
  try {
    const host = await scene.startHost({ acpMutationBarrier: true })
    peer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
    const hostBefore = await scene.hostStatus(host)
    expect(await scene.acpAccess(peer, true), 'the Peer enables the listener').toMatchObject({ ok: true, status: 'enabled' })
    const held = new AcpRawPeer(await scene.openAcpRaw(host))
    expect((await held.initialize()).result?.protocolVersion, 'the held raw peer initializes ACP v1').toBe(1)

    // ── Re-arm the released barrier and dispatch a real Disable. The NEW
    // mutation-start record is the only proof that the controller is inside an
    // accepted mutation; the earlier Enable record must not satisfy it. ──────
    const beforeCount = mutationStartCount(await scene.entryRecords(host))
    await scene.rearmAcpMutationBarrier(host)
    const requestId = `acp-mutation-${String(Date.now())}`
    await scene.qualificationControl(peer, {
      op: 'qualification-acp-access',
      requestId,
      acpEnabled: false,
    })
    await waitForNewMutationStart(scene, host, beforeCount)

    // The Host-first SIGTERM must be admitted while the real mutation barrier is
    // still pending. The pending Peer control is then settled by the actual Host
    // stop, not abandoned first to make the timing easier.
    await scene.signalEntry(host, 'SIGTERM')
    await scene.waitEntryRecord(host, { m4a0: 'stop-requested' }, 60_000)
    await scene.releaseAcpMutationBarrier(host)

    const terminal = await scene.finishEntry(host)
    const peerRecords = await scene.entryRecords(peer)
    const pendingRecord = peerRecords.find(record => record.m4a0 === 'qualification'
      && record.op === 'acp-access' && record.requestId === requestId)
    expect(pendingRecord, 'the pending Peer control produced an actual correlated record').toBeDefined()
    expect(typeof pendingRecord!.ok, 'the correlated Peer result has a real outcome').toBe('boolean')
    const peerTerminal = await scene.finishEntry(peer)
    peer = undefined
    expect(['normal-exit', 'failure-after-ready'], 'the Peer terminal is the actual clean or proven stopped-Host outcome')
      .toContain(peerTerminal.outcome)
    if (peerTerminal.outcome === 'failure-after-ready') {
      expect(peerTerminal.exit, 'the proven stopped-Host failure is the actual nonzero exit').toEqual({ code: 1, signal: null })
    } else {
      expect(peerTerminal.exit, 'the ordinary Peer exit is clean').toEqual({ code: 0, signal: null })
    }
    expect(terminal.exit, 'the Host-first stop exits normally').toEqual({ code: 0, signal: null })
    expect(terminal.readyEmitted, 'the stopped Host had reached Ready').toBe(true)
    const records = await scene.entryRecords(host)
    expect(records.filter(record => record.m4a0 === 'ready').length, 'no spurious Ready/restart').toBe(1)
    expect(records.filter(record => record.m4a0 === 'stop-requested').length, 'exactly one real stop request').toBe(1)
    expect(records.filter(record => record.m4a0 === 'cleanup-failure'), 'no cleanup failure').toEqual([])
    expect(host.ready.localHost?.hostPid, 'the same Host generation owns the terminal').toBe(hostBefore.localHost?.hostPid)
    expect((await scene.acpEndpointFacts(host)).socket.present, 'the stopped Host retires the endpoint').toBe(false)
    const heldTerminal = await held.waitTerminal(60_000)
    expect(heldTerminal.kind, 'the held raw peer observes the real socket retirement').toBe('socket-close')
    await scene.assertEntrySeatsFree()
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
        throw new AggregateError([primary, cleanupError], 'ACP interrupted mutation: test failure and Scene cleanup failure')
      }
      throw cleanupError
    }
  }
})
