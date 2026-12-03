/**
 * Split-process business anchor: the Host-owned ACP listener lifecycle.
 *
 * Every fact comes from the real packed Host and its real endpoint: the
 * listener binds before Ready only when the persisted preference is On, a stop
 * admitted in that window publishes no registry, real peers share independent
 * request ids, capacity is enforced without touching siblings, and the one
 * accepted bound generation retires its endpoint on normal stop.
 */

import { existsSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type AcpEndpointFacts,
  type HostAttemptHandle,
  type QualificationClientHandle,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { makeProjectRoot } from '../../../support/split-process-skills-ui.ts'
import { AcpRawPeer } from '../../../support/split-acp-client.ts'

async function waitForGone(path: string, label: string, timeoutMs = 60_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (!existsSync(path)) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: path is still present: ${path}`)
    }
    await sleep(50)
  }
}

async function waitForPresent(path: string, label: string, timeoutMs = 60_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (existsSync(path)) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: path never appeared: ${path}`)
    }
    await sleep(50)
  }
}

function expectPrivateSocket(endpoint: string, scopeDir: string): void {
  const socketInfo = lstatSync(endpoint)
  expect(socketInfo.isSocket(), `${endpoint} must be a socket`).toBe(true)
  expect(socketInfo.uid, `${endpoint} must be owned by the current uid`).toBe(process.getuid?.())
  expect(socketInfo.mode & 0o777, `${endpoint} must be 0600`).toBe(0o600)
  const scopeInfo = lstatSync(scopeDir)
  if (process.platform === 'linux') {
    expect(scopeInfo.mode & 0o777, `${scopeDir} must be 0700`).toBe(0o700)
  }
}

function expectPrivateRoot(facts: AcpEndpointFacts): void {
  expect(facts.root.present, 'the ACP root exists').toBe(true)
  expect(facts.root.isDirectory, 'the ACP root is a real directory').toBe(true)
  expect(facts.root.isSymbolicLink, 'the ACP root is never a symlink').toBe(false)
  expect(facts.root.uid, 'the ACP root is owned by this uid').toBe(process.getuid?.())
  expect(facts.root.mode, 'the ACP root is 0700').toBe(0o700)
}

async function openBoundRawPeer(scene: SplitProcessScene, attempt: HostAttemptHandle): Promise<AcpRawPeer> {
  const peer = new AcpRawPeer(await scene.openAcpRaw(attempt))
  const initialized = await peer.initialize()
  expect(initialized.result?.protocolVersion, 'initialize must answer protocolVersion 1').toBe(1)
  expect(initialized.result?.agentInfo?.name, 'agentInfo.name').toBe('dsh-pi-tui')
  expect(initialized.result?.agentInfo?.version, 'agentInfo.version is the installed bundle version').toBe(scene.scope.bundleVersion)
  return peer
}

async function disposeScene(scene: SplitProcessScene, primary: unknown, label: string): Promise<void> {
  try {
    await scene.dispose()
  } catch (cleanupError) {
    if (primary !== undefined) {
      throw new AggregateError([primary, cleanupError], `${label}: test failure and Scene cleanup failure`)
    }
    throw cleanupError
  }
}

