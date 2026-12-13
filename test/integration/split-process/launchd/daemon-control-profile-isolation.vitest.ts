/**
 * P4-C §4.5: two independent Profiles, two run-owned LaunchAgents, ONE real
 * current-user launchd GUI domain (the accepted two-Profile topology).
 *
 * Both Scenes are real installed candidates with distinct canonical profile
 * paths/scopes/labels. Both Hosts are active at the same time in the same
 * `gui/<uid>` domain. Stopping, starting, restarting and uninstalling A never
 * changes B's plist bytes/mode/path, its loaded job or its authenticated Host
 * kernel identity. B then completes its own normal stop/uninstall.
 *
 * It does not repeat the P1-D/P4-I ordinary independent Host matrix or add a
 * second Supervisor/scope.
 */

import { realpathSync } from 'node:fs'

import { expect, test } from 'vitest'

import { createSplitProcessScene, type SplitProcessScene } from '../../../support/split-process-fixture.ts'
import { requireStatusFields } from '../../../support/split-native-process-qualification.ts'
import {
  assertPathAbsent,
  kernelBirth,
  kernelState,
  launchdJob,
  launchdServiceTarget,
  plistSnapshot,
  regularFileMode,
  waitForKernelTerminal,
} from './qualification.ts'

const TEST_TITLE = 'keeps two active LaunchAgents isolated during Profile control operations'

