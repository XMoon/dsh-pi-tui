/**
 * Split-process business anchor: cold-start ACP On preference fail-soft on an
 * owned foreign occupant and same-Host repair.
 */

import { existsSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type QualificationClientHandle,
} from '../../../support/split-process-fixture.ts'
import { AcpRawPeer } from '../../../support/split-acp-client.ts'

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
