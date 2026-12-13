/**
 * Split-process business anchor: the persisted ACP next-start preference and
 * the real page's runtime control.
 *
 * The REAL `/acp` page writes `pi-tui-acp-preferences.autoStart` through the
 * official revision-checked settings writer. The first generation's runtime
 * host stays disabled and the SAME Host remains alive; the NEXT cold Host
 * applies the preference independently. On that cold On generation the same
 * page controls the live listener through its risk-confirmed Disable, Cancel
 * and Enable actions while the Peer keeps its own route. The initial state and
 * profile-isolation owner cover default Off.
 */

import { existsSync, lstatSync, mkdirSync } from 'node:fs'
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

async function waitForPresent(path: string, label: string, timeoutMs = 60_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (existsSync(path)) return
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: path never appeared: ${path}`)
    await sleep(50)
  }
}

async function waitForGone(path: string, label: string, timeoutMs = 60_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (!existsSync(path)) return
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: path is still present: ${path}`)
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

async function writePreferenceFromPage(
  client: SplitProcessClient,
  scene: SplitProcessScene,
  peer: QualificationClientHandle,
  target: 'On' | 'Off',
  label: string,
): Promise<void> {
  await selectRow(client, 'Start automatically')
  await client.press('Enter')
  await waitForFrame(client, frame => frame.includes('Choose the value the next Host start applies:'), `${label}: choice opens`)
  await selectRow(client, target)
  await client.press('Enter')
  await waitForFrame(client, frame => /Confirm save \[Enter\]/u.test(frame), `${label}: Confirm save is painted`)
  await client.press('Enter')
  await waitForFrame(client, frame => /Refresh \[R\]/u.test(frame), `${label}: the page settles after save`)
  const read = await scene.acpAutoStart(peer)
  expect(read.ok, `${label}: preference readback succeeds`).toBe(true)
  expect(read.autoStart, `${label}: preference readback is ${target}`).toBe(target === 'On')
  expect(read.userOverridden, `${label}: the page wrote a USER override`).toBe(true)
}

async function leaveSettings(client: SplitProcessClient): Promise<void> {
  for (let step = 0; step < 5; step += 1) {
    const frame = await client.text()
    if (!frame.includes('Settings ·')) break
    const before = frame
    await client.press('Escape')
    await waitForFrame(client, next => next !== before, `Settings Esc step ${String(step + 1)}`)
  }
  expect((await client.text()).includes('Settings ·'), 'the Settings workspace closes with the real Esc ladder').toBe(false)
}