test('the pre-Ready ACP listener admits real peers, enforces capacity and retires on an admitted stop', async () => {
  const scene = await createSplitProcessScene()
  let testError: unknown
  let prepPeer: QualificationClientHandle | undefined
  let readyClient: SplitProcessClient | undefined
  try {
    // ── The persisted next-start preference is the ONLY reason a cold Host
    // binds before Ready. Prove the default Off, write On through the real
    // authenticated Peer/Settings route, and stop that preparatory Host. ─────
    const prepHost: SplitProcessHostHandle = await scene.startHost()
    prepPeer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
    const defaultPreference = await scene.acpAutoStart(prepPeer)
    expect(defaultPreference.ok, 'the default preference read succeeded').toBe(true)
    expect(defaultPreference.autoStart, 'the default next-start preference is Off').toBe(false)
    expect(defaultPreference.userOverridden, 'the default preference is not a USER override').toBe(false)
    const savedPreference = await scene.acpAutoStart(prepPeer, true)
    expect(savedPreference.ok, 'the On write read back through the official Settings wire').toBe(true)
    expect(savedPreference.autoStart).toBe(true)
    expect(savedPreference.userOverridden).toBe(true)
    expect(savedPreference.readBack).toBe(true)
    await scene.finishEntry(prepPeer)
    prepPeer = undefined
    await scene.stopHost(prepHost)

    const endpointPath = process.platform === 'darwin'
      ? join('/private/tmp', `dpt-${String(process.getuid?.())}-${scene.scope.scopeId.slice(0, 40)}`, 'acp.sock')
      : join(scene.scopeDir, 'acp.sock')
    const registryPath = join(scene.scopeDir, 'instance.json')
    expect(existsSync(endpointPath), 'a default-Off Host must have bound no endpoint').toBe(false)

    // ── A stop admitted while the listener is bound but before the registry
    // commits must never publish Ready and must retire the socket. ──────────
    const [stopAttempt] = await scene.startHostAttempts({ mode: 'acp-bound', signal: 'SIGTERM' })
    expect(stopAttempt, 'the bound attempt exists').toBeDefined()
    await scene.waitEntryRecord(stopAttempt!, { m4a0: 'qualification', op: 'acp-bound-barrier' }, 240_000)
    await waitForPresent(endpointPath, 'the pre-Ready listener endpoint')
    expectPrivateSocket(endpointPath, scene.scopeDir)
    expect(existsSync(registryPath), 'the pre-Ready listener must not publish the registry').toBe(false)
    await scene.probeAcpBoundBeforeReady(stopAttempt!)

    const preReadyPeer = await openBoundRawPeer(scene, stopAttempt!)
    await preReadyPeer.close()

    await scene.signalEntry(stopAttempt!, 'SIGTERM')
    await scene.waitEntryRecord(stopAttempt!, { m4a0: 'stop-requested' }, 60_000)
    scene.releaseBarrier(stopAttempt!, 'bound')
    const stopped = await scene.finishEntry(stopAttempt!)
    expect(stopped.exit, 'the admitted pre-Ready stop exits 0').toEqual({ code: 0, signal: null })
    expect(stopped.readyEmitted, 'the admitted pre-Ready stop never emits Ready').toBe(false)
    expect(existsSync(registryPath), 'the admitted pre-Ready stop publishes no registry').toBe(false)
    await waitForGone(endpointPath, 'the pre-Ready listener endpoint after stop')

    // ── The same profile's next cold Host binds before Ready again. Four real
    // connections are admitted independently; the fifth gets the exact
    // capacity refusal; retiring one lets a fresh legal handshake succeed. ───
    const [boundAttempt] = await scene.startHostAttempts({ mode: 'acp-bound' })
    expect(boundAttempt, 'the bound ready attempt exists').toBeDefined()
    await scene.waitEntryRecord(boundAttempt!, { m4a0: 'qualification', op: 'acp-bound-barrier' }, 240_000)
    await waitForPresent(endpointPath, 'the bound listener endpoint')
    expectPrivateSocket(endpointPath, scene.scopeDir)
    expect(existsSync(registryPath), 'the bound listener must not publish Ready before the barrier releases').toBe(false)

    const peers: AcpRawPeer[] = []
    for (let index = 0; index < 4; index += 1) {
      peers.push(await openBoundRawPeer(scene, boundAttempt!))
    }
    const fifth = new AcpRawPeer(await scene.openAcpRaw(boundAttempt!))
    const capacity = await fifth.nextMessage(30_000)
    expect(capacity.id, 'the capacity refusal carries a null id').toBeNull()
    expect(capacity.error?.code, 'the capacity refusal uses -32041').toBe(-32041)
    expect(capacity.error?.data?.code, 'the capacity refusal names the fixed code').toBe('LOCAL_ACP_CAPACITY_EXCEEDED')
    const capacityTerminal = await fifth.waitTerminal(30_000)
    expect(capacityTerminal.kind, 'the capacity refusal is a real remote close').toBe('socket-close')
    await fifth.close()

    // Retire one real connection and prove its socket terminal before a fresh
    // legal handshake. Only the already-classified capacity-release race may
    // be observed; arbitrary initialize errors are never swallowed.
    await peers[0]!.close()
    let replacement: AcpRawPeer | undefined
    const replacementDeadline = Date.now() + 30_000
    for (;;) {
      const candidate = new AcpRawPeer(await scene.openAcpRaw(boundAttempt!))
      const message = await candidate.initialize()
      if (message.error?.data?.code === 'LOCAL_ACP_CAPACITY_EXCEEDED') {
        await candidate.close()
        if (Date.now() >= replacementDeadline) {
          throw new Error('the retired connection never freed a real ACP slot')
        }
        await sleep(50)
        continue
      }
      expect(message.result?.protocolVersion, 'the replacement handshake answers v1').toBe(1)
      replacement = candidate
      break
    }
    const heldSibling = peers[1]!
    const heldBefore = await heldSibling.request('session/list', {})
    expect(Array.isArray(heldBefore.result?.sessions), 'the still-held sibling serves before the retirement').toBe(true)
    const listed = await replacement.request('session/list', {})
    expect(Array.isArray(listed.result?.sessions), 'the replacement connection serves a real roundtrip').toBe(true)
    const heldAfter = await heldSibling.request('session/list', {})
    expect(Array.isArray(heldAfter.result?.sessions), 'the still-held sibling remains legal after the replacement').toBe(true)
    await replacement.close()
    for (const peer of peers.slice(1)) await peer.close()

    scene.releaseBarrier(boundAttempt!, 'bound')
    await scene.waitEntryRecord(boundAttempt!, { m4a0: 'ready' }, 240_000)
    const readyHost = await scene.acceptHostWinner(boundAttempt!)
    expect(readyHost.ready.localHost?.scopeId, 'the accepted Ready registry names the bound scope').toBe(scene.scope.scopeId)
    expect(existsSync(registryPath), 'the accepted bound Host publishes its registry').toBe(true)
    expectPrivateSocket(endpointPath, scene.scopeDir)
    const readyRoot = join(scene.workDir, 'acp-ready-tui')
    const readyHome = join(readyRoot, 'home')
    mkdirSync(readyHome, { recursive: true, mode: 0o700 })
    readyClient = await scene.startClient({
      label: 'acp-ready-tui',
      cwd: makeProjectRoot(join(readyRoot, 'cwd')),
      home: readyHome,
      cols: 120,
      rows: 40,
    })
    expect(readyClient.ready.transport, 'an authenticated Client reaches the accepted bound Host').toBe('connected')
    expect(readyClient.ready.hostPid, 'the Client binds the same accepted Host PID').toBe(readyHost.ready.localHost?.hostPid)
    await readyClient.exitGracefully()
    readyClient = undefined
    await scene.stopHost(readyHost)
    await waitForGone(endpointPath, 'the endpoint after normal stop')
    expect(existsSync(registryPath), 'normal stop removes the registry').toBe(false)
    await scene.assertEntrySeatsFree()
  } catch (error) {
    testError = error
    throw error
  } finally {
    if (prepPeer !== undefined) {
      try { await scene.finishEntry(prepPeer) } catch { /* the Supervisor backstop owns the refuse path */ }
    }
    if (readyClient !== undefined) {
      try { await readyClient.exitGracefully() } catch { /* the Scene backstop owns the refuse path */ }
    }
    await disposeScene(scene, testError, 'ACP listener lifecycle')
  }
})

