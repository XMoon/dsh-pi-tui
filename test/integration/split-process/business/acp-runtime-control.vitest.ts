/**
 * Split-process business anchor: an accepted ACP runtime mutation interrupted
 * by a real Host-first stop.
 *
 * The pending Host-entry controller mutation is admitted while the real barrier
 * is held, then the Host receives its own SIGTERM. The Peer control settles
 * with the actual correlated outcome, the Host emits exactly one Ready and one
 * stop request, and the held ACP peer observes the real socket retirement. The
 * ordinary page toggle/Cancel route is owned by the startup-preference anchor.
 */

import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type QualificationClientHandle,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { AcpRawPeer } from '../../../support/split-acp-client.ts'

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