test('the page writes the next-start preference without touching the live listener and the next cold Host applies it', async () => {
  const sceneA = await createSplitProcessScene()
  let client: SplitProcessClient | undefined
  let peer: QualificationClientHandle | undefined
  let coldClient: SplitProcessClient | undefined
  let coldPeer: QualificationClientHandle | undefined
  let primary: unknown
  try {
    const hostA = await sceneA.startHost()
    const root = join(sceneA.workDir, 'startup-preference')
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true, mode: 0o700 })
    const cwd = makeProjectRoot(join(root, 'cwd'))
    client = await sceneA.startClient({ label: 'acp-preference-tui', cwd, home, cols: 120, rows: 40 })
    peer = (await sceneA.startQualificationClients({ mode: 'peer-acp' }))[0]!
    const endpointA = endpointPath(sceneA)
    const hostBefore = await sceneA.hostStatus(hostA)
    const sessionsBefore = new Set(await sceneA.sessionIds())
    expect(await sceneA.acpAutoStart(peer), 'the default preference starts Off').toMatchObject({
      ok: true,
      autoStart: false,
      userOverridden: false,
    })

    // Opening the typed /acp deep link paints the page but binds no socket and
    // writes no preference.
    expect(existsSync(endpointA), 'a default-Off Host has no endpoint').toBe(false)
    await client.submit('/acp')
    await waitForFrame(client, frame => frame.includes('Settings · Host · ACP access'), 'the /acp page mounts')
    await waitForFrame(client, frame => /Listener\s+Disabled/u.test(frame), 'the runtime listener is disabled')
    expect(existsSync(endpointA), 'opening /acp binds no socket').toBe(false)
    expect(await sceneA.acpAutoStart(peer), 'opening /acp writes no preference').toMatchObject({
      ok: true,
      autoStart: false,
      userOverridden: false,
    })

    // Write On through the real page; the save keeps the SAME Host and
    // dispatches zero runtime writes.
    await writePreferenceFromPage(client, sceneA, peer, 'On', 'page On')
    expect(existsSync(endpointA), 'saving On does not bind the live listener').toBe(false)
    expect(await sceneA.acpAccess(peer), 'saving On leaves the runtime disabled').toMatchObject({ status: 'disabled' })
    const hostAfter = await sceneA.hostStatus(hostA)
    expect(hostAfter.localHost?.hostPid, 'the preference saves keep the same Host PID').toBe(hostBefore.localHost?.hostPid)
    expect(hostAfter.localHost?.instanceId).toBe(hostBefore.localHost?.instanceId)

    await leaveSettings(client)
    await client.exitGracefully()
    client = undefined
    await sceneA.finishEntry(peer)
    peer = undefined
    await sceneA.stopHost(hostA)

    // Cold A applies On: the listener binds before Ready and serves.
    const coldA: SplitProcessHostHandle = await sceneA.startHost()
    const coldHostBefore = await sceneA.hostStatus(coldA)
    await waitForPresent(endpointA, 'the cold On preference binds the endpoint')
    const coldRaw = new AcpRawPeer(await sceneA.openAcpRaw(coldA))
    expect((await coldRaw.initialize()).result?.protocolVersion, 'the cold On endpoint serves ACP v1').toBe(1)
    await coldRaw.close()
    coldPeer = (await sceneA.startQualificationClients({ mode: 'peer-acp' }))[0]!
    const coldPeerHandle = coldPeer
    expect(await sceneA.acpAutoStart(coldPeerHandle), 'the cold Host reads the persisted On preference').toMatchObject({
      ok: true,
      autoStart: true,
      userOverridden: true,
    })
    expect(await sceneA.acpAccess(coldPeerHandle), 'the cold Host runtime is enabled').toMatchObject({ status: 'enabled' })

    // ── The real TUI enters Host Rows → ACP access (NOT the typed deep link)
    // and paints the true persisted On + live Enabled. The page's own Disable
    // confirmation retires the held peer; Enable restores it without a second
    // preference write. ─────────────────────────────────────────────────────
    const coldRoot = join(sceneA.workDir, 'startup-cold-tui')
    const coldHome = join(coldRoot, 'home')
    mkdirSync(coldHome, { recursive: true, mode: 0o700 })
    coldClient = await sceneA.startClient({
      label: 'acp-cold-preference-tui',
      cwd: makeProjectRoot(join(coldRoot, 'cwd')),
      home: coldHome,
      cols: 120,
      rows: 40,
    })
    await coldClient.submit('/settings')
    await waitForFrame(coldClient, frame => frame.includes('Settings · Categories'), 'cold Settings root')
    await selectRow(coldClient, 'Host')
    await coldClient.press('Enter')
    await waitForFrame(coldClient, frame => frame.includes('Settings · Host · Rows'), 'cold Host Rows')
    await selectRow(coldClient, 'ACP access')
    await coldClient.press('Enter')
    await waitForFrame(coldClient, frame => frame.includes('Settings · Host · ACP access'), 'cold ACP page')
    await waitForFrame(coldClient, frame => /Listener\s+Enabled/u.test(frame), 'cold page paints the live Enabled state')
    await waitForFrame(coldClient, frame => /Start automatically\s+On\b/u.test(frame), 'cold page paints the persisted On')
    const held = new AcpRawPeer(await sceneA.openAcpRaw(coldA))
    expect((await held.initialize()).result?.protocolVersion, 'the cold page Host holds a real ACP peer').toBe(1)
    const enabledInfo = lstatSync(endpointA)
    expect(enabledInfo.isSocket(), 'the enabled endpoint is a socket').toBe(true)
    expect(enabledInfo.mode & 0o777, 'the enabled endpoint is 0600').toBe(0o600)

    // Stage Disable → the risk copy → Escape Cancel keeps the SAME live socket
    // inode and the held peer answerable; no write is dispatched.
    await selectRow(coldClient, 'Disable ACP')
    await coldClient.press('Enter')
    await waitForFrame(coldClient, frame => /Confirm \[Enter\]/u.test(frame) && /disconnect/iu.test(frame),
      'cold page Disable confirmation')
    await coldClient.press('Escape')
    await waitForFrame(coldClient, frame => /Listener\s+Enabled/u.test(frame), 'cold page Cancel returns to enabled')
    const cancelledInfo = lstatSync(endpointA)
    expect(cancelledInfo.dev, 'Cancel keeps the same socket device').toBe(enabledInfo.dev)
    expect(cancelledInfo.ino, 'Cancel keeps the same live socket inode').toBe(enabledInfo.ino)
    expect((await held.initialize()).error, 'the held cold peer still answers after Cancel').toBeDefined()
    expect(await sceneA.acpAccess(coldPeerHandle), 'the Peer still reads enabled after Cancel').toMatchObject({ status: 'enabled' })

    // Stage again and confirm: the real socket retires and the held peer closes.
    await selectRow(coldClient, 'Disable ACP')
    await coldClient.press('Enter')
    await waitForFrame(coldClient, frame => /Confirm \[Enter\]/u.test(frame),
      'cold page Disable confirmation')
    await coldClient.press('Enter')
    await waitForGone(endpointA, 'the cold page Disable retires the endpoint')
    expect((await held.waitTerminal(60_000)).kind, 'the held cold peer observes the socket close').toBe('socket-close')
    await waitForFrame(coldClient, frame => /Listener\s+Disabled/u.test(frame), 'cold page paints Disabled')
    expect(await sceneA.acpAccess(coldPeerHandle), 'the Peer reads the confirmed disabled state').toMatchObject({ status: 'disabled' })
    await selectRow(coldClient, 'Enable ACP')
    await coldClient.press('Enter')
    await waitForFrame(coldClient, frame => /Listener\s+Enabled/u.test(frame), 'cold page re-enables the listener')
    await waitForPresent(endpointA, 'the cold page re-enabled endpoint')
    const reenabledRaw = new AcpRawPeer(await sceneA.openAcpRaw(coldA))
    expect((await reenabledRaw.initialize()).result?.protocolVersion, 'the cold page re-enabled endpoint serves').toBe(1)
    await reenabledRaw.close()
    expect(await sceneA.acpAutoStart(coldPeerHandle), 'the page toggles did not rewrite the On preference').toMatchObject({
      autoStart: true,
      userOverridden: true,
    })
    expect(await sceneA.acpAccess(coldPeerHandle), 'the page Enable restored the live listener').toMatchObject({ status: 'enabled' })

    // ── A selected Off save persists Off but leaves the SAME live listener
    // enabled; leaving and re-entering the page re-reads the fresh projection.
    await selectRow(coldClient, 'Start automatically')
    await coldClient.press('Enter')
    await waitForFrame(coldClient, frame => frame.includes('Choose the value the next Host start applies:'),
      'cold page preference choice')
    await selectRow(coldClient, 'Off')
    await coldClient.press('Enter')
    await waitForFrame(coldClient, frame => /Confirm save \[Enter\]/u.test(frame), 'cold page Confirm save')
    await coldClient.press('Enter')
    await waitForFrame(coldClient, frame => /Refresh \[R\]/u.test(frame), 'cold page settles after Off save')
    expect(await sceneA.acpAutoStart(coldPeerHandle), 'the cold page persisted Off').toMatchObject({
      ok: true,
      autoStart: false,
      userOverridden: true,
    })
    expect(await sceneA.acpAccess(coldPeerHandle), 'saving Off keeps the live listener enabled').toMatchObject({ status: 'enabled' })
    await coldClient.press('Escape')
    await waitForFrame(coldClient, frame => frame.includes('Settings · Host · Rows'), 'cold page Back to Host Rows')
    await selectRow(coldClient, 'ACP access')
    await coldClient.press('Enter')
    await waitForFrame(coldClient, frame => frame.includes('Settings · Host · ACP access'), 'cold ACP page re-entry')
    await waitForFrame(coldClient, frame => /Listener\s+Enabled/u.test(frame), 'fresh page reads Enabled')
    await waitForFrame(coldClient, frame => /Start automatically\s+Off\b/u.test(frame), 'fresh page reads the persisted Off')
    const coldHostAfter = await sceneA.hostStatus(coldA)
    expect(coldHostAfter.localHost?.hostPid, 'the page controls keep the same Host PID').toBe(coldHostBefore.localHost?.hostPid)
    expect(coldHostAfter.localHost?.instanceId, 'the page controls keep the same Host instance').toBe(coldHostBefore.localHost?.instanceId)
    await leaveSettings(coldClient)
    await coldClient.exitGracefully()
    coldClient = undefined
    await sceneA.finishEntry(coldPeerHandle)
    coldPeer = undefined
    await sceneA.stopHost(coldA)

    // The next cold Host applies Off and binds nothing.
    const coldOff = await sceneA.startHost()
    expect((await sceneA.acpEndpointFacts(coldOff)).socket.present, 'the cold Off Host binds no endpoint').toBe(false)
    await sceneA.stopHost(coldOff)
    const sessionsAfter = new Set(await sceneA.sessionIds())
    expect([...sessionsAfter].filter(id => !sessionsBefore.has(id)), 'the preference and runtime pages create no Session').toEqual([])

    // The initial state and profile-isolation owner already prove default Off;
    // no second redundant Scene is installed here.
  } catch (error) {
    primary = error
    throw error
  } finally {
    if (peer !== undefined) {
      try { await sceneA.finishEntry(peer) } catch { /* the Scene backstop owns the refuse path */ }
    }
    if (client !== undefined) {
      try { await client.exitGracefully() } catch { /* the Scene backstop owns the refuse path */ }
    }
    if (coldPeer !== undefined) {
      try { await sceneA.finishEntry(coldPeer) } catch { /* the Scene backstop owns the refuse path */ }
    }
    if (coldClient !== undefined) {
      try { await coldClient.exitGracefully() } catch { /* the Scene backstop owns the refuse path */ }
    }
    const results = await Promise.allSettled([sceneA.dispose()])
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failures.length > 0) {
      throw new AggregateError([...(primary === undefined ? [] : [primary]), ...failures.map(failure => failure.reason)],
        'ACP startup preference: test failure and Scene cleanup failure')
    }
  }
})