test('a SIGKILL leaves the stale endpoint inode and the next cold Host reclaims it', async () => {
  const scene = await createSplitProcessScene()
  let peer: QualificationClientHandle | undefined
  let primary: unknown
  try {
    const host = await scene.startHost({ acpCrash: true, crashSignal: 'SIGKILL' })
    peer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
    const initialFacts = await scene.acpEndpointFacts(host)
    const endpoint = initialFacts.endpoint
    expect(await scene.acpAutoStart(peer, true), 'the next-start preference is written On').toMatchObject({
      ok: true,
      autoStart: true,
      readBack: true,
    })
    expect(await scene.acpAccess(peer, true), 'the live listener is enabled').toMatchObject({ ok: true, status: 'enabled' })
    await waitForPresent(endpoint, 'the enabled endpoint')
    const raw = new AcpRawPeer(await scene.openAcpRaw(host))
    expect((await raw.initialize()).result?.protocolVersion, 'the live endpoint serves ACP v1').toBe(1)
    await raw.close()
    await scene.finishEntry(peer)
    peer = undefined
    const before = await scene.acpEndpointFacts(host)
    expect(before.socket.isSocket, 'the enabled endpoint is a socket').toBe(true)

    await scene.signalEntry(host, 'SIGKILL')
    const crashed = await scene.finishEntry(host)
    expect(crashed.exit, 'the exact declared Host crash is SIGKILL').toEqual({ code: null, signal: 'SIGKILL' })
    expect(crashed.readyEmitted, 'the crashed Host had reached Ready').toBe(true)
    const stale = await scene.acpEndpointFacts(host)
    expect(stale.socket.dev, 'SIGKILL leaves the same socket device inode').toBe(before.socket.dev)
    expect(stale.socket.ino, 'SIGKILL leaves the same stale socket inode').toBe(before.socket.ino)
    const staleProbe = await scene.probeAcpConnect(host)
    expect(staleProbe.connected, 'the stale endpoint really refuses a connection').toBe(false)
    expect(staleProbe.code, 'the stale endpoint refuses with ECONNREFUSED').toBe('ECONNREFUSED')

    // The next cold Host applies its On preference and reclaims the stale
    // inode before Ready; a fresh raw peer proves the new listener serves.
    const cold = await scene.startHost()
    await waitForPresent(endpoint, 'the reclaimed endpoint')
    const reclaimed = await scene.acpEndpointFacts(cold)
    expect(reclaimed.endpoint, 'the cold Host reuses the exact profile endpoint').toBe(endpoint)
    expect(reclaimed.socket.isSocket, 'the reclaimed endpoint is a socket').toBe(true)
    const reclaimedSameInode = reclaimed.socket.dev === stale.socket.dev
      && reclaimed.socket.ino === stale.socket.ino
    expect(reclaimedSameInode && reclaimed.socket.ctimeMs === stale.socket.ctimeMs,
      'the cold Host bound a fresh endpoint object, not the stale one').toBe(false)
    expect(cold.ready.localHost?.hostPid, 'the old Host PID never resurrects').not.toBe(crashed.hostPid)
    const fresh = new AcpRawPeer(await scene.openAcpRaw(cold))
    expect((await fresh.initialize()).result?.protocolVersion, 'the reclaimed endpoint serves ACP v1').toBe(1)
    await fresh.close()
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
        throw new AggregateError([primary, cleanupError], 'ACP stale endpoint: test failure and Scene cleanup failure')
      }
      throw cleanupError
    }
  }
})