test(TEST_TITLE, async () => {
  const sceneA = await createSplitProcessScene({ native: 'launchd' })
  let sceneB: SplitProcessScene | undefined
  let primary: unknown
  try {
    const liveB = await createSplitProcessScene({ native: 'launchd' })
    sceneB = liveB
    const reservedA = await sceneA.reserveManagedService()
    const reservedB = await liveB.reserveManagedService()
    expect(reservedA.observation.state).toBe('reserved-but-absent')
    expect(reservedB.observation.state).toBe('reserved-but-absent')
    expect(reservedA.reservation.manager).toBe('launchd')
    expect(reservedB.reservation.manager).toBe('launchd')
    expect(reservedA.reservation.uid).toBe(reservedB.reservation.uid)
    expect(reservedA.reservation.scopeId).not.toBe(reservedB.reservation.scopeId)
    expect(reservedA.reservation.unitName).not.toBe(reservedB.reservation.unitName)
    expect(reservedA.reservation.unitPath).not.toBe(reservedB.reservation.unitPath)
    const environment = { uid: reservedA.reservation.uid, accountHome: reservedA.reservation.accountHome }
    expect(launchdServiceTarget(environment, sceneA.scope.scopeId).plistPath).toBe(reservedA.reservation.unitPath)
    expect(launchdServiceTarget(environment, liveB.scope.scopeId).plistPath).toBe(reservedB.reservation.unitPath)

    for (const [label, scene] of [['A', sceneA], ['B', sceneB]] as const) {
      const install = await scene.runProfileDaemon('install')
      expect(install.exitCode, `Profile ${label} install failed: ${install.stderr}`).toBe(0)
      expect((await scene.verifyManagedService()).observation).toMatchObject({
        state: 'installed-inactive',
        file: 'owned',
        managerState: 'not-loaded',
        mainPid: null,
      })
    }

    // ── both Hosts are active at the same time in the same GUI domain ──────
    const startedA = requireStatusFields(await sceneA.runProfileDaemon('start'), {
      host: 'ready', manager: 'launchd', unit: reservedA.reservation.unitName, 'unit-state': 'running',
    }, 'Profile A start')
    const startedB = requireStatusFields(await liveB.runProfileDaemon('start'), {
      host: 'ready', manager: 'launchd', unit: reservedB.reservation.unitName, 'unit-state': 'running',
    }, 'Profile B start')
    const hostAPid = Number(startedA.pid)
    const hostBPid = Number(startedB.pid)
    expect(hostAPid).not.toBe(hostBPid)
    expect(startedA.instance).not.toBe(startedB.instance)
    const birthA = kernelBirth(hostAPid)
    const birthB = kernelBirth(hostBPid)
    expect((await sceneA.verifyManagedService()).observation).toMatchObject({
      state: 'managed-active', mainPid: hostAPid, authenticatedHostReady: true,
    })
    expect((await liveB.verifyManagedService()).observation).toMatchObject({
      state: 'managed-active', mainPid: hostBPid, authenticatedHostReady: true,
    })
    const jobA = launchdJob(environment, reservedA.reservation.unitName)
    const jobB = launchdJob(environment, reservedB.reservation.unitName)
    if (jobA === 'not-loaded' || jobA === 'unknown' || jobB === 'not-loaded' || jobB === 'unknown') {
      throw new Error('the two run-owned launchd jobs are not both loaded')
    }
    expect(realpathSync(jobA.path)).toBe(realpathSync(reservedA.reservation.unitPath))
    expect(realpathSync(jobB.path)).toBe(realpathSync(reservedB.reservation.unitPath))
    expect(jobA.pid).toBe(hostAPid)
    expect(jobB.pid).toBe(hostBPid)
    const plistA0 = plistSnapshot(reservedA.reservation.unitPath)
    const plistB0 = plistSnapshot(reservedB.reservation.unitPath)
    expect(plistA0.mode).toBe(0o600)
    expect(plistB0.mode).toBe(0o600)

    /** B's exact live authenticated instance, source and definition at one cut. */
    const assertBUnchanged = async (cut: string): Promise<void> => {
      expect(kernelState(hostBPid, birthB), `${cut}: the B Host kernel identity is not alive`).toBe('alive')
      const statusB = requireStatusFields(await liveB.runProfileDaemon('status'), {
        host: 'ready', manager: 'launchd', unit: reservedB.reservation.unitName, 'unit-state': 'running',
      }, `${cut}: B status`)
      expect(Number(statusB.pid), `${cut}: B Host PID changed`).toBe(hostBPid)
      expect(statusB.instance, `${cut}: B Host instance changed`).toBe(startedB.instance)
      const job = launchdJob(environment, reservedB.reservation.unitName)
      if (job === 'not-loaded' || job === 'unknown') throw new Error(`${cut}: the B job is no longer loaded`)
      expect(realpathSync(job.path), `${cut}: the B job source changed`).toBe(realpathSync(reservedB.reservation.unitPath))
      expect(job.pid, `${cut}: the B job PID changed`).toBe(hostBPid)
      expect((await liveB.verifyManagedService()).observation).toMatchObject({
        state: 'managed-active', mainPid: hostBPid, authenticatedHostReady: true,
      })
      expect(plistSnapshot(reservedB.reservation.unitPath).bytes.equals(plistB0.bytes),
        `${cut}: the A control rewrote the B plist`).toBe(true)
      expect(plistSnapshot(reservedB.reservation.unitPath).mode, `${cut}: the A control changed the B plist mode`).toBe(plistB0.mode)
    }

    /** A's own definition is never rewritten by its control operations. */
    const assertADefinitionUnchanged = (cut: string): void => {
      expect(plistSnapshot(reservedA.reservation.unitPath).bytes.equals(plistA0.bytes),
        `${cut}: the A control rewrote its own plist`).toBe(true)
      expect(plistSnapshot(reservedA.reservation.unitPath).mode, `${cut}: the A control changed its own plist mode`).toBe(plistA0.mode)
    }

    // ── A stop must not touch B ─────────────────────────────────────────────
    requireStatusFields(await sceneA.runProfileDaemon('stop'), {
      host: 'stopped', manager: 'unmanaged', unit: reservedA.reservation.unitName, 'unit-state': 'not-found',
    }, 'Profile A stop')
    await waitForKernelTerminal(hostAPid, birthA, 'Profile A Host after stop')
    expect(regularFileMode(reservedA.reservation.unitPath), 'the A stop removed the kept A plist').toBe(0o600)
    expect(launchdJob(environment, reservedA.reservation.unitName)).toBe('not-loaded')
    assertADefinitionUnchanged('after the A stop')
    await assertBUnchanged('after the A stop')

    // ── A start: the recovered A Host is a new authenticated identity ───────
    const startedA2 = requireStatusFields(await sceneA.runProfileDaemon('start'), {
      host: 'ready', manager: 'launchd', unit: reservedA.reservation.unitName, 'unit-state': 'running',
    }, 'Profile A start after stop')
    expect(startedA2.instance).not.toBe(startedA.instance)
    const hostAPid2 = Number(startedA2.pid)
    const birthA2 = kernelBirth(hostAPid2)
    expect((await sceneA.verifyManagedService()).observation).toMatchObject({
      state: 'managed-active', mainPid: hostAPid2, authenticatedHostReady: true,
    })
    assertADefinitionUnchanged('after the A start')
    await assertBUnchanged('after the A start')

    // ── A ACTIVE restart: old A identity terminal, new authenticated A ─────
    const restartedA = requireStatusFields(await sceneA.runProfileDaemon('restart'), {
      host: 'ready', manager: 'launchd', unit: reservedA.reservation.unitName, 'unit-state': 'running',
    }, 'Profile A active restart')
    expect(restartedA.instance).not.toBe(startedA2.instance)
    const hostAPid3 = Number(restartedA.pid)
    expect(hostAPid3).not.toBe(hostAPid2)
    await waitForKernelTerminal(hostAPid2, birthA2, 'Profile A Host replaced by the active restart')
    const birthA3 = kernelBirth(hostAPid3)
    expect((await sceneA.verifyManagedService()).observation).toMatchObject({
      state: 'managed-active', mainPid: hostAPid3, authenticatedHostReady: true,
    })
    const jobAAfterRestart = launchdJob(environment, reservedA.reservation.unitName)
    if (jobAAfterRestart === 'not-loaded' || jobAAfterRestart === 'unknown') throw new Error('the restarted A job is not loaded')
    expect(realpathSync(jobAAfterRestart.path), 'the restarted A job source changed').toBe(realpathSync(reservedA.reservation.unitPath))
    expect(jobAAfterRestart.pid).toBe(hostAPid3)
    assertADefinitionUnchanged('after the A active restart')
    await assertBUnchanged('after the A active restart')

    // ── an ACTIVE A uninstall removes only A ───────────────────────────────
    const uninstalledA = requireStatusFields(await sceneA.runProfileDaemon('uninstall'), {
      host: 'unknown', manager: 'unmanaged', compatibility: 'unknown', unit: 'none', 'unit-state': 'not-found',
    }, 'Profile A active uninstall')
    expect(uninstalledA.pid).toBeUndefined()
    await waitForKernelTerminal(hostAPid3, birthA3, 'Profile A Host after uninstall')
    assertPathAbsent(reservedA.reservation.unitPath)
    expect(launchdJob(environment, reservedA.reservation.unitName)).toBe('not-loaded')
    expect((await sceneA.verifyManagedService()).observation).toMatchObject({
      state: 'removed', file: 'absent', managerState: 'not-loaded', mainPid: null,
    })
    await assertBUnchanged('after the A active uninstall')

    // ── B has its own normal terminal path ─────────────────────────────────
    requireStatusFields(await liveB.runProfileDaemon('stop'), {
      host: 'stopped', manager: 'unmanaged', unit: reservedB.reservation.unitName, 'unit-state': 'not-found',
    }, 'Profile B stop')
    await waitForKernelTerminal(hostBPid, birthB, 'Profile B Host after stop')
    const uninstalledB = requireStatusFields(await liveB.runProfileDaemon('uninstall'), {
      host: 'unknown', manager: 'unmanaged', compatibility: 'unknown', unit: 'none', 'unit-state': 'not-found',
    }, 'Profile B uninstall')
    expect(uninstalledB.pid).toBeUndefined()
    assertPathAbsent(reservedB.reservation.unitPath)
    expect((await liveB.verifyManagedService()).observation).toMatchObject({ state: 'removed', file: 'absent' })
  } catch (error) {
    primary = error
    throw error
  } finally {
    const cleanupErrors: unknown[] = []
    for (const [label, scene] of [['B', sceneB], ['A', sceneA]] as const) {
      if (scene === undefined) continue
      try {
        await scene.dispose()
      } catch (cleanupError) {
        cleanupErrors.push(new Error(`Scene ${label} cleanup: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`))
      }
    }
    if (cleanupErrors.length > 0) {
      if (primary !== undefined) throw new AggregateError([primary, ...cleanupErrors], 'the two-Profile launchd case failed and cleanup also failed')
      throw cleanupErrors.length === 1 ? cleanupErrors[0] : new AggregateError(cleanupErrors, 'the two-Profile launchd Scene cleanup failed')
    }
  }
})