test('a cold On preference fails soft on an owned foreign occupant and the same Host repairs', async () => {
  const scene = await createSplitProcessScene()
  let peer: QualificationClientHandle | undefined
  let primary: unknown
  try {
    // Seed On through the real authenticated Peer route, then stop the seed
    // generation so the NEXT cold Host is the one applying it.
    const seed = await scene.startHost()
    peer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
    expect(await scene.acpAutoStart(peer, true), 'the seed writes the On preference').toMatchObject({
      ok: true,
      autoStart: true,
      readBack: true,
    })
    await scene.finishEntry(peer)
    peer = undefined
    await scene.stopHost(seed)

    const kind = process.platform === 'darwin' ? 'unsafe-root-symlink' : 'regular-file'
    const occupant = await scene.prepareAcpOccupant(kind)
    expect(occupant.occupant?.kind, 'the cold-boot fixture is the owned foreign occupant').toBe(kind)
    if (kind === 'regular-file') {
      expect(occupant.socket.isFile, 'the Linux occupant is a regular file').toBe(true)
      expect(occupant.socket.uid, 'the Linux occupant is owned by this uid').toBe(process.getuid?.())
    } else {
      expect(occupant.root.isSymbolicLink, 'the Darwin occupant is an unsafe root symlink').toBe(true)
      expect(occupant.socket.present, 'the unsafe root holds no endpoint').toBe(false)
    }

    // The cold On Host must still reach Ready, emit ONE bounded failsoft
    // diagnostic for THIS boot, and leave the foreign material untouched.
    const cold = await scene.startHost()
    const diagnostic = await scene.waitEntryRecord(cold, { m4a0: 'diagnostic', code: 'acp-autostart-unavailable' }, 60_000)
    const failsoftDiagnostics = (await scene.entryRecords(cold)).filter(record =>
      record.m4a0 === 'diagnostic' && record.code === 'acp-autostart-unavailable')
    expect(failsoftDiagnostics, 'this boot emits exactly ONE bounded failsoft diagnostic').toHaveLength(1)
    expect(failsoftDiagnostics[0]!.pid, 'the unique failsoft belongs to the current boot').toBe(diagnostic.pid)
    expect(diagnostic.pid, 'the failsoft names the current boot PID').toBe(cold.ready.localHost?.hostPid)
    expect(['controller-missing', 'mutation-failed', 'not-enabled'],
      'the failsoft category is bounded').toContain(diagnostic.failure)
    expect(diagnostic.error, 'the failsoft carries no exception text').toBeUndefined()
    peer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
    expect(await scene.acpAccess(peer), 'the official runtime state is disabled').toMatchObject({ ok: true, status: 'disabled' })
    const afterBoot = await scene.acpEndpointFacts(cold)
    if (kind === 'regular-file') {
      expect(afterBoot.socket.isFile, 'the Linux occupant is still a regular file').toBe(true)
      expect(afterBoot.socket.dev, 'the Linux occupant keeps its device').toBe(occupant.socket.dev)
      expect(afterBoot.socket.ino, 'the Linux occupant keeps its inode').toBe(occupant.socket.ino)
      expect(afterBoot.socket.size, 'the Linux occupant keeps its exact bytes').toBe(occupant.socket.size)
    } else {
      expect(afterBoot.root.isSymbolicLink, 'the unsafe root is still the same symlink').toBe(true)
      expect(afterBoot.socket.present, 'the Host wrote nothing through the unsafe root').toBe(false)
    }

    // Repair only the owned fixture; the SAME Host then enables and serves.
    const released = await scene.releaseAcpOccupant(kind)
    expect(released.released, 'the owned cold-boot fixture is released').toBe(true)
    expect(await scene.acpAccess(peer, true), 'the repaired Host enables the listener').toMatchObject({
      ok: true,
      status: 'enabled',
    })
    const endpoint = (await scene.acpEndpointFacts(cold)).endpoint
    await waitForPresent(endpoint, 'the repaired endpoint')
    const raw = new AcpRawPeer(await scene.openAcpRaw(cold))
    expect((await raw.initialize()).result?.protocolVersion, 'the repaired endpoint serves ACP v1').toBe(1)
    await raw.close()

    // A Peer settings write while enabled is a separate generated route: it
    // must persist Off WITHOUT retiring the live listener.
    expect(await scene.acpAutoStart(peer, false), 'the Peer writes Off while enabled').toMatchObject({
      ok: true,
      autoStart: false,
      readBack: true,
    })
    expect(await scene.acpAccess(peer), 'the listener stays enabled after the Off write').toMatchObject({
      ok: true,
      status: 'enabled',
    })
    const fresh = new AcpRawPeer(await scene.openAcpRaw(cold))
    expect((await fresh.initialize()).result?.protocolVersion, 'the listener still serves after the Off write').toBe(1)
    await fresh.close()
    expect(await scene.acpAccess(peer, false), 'the final Disable retires the endpoint').toMatchObject({ status: 'disabled' })
    await waitForGone(endpoint, 'the disabled repaired endpoint')
    await scene.finishEntry(peer)
    peer = undefined
    await scene.stopHost(cold)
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
        throw new AggregateError([primary, cleanupError], 'ACP startup failsoft: test failure and Scene cleanup failure')
      }
      throw cleanupError
    }
  }
})
