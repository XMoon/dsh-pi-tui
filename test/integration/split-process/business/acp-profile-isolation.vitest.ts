/**
 * Split-process business anchor: ACP profile isolation.
 *
 * Two real Scenes own separate private Homes/Profiles/scopes/seats. Each one
 * controls only its own Host, endpoint and persisted next-start preference; a
 * stopped Scene's preference applies to its own next cold generation without
 * touching the other live Scene.
 */

import { existsSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type QualificationClientHandle,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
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

async function openRaw(scene: SplitProcessScene, host: SplitProcessHostHandle): Promise<AcpRawPeer> {
  const peer = new AcpRawPeer(await scene.openAcpRaw(host))
  const initialized = await peer.initialize()
  expect(initialized.result?.protocolVersion, 'initialize answers protocolVersion 1').toBe(1)
  return peer
}

test('two independent Scenes keep their own ACP listener, preference and cold generation', async () => {
  const sceneA = await createSplitProcessScene()
  let sceneB: SplitProcessScene | undefined
  let primary: unknown
  const peers: Array<{ scene: SplitProcessScene; peer: QualificationClientHandle }> = []
  try {
    sceneB = await createSplitProcessScene()
    const hostA = await sceneA.startHost()
    const hostB = await sceneB.startHost()
    const peerA = (await sceneA.startQualificationClients({ mode: 'peer-acp' }))[0]!
    const peerB = (await sceneB.startQualificationClients({ mode: 'peer-acp' }))[0]!
    peers.push({ scene: sceneA, peer: peerA }, { scene: sceneB, peer: peerB })

    expect(sceneA.scope.scopeId, 'the two Scenes own distinct scopes').not.toBe(sceneB.scope.scopeId)
    const endpointA = endpointPath(sceneA)
    const endpointB = endpointPath(sceneB)
    expect(existsSync(endpointA), 'Scene A binds nothing by default').toBe(false)
    expect(existsSync(endpointB), 'Scene B binds nothing by default').toBe(false)

    const preferenceA = await sceneA.acpAutoStart(peerA)
    const preferenceB = await sceneB.acpAutoStart(peerB)
    expect(preferenceA, 'Scene A default preference').toMatchObject({ ok: true, autoStart: false, userOverridden: false })
    expect(preferenceB, 'Scene B default preference').toMatchObject({ ok: true, autoStart: false, userOverridden: false })

    // A enables only A.
    expect(await sceneA.acpAccess(peerA, true), 'Scene A runtime enable').toMatchObject({ ok: true, status: 'enabled' })
    await waitForPresent(endpointA, 'Scene A endpoint')
    expect(existsSync(endpointB), 'enabling A never binds B').toBe(false)
    const rawA = await openRaw(sceneA, hostA)
    await rawA.close()

    // B enables only B.
    expect(await sceneB.acpAccess(peerB, true), 'Scene B runtime enable').toMatchObject({ ok: true, status: 'enabled' })
    await waitForPresent(endpointB, 'Scene B endpoint')
    const rawB = await openRaw(sceneB, hostB)
    await rawB.close()
    const inodeA = lstatSync(endpointA)
    const inodeB = lstatSync(endpointB)
    expect(inodeA.isSocket() && inodeB.isSocket(), 'both endpoints are real sockets').toBe(true)
    expect(inodeA.ino, 'the two listener endpoints are distinct live inodes').not.toBe(inodeB.ino)

    // A persists the NEXT-start preference; B stays at its own default. Neither
    // write changes a running listener.
    const savedA = await sceneA.acpAutoStart(peerA, true)
    expect(savedA, 'Scene A writes On through the official Settings wire').toMatchObject({
      ok: true,
      autoStart: true,
      userOverridden: true,
      readBack: true,
    })
    expect(await sceneB.acpAutoStart(peerB), 'Scene B still reports its own default').toMatchObject({
      ok: true,
      autoStart: false,
      userOverridden: false,
    })
    expect((await sceneA.acpAccess(peerA)).status, 'the preference write leaves A runtime enabled').toBe('enabled')
    expect((await sceneB.acpAccess(peerB)).status, 'B stayed enabled through A preference write').toBe('enabled')

    // Stop A; B keeps serving the same Host and its own preference.
    expect(await sceneA.acpAccess(peerA, false), 'Scene A runtime disable').toMatchObject({ ok: true, status: 'disabled' })
    await waitForGone(endpointA, 'Scene A endpoint after disable')
    await sceneA.finishEntry(peerA)
    peers.splice(peers.findIndex(entry => entry.peer === peerA), 1)
    await sceneA.stopHost(hostA)
    expect((await sceneB.acpAccess(peerB)).status, 'B remains enabled after A stops').toBe('enabled')
    const rawBAfterA = await openRaw(sceneB, hostB)
    await rawBAfterA.close()
    expect(await sceneB.acpAutoStart(peerB), 'B preference unchanged after A stops').toMatchObject({
      autoStart: false,
      userOverridden: false,
    })

    // A's next explicit cold generation applies its own On preference and binds
    // before Ready, while B remains the same live serving generation.
    const coldA = await sceneA.startHost()
    await waitForPresent(endpointA, 'Scene A cold endpoint from the On preference')
    const coldRawA = await openRaw(sceneA, coldA)
    await coldRawA.close()
    expect((await sceneB.acpAccess(peerB)).status, 'B is unaffected by A cold start').toBe('enabled')

    // B's next cold generation applies its own Off default and binds nothing;
    // A's cold generation keeps serving.
    expect(await sceneB.acpAccess(peerB, false), 'Scene B runtime disable').toMatchObject({ ok: true, status: 'disabled' })
    await sceneB.finishEntry(peerB)
    peers.splice(peers.findIndex(entry => entry.peer === peerB), 1)
    await sceneB.stopHost(hostB)
    await waitForGone(endpointB, 'Scene B endpoint after stop')
    const coldB = await sceneB.startHost()
    expect(existsSync(endpointB), 'B cold Off binds no endpoint').toBe(false)
    const coldRawAAgain = await openRaw(sceneA, coldA)
    await coldRawAAgain.close()
    await sceneB.stopHost(coldB)
    await sceneA.stopHost(coldA)
    await sceneA.assertEntrySeatsFree()
    await sceneB.assertEntrySeatsFree()
  } catch (error) {
    primary = error
    throw error
  } finally {
    for (const entry of peers) {
      try { await entry.scene.finishEntry(entry.peer) } catch { /* the owning Scene backstop */ }
    }
    const results = await Promise.allSettled([
      sceneA.dispose(),
      ...(sceneB === undefined ? [] : [sceneB.dispose()]),
    ])
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failures.length > 0) {
      throw new AggregateError([...(primary === undefined ? [] : [primary]), ...failures.map(failure => failure.reason)],
        'ACP profile isolation: test failure and Scene cleanup failure')
    }
  }
})
