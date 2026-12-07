/**
 * Split-process business anchor: standing skill observation recovery.
 *
 * One real Host keeps the ONE standing read alive across a real carrier loss
 * and an abrupt Client death: the official generation is lost and replaced on
 * the SAME Client PID, and the replacement Client re-establishes the standing
 * subscription before following another Host file change. The Host-side watch
 * count is the authoritative leak sink.
 */

import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import {
  clientRecordsAfter,
  makeProjectRoot,
  waitForClientRecordAfter,
  waitForConfirmedDirectory,
  waitForPaintedSkills,
  writeSkill,
  SKILL_BODY_SENTINEL,
} from '../../../support/split-process-skills-ui.ts'

const SESSIONLESS = (record: Record<string, any>): boolean =>
  record.transport === 'connected' && record.surfaceMounted === true && record.sessionOpen === false

function clientHome(scene: SplitProcessScene, label: string): string {
  const home = join(scene.workDir, 'clients', label, 'home')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return home
}

async function waitForHostWatch(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  predicate: (watches: number) => boolean,
  label: string,
  timeoutMs = 60_000,
): Promise<number> {
  const started = Date.now()
  for (;;) {
    const watches = Number((await scene.hostStatus(host)).skillInvalidationWatches)
    if (predicate(watches)) return watches
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: Host skillInvalidationWatches=${String(watches)} never matched within ${String(timeoutMs)}ms`)
    }
    await sleep(100)
  }
}

async function assertSameHost(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  expected: { hostPid: number | undefined; hostInstanceId: string | undefined },
  label: string,
): Promise<void> {
  const status = await scene.hostStatus(host)
  expect(status.localHost?.hostPid, `${label}: Host PID changed`).toBe(expected.hostPid)
  expect(status.localHost?.instanceId, `${label}: Host instance changed`).toBe(expected.hostInstanceId)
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

test('reestablishes standing skill observation after carrier loss and Client death', async () => {
  const scene = await createSplitProcessScene()
  let primaryError: unknown
  try {
    const rawHostHome = scene.installation.base.env.HOME
    expect(rawHostHome, 'the Scene installation must expose its isolated Host HOME').toBeTypeOf('string')
    const hostHome = realpathSync(rawHostHome!)
    const project = makeProjectRoot(join(hostHome, 'skills-workspace-recovery'))
    writeSkill(project, 'catalog-recovery', 'RECOVERY BASELINE DESCRIPTION')
    const recoveryHome = clientHome(scene, 'recovery-first')

    const sessionsBefore = [...await scene.sessionIds()].sort()
    const logCountBefore = scene.hostSessionLogCount()
    const host = await scene.startHost({ scenario: 'skills-recovery' })
    const hostPid = host.ready.localHost?.hostPid
    const hostInstanceId = host.ready.localHost?.instanceId
    expect(await waitForHostWatch(scene, host, watches => watches === 0, 'recovery Host baseline watches')).toBe(0)

    // 1. A real carrier loss on the ordinary Client: the official generation is
    // lost, replaced on the SAME business PID and surface revision, and the
    // re-armed standing subscription reads the current sessionless target.
    const first = await scene.startClient({ label: 'recovery-first', cwd: project, home: recoveryHome })
    expect(first.ready.sessionOpen).toBe(false)
    await waitForConfirmedDirectory(first, project, 'recovery first sessionless Welcome')
    await waitForPaintedSkills(first, '/catalog-recovery', {
      visible: ['RECOVERY BASELINE DESCRIPTION'],
      absent: [SKILL_BODY_SENTINEL],
    }, 'recovery first baseline catalog')
    await waitForHostWatch(scene, host, watches => watches > 0, 'recovery first Host watch')
    const beforeDrop = await first.waitForSurfaceStatus(
      record => typeof record.generationId === 'number' && record.transport === 'connected',
      'recovery first official generation',
    )
    expect((await first.waitForSurfaceStatus(SESSIONLESS, 'recovery first sessionless surface')).sessionOpen).toBe(false)

    const dropBoundary = clientRecordsAfter(first, 0).length
    await first.signal('SIGUSR1')
    const lost = await waitForClientRecordAfter(first, dropBoundary,
      record => record.m4b2s === 'surface-status'
        && record.transport !== 'connected' && record.generationId === undefined,
      'recovery first lost generation')
    expect(lost.pid, 'the carrier loss changed the business PID').toBe(beforeDrop.pid)
    const reconnected = await waitForClientRecordAfter(first, dropBoundary,
      record => record.m4b2s === 'surface-status'
        && record.transport === 'connected' && typeof record.generationId === 'number'
        && record.generationId !== beforeDrop.generationId
        && record.sessionOpen === false && record.surfaceMounted === true,
      'recovery first replacement generation')
    expect(reconnected.pid, 'the replacement generation changed the Client PID').toBe(beforeDrop.pid)
    expect(reconnected.surfaceRevision, 'the replacement generation changed the surface revision').toBe(beforeDrop.surfaceRevision)
    expect(reconnected.host?.hostPid, 'the replacement generation changed the Host PID').toBe(beforeDrop.host?.hostPid)
    expect(reconnected.host?.instanceId, 'the replacement generation changed the Host instance').toBe(beforeDrop.host?.instanceId)
    await waitForHostWatch(scene, host, watches => watches > 0,
      'recovery re-armed Host watch after the carrier loss')
    await waitForPaintedSkills(first, '/catalog-recovery', {
      visible: ['RECOVERY BASELINE DESCRIPTION'],
      absent: ['RECOVERY AFTER CARRIER DESCRIPTION', SKILL_BODY_SENTINEL],
    }, 'recovery re-armed baseline after the carrier loss', { from: '/catalog-recovery' })

    writeSkill(project, 'catalog-recovery', 'RECOVERY AFTER CARRIER DESCRIPTION')
    await waitForPaintedSkills(first, '/catalog-recovery', {
      visible: ['RECOVERY AFTER CARRIER DESCRIPTION'],
      absent: ['RECOVERY BASELINE DESCRIPTION', SKILL_BODY_SENTINEL],
    }, 'recovery hot update after the carrier loss', { from: '/catalog-recovery' })

    // The caller returns the ordinary prompt before the exit: clear the owned
    // catalog query explicitly, then submit the exact /exit command.
    await first.exitGracefully('/catalog-recovery')
    expect(first.closed, 'the first Client did not reach its verified close').toBe(true)
    expect([...await scene.sessionIds()].sort()).toEqual(sessionsBefore)
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)
    await waitForHostWatch(scene, host, watches => watches === 0, 'recovery Host watches after the first exit')

    // 2. An abrupt business death: the Client cannot run its own dispose, the
    // Host keeps its identity, and its authoritative watch count returns to the
    // baseline BEFORE any replacement attaches.
    const crashHome = clientHome(scene, 'recovery-crash')
    const crash = await scene.startClient({
      label: 'recovery-crash',
      cwd: project,
      home: crashHome,
      terminal: 'business-kill',
    })
    expect(crash.ready.sessionOpen).toBe(false)
    expect(crash.ready.businessPid, 'the crash Client has no business PID').toBeTypeOf('number')
    await waitForPaintedSkills(crash, '/catalog-recovery', {
      visible: ['RECOVERY AFTER CARRIER DESCRIPTION'],
      absent: ['RECOVERY BASELINE DESCRIPTION', SKILL_BODY_SENTINEL],
    }, 'recovery crash Client standing read')
    await waitForHostWatch(scene, host, watches => watches > 0, 'recovery crash Client watch')

    const killed = await crash.killBusiness()
    expect(killed.pid, 'the business kill targeted another PID').toBe(crash.ready.businessPid)
    expect(killed.birth, 'the business kill carries no kernel birth').toBeTypeOf('string')
    const crashExit = await crash.waitForExit(60_000)
    expect(crashExit.signal === 'SIGKILL' || crashExit.code === 137,
      `the crash Client was not SIGKILLed: ${JSON.stringify(crashExit)}`).toBe(true)
    const crashClosed = await crash.close()
    expect(crashClosed.code === null && crashClosed.signal === 'SIGKILL' || crashClosed.code === 137,
      `the crash Client did not reach its verified business terminal: ${JSON.stringify(crashClosed)}`).toBe(true)
    expect(crash.closed, 'the crash Client was not settled by its declared close').toBe(true)
    await assertSameHost(scene, host, { hostPid, hostInstanceId }, 'recovery Host after the crash')
    expect(await waitForHostWatch(scene, host, watches => watches === 0,
      'recovery Host watches after the crash'), 'the Host kept a dead subscription').toBe(0)
    expect([...await scene.sessionIds()].sort()).toEqual(sessionsBefore)
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)

    // 3. A normal replacement re-establishes the standing observation and
    // follows one more real Host change; its exit returns the baseline again.
    const replacementHome = clientHome(scene, 'recovery-replacement')
    const replacement = await scene.startClient({ label: 'recovery-replacement', cwd: project, home: replacementHome })
    expect(replacement.ready.sessionOpen).toBe(false)
    expect(replacement.ready.businessPid, 'the replacement reused the dead Client PID').not.toBe(crash.ready.businessPid)
    await waitForHostWatch(scene, host, watches => watches > 0, 'recovery replacement Host watch')
    await waitForPaintedSkills(replacement, '/catalog-recovery', {
      visible: ['RECOVERY AFTER CARRIER DESCRIPTION'],
      absent: ['RECOVERY BASELINE DESCRIPTION', SKILL_BODY_SENTINEL],
    }, 'recovery replacement re-armed baseline')

    writeSkill(project, 'catalog-recovery', 'RECOVERY AFTER REPLACEMENT DESCRIPTION')
    await waitForPaintedSkills(replacement, '/catalog-recovery', {
      visible: ['RECOVERY AFTER REPLACEMENT DESCRIPTION'],
      absent: ['RECOVERY AFTER CARRIER DESCRIPTION', SKILL_BODY_SENTINEL],
    }, 'recovery hot update after the replacement', { from: '/catalog-recovery' })

    await replacement.exitGracefully('/catalog-recovery')
    await waitForHostWatch(scene, host, watches => watches === 0, 'recovery Host watches after the replacement exit')
    await assertSameHost(scene, host, { hostPid, hostInstanceId }, 'recovery Host after the replacement exit')
    expect([...await scene.sessionIds()].sort()).toEqual(sessionsBefore)
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)
    await scene.stopHost(host)
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    await disposeScene(scene, primaryError, 'standing skill recovery')
  }
})