test('an unsafe file or live foreign listener refuses ACP enable without deletion and still recovers', async () => {
  const scene = await createSplitProcessScene()
  let peer: QualificationClientHandle | undefined
  let primary: unknown
  try {
    const host = await scene.startHost()
    peer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
    const hostBefore = await scene.hostStatus(host)
    const initial = await scene.acpEndpointFacts(host)
    expect(initial.socket.present, 'a default-Off Host has no endpoint').toBe(false)
    if (process.platform === 'linux') {
      expectPrivateRoot(initial)
    } else {
      expect(initial.root.present, 'a default-Off Darwin Host has no ACP root yet').toBe(false)
    }
    expect(await scene.acpAccess(peer), 'the listener starts disabled').toMatchObject({ ok: true, status: 'disabled' })

    // ── A regular file at the exact endpoint must be refused without one byte
    // or inode change, and the same Host must remain. ────────────────────────
    const file = await scene.prepareAcpOccupant('regular-file', host)
    expect(file.occupant?.kind, 'the owned fixture is a regular file').toBe('regular-file')
    expect(file.socket.isFile, 'the occupant is a regular file').toBe(true)
    expect(file.socket.isSymbolicLink, 'the occupant is not a symlink').toBe(false)
    expect(file.socket.uid, 'the occupant is owned by this uid').toBe(process.getuid?.())
    const fileDev = file.socket.dev
    const fileIno = file.socket.ino
    const fileSize = file.socket.size
    const refusedFile = await scene.acpAccess(peer, true)
    expect(refusedFile.ok, 'Enable refuses a regular-file occupant').toBe(false)
    expect(refusedFile.errorCode, 'the refusal carries a fixed error code').toBeTruthy()
    expect(await scene.acpAccess(peer), 'the listener stays disabled after the refusal').toMatchObject({
      ok: true,
      status: 'disabled',
    })
    const afterFile = await scene.acpEndpointFacts(host)
    expect(afterFile.socket.dev, 'the refused regular file keeps the same device').toBe(fileDev)
    expect(afterFile.socket.ino, 'the refused regular file keeps the same inode').toBe(fileIno)
    expect(afterFile.socket.size, 'the refused regular file keeps its exact bytes').toBe(fileSize)
    const hostDuringFile = await scene.hostStatus(host)
    expect(hostDuringFile.localHost?.hostPid, 'the refusal keeps the same Host PID').toBe(hostBefore.localHost?.hostPid)
    expect(hostDuringFile.localHost?.instanceId, 'the refusal keeps the same Host instance').toBe(hostBefore.localHost?.instanceId)
    const releasedFile = await scene.releaseAcpOccupant('regular-file')
    expect(releasedFile.released, 'the owned regular file is released').toBe(true)
    expect(releasedFile.socket.present, 'the released regular file leaves no endpoint').toBe(false)

    // ── A real foreign listener at the exact endpoint must be refused while
    // its inode and reachability remain untouched. ───────────────────────────
    const listener = await scene.prepareAcpOccupant('live-listener', host)
    expect(listener.occupant?.kind, 'the owned fixture is a live listener').toBe('live-listener')
    expect(listener.socket.isSocket, 'the foreign occupant is a real socket').toBe(true)
    const listenerDev = listener.socket.dev
    const listenerIno = listener.socket.ino
    const firstProbe = await scene.probeAcpConnect(host)
    expect(firstProbe.connected, 'the foreign listener really accepts a connection').toBe(true)
    expect(firstProbe.marker, 'the foreign listener answers its fixed marker').toBe('dsh-pi-tui-acp-foreign-listener')
    const acceptedBefore = (await scene.acpEndpointFacts(host)).occupant?.accepted ?? 0
    const refusedListener = await scene.acpAccess(peer, true)
    expect(refusedListener.ok, 'Enable refuses a live foreign listener').toBe(false)
    expect(refusedListener.errorCode, 'the live refusal carries a fixed error code').toBeTruthy()
    expect(await scene.acpAccess(peer), 'the listener stays disabled after the live refusal').toMatchObject({
      ok: true,
      status: 'disabled',
    })
    const afterListener = await scene.acpEndpointFacts(host)
    expect(afterListener.socket.dev, 'the foreign listener keeps the same device').toBe(listenerDev)
    expect(afterListener.socket.ino, 'the foreign listener keeps the same inode').toBe(listenerIno)
    const secondProbe = await scene.probeAcpConnect(host)
    expect(secondProbe.connected, 'the foreign listener still accepts after the refusal').toBe(true)
    expect(secondProbe.marker).toBe('dsh-pi-tui-acp-foreign-listener')
    const acceptedAfter = (await scene.acpEndpointFacts(host)).occupant?.accepted ?? 0
    expect(acceptedAfter, 'the foreign listener served another real connection').toBeGreaterThan(acceptedBefore)
    const hostDuringListener = await scene.hostStatus(host)
    expect(hostDuringListener.localHost?.hostPid, 'the live refusal keeps the same Host PID').toBe(hostBefore.localHost?.hostPid)
    expect(hostDuringListener.localHost?.instanceId, 'the live refusal keeps the same Host instance').toBe(hostBefore.localHost?.instanceId)
    const releasedListener = await scene.releaseAcpOccupant('live-listener')
    expect(releasedListener.released, 'the owned foreign listener is released').toBe(true)
    expect(releasedListener.socket.present, 'the released foreign listener leaves no endpoint').toBe(false)

    // ── The same Host now enables cleanly, serves a held peer, retires the
    // socket on Disable, and re-binds a fresh inode on Enable. ───────────────
    expect(await scene.acpAccess(peer, true), 'the cleaned endpoint enables').toMatchObject({ ok: true, status: 'enabled' })
    const enabled = await scene.acpEndpointFacts(host)
    expect(enabled.socket.isSocket, 'the clean endpoint is a socket').toBe(true)
    expectPrivateRoot(enabled)
    const held = new AcpRawPeer(await scene.openAcpRaw(host))
    expect((await held.initialize()).result?.protocolVersion, 'the clean endpoint serves ACP v1').toBe(1)
    expect(await scene.acpAccess(peer, false), 'Disable retires the clean endpoint').toMatchObject({ status: 'disabled' })
    const heldTerminal = await held.waitTerminal(60_000)
    expect(heldTerminal.kind, 'the held peer observes the real socket close').toBe('socket-close')
    const disabled = await scene.acpEndpointFacts(host)
    expect(disabled.socket.present, 'Disable retires the socket').toBe(false)
    expectPrivateRoot(disabled)

    expect(await scene.acpAccess(peer, true), 'Enable re-binds a fresh endpoint').toMatchObject({ ok: true, status: 'enabled' })
    const reenabled = await scene.acpEndpointFacts(host)
    expect(reenabled.socket.isSocket, 'the re-enabled endpoint is a socket').toBe(true)
    const reenabledSameInode = reenabled.socket.dev === enabled.socket.dev
      && reenabled.socket.ino === enabled.socket.ino
    expect(reenabledSameInode && reenabled.socket.ctimeMs === enabled.socket.ctimeMs,
      'the re-enabled endpoint is a fresh filesystem object').toBe(false)
    const fresh = new AcpRawPeer(await scene.openAcpRaw(host))
    expect((await fresh.initialize()).result?.protocolVersion, 'the re-enabled endpoint serves ACP v1').toBe(1)
    await fresh.close()
    expect(await scene.acpAccess(peer, false), 'the final Disable retires the fresh endpoint').toMatchObject({ status: 'disabled' })
    expect((await scene.acpEndpointFacts(host)).socket.present, 'the final Disable leaves no endpoint').toBe(false)
    const hostAfter = await scene.hostStatus(host)
    expect(hostAfter.localHost?.hostPid, 'every refusal and recovery keeps the same Host PID').toBe(hostBefore.localHost?.hostPid)
    expect(hostAfter.localHost?.instanceId, 'every refusal and recovery keeps the same Host instance').toBe(hostBefore.localHost?.instanceId)

    await scene.finishEntry(peer)
    peer = undefined
    await scene.stopHost(host)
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
        throw new AggregateError([primary, cleanupError], 'ACP foreign occupant: test failure and Scene cleanup failure')
      }
      throw cleanupError
    }
  }
})
