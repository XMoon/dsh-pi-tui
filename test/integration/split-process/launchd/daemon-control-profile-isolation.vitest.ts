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

import { readFileSync } from 'node:fs'

import { expect, test } from 'vitest'

import { createSplitProcessScene, type SplitProcessScene } from '../../../support/split-process-fixture.ts'
import { requireStatusFields } from '../../../support/split-native-process-qualification.ts'
import {
  kernelBirth,
  kernelState,
  launchdJob,
  launchdServiceTarget,
  plistSnapshot,
  regularFileMode,
  waitForKernelTerminal,
} from './qualification.ts'

const TEST_TITLE = 'keeps two active LaunchAgents isolated during Profile control operations'
const TEST_TIMEOUT_MS = 1_200_000

test(TEST_TITLE, async () => {
  const sceneA = await createSplitProcessScene({ native: 'launchd' })
  let sceneB: SplitProcessScene | undefined
  let primary: unknown
  try {
    sceneB = await createSplitProcessScene({ native: 'launchd' })
    const reservedA = await sceneA.reserveManagedService()
    const reservedB = await sceneB.reserveManagedService()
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
    expect(launchdServiceTarget(environment, sceneB.scope.scopeId).plistPath).toBe(reservedB.reservation.unitPath)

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
    const startedB = requireStatusFields(await sceneB.runProfileDaemon('start'), {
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
    expect((await sceneB.verifyManagedService()).observation).toMatchObject({
      state: 'managed-active', mainPid: hostBPid, authenticatedHostReady: true,
    })
    const jobA = launchdJob(environment, reservedA.reservation.unitName)
    const jobB = launchdJob(environment, reservedB.reservation.unitName)
    if (jobA === 'not-loaded' || jobA === 'unknown' || jobB === 'not-loaded' || jobB === 'unknown') {
      throw new Error('the two run-owned launchd jobs are not both loaded')
    }
    expect(jobA.pid).toBe(hostAPid)
    expect(jobB.pid).toBe(hostBPid)
    const plistB = plistSnapshot(reservedB.reservation.unitPath)
    expect(plistB.mode).toBe(0o600)

    // ── A stop must not touch B ─────────────────────────────────────────────
    requireStatusFields(await sceneA.runProfileDaemon('stop'), {
      host: 'stopped', manager: 'unmanaged', unit: reservedA.reservation.unitName, 'unit-state': 'not-found',
    }, 'Profile A stop')
    await waitForKernelTerminal(hostAPid, birthA, 'Profile A Host after stop')
    expect(kernelState(hostBPid, birthB), 'stopping A terminated the B Host').toBe('alive')
    const bAfterAStop = requireStatusFields(await sceneB.runProfileDaemon('status'), {
      host: 'ready', manager: 'launchd', unit: reservedB.reservation.unitName, 'unit-state': 'running',
    }, 'Profile B status after A stop')
    expect(Number(bAfterAStop.pid)).toBe(hostBPid)
    expect(bAfterAStop.instance).toBe(startedB.instance)
    expect(regularFileMode(reservedA.reservation.unitPath), 'the A stop removed the kept A plist').toBe(0o600)
    expect(launchdJob(environment, reservedA.reservation.unitName)).toBe('not-loaded')
    expect(kernelState(hostBPid, birthB)).toBe('alive')

    // ── A start/restart must not touch B ───────────────────────────────────
    const restartedA = requireStatusFields(await sceneA.runProfileDaemon('start'), {
      host: 'ready', manager: 'launchd', unit: reservedA.reservation.unitName, 'unit-state': 'running',
    }, 'Profile A restart')
    expect(restartedA.instance).not.toBe(startedA.instance)
    const restartedAPid = Number(restartedA.pid)
    const restartedABirth = kernelBirth(restartedAPid)
    expect((await sceneA.verifyManagedService()).observation).toMatchObject({
      state: 'managed-active', mainPid: restartedAPid, authenticatedHostReady: true,
    })
    expect(kernelState(hostBPid, birthB), 'restarting A terminated the B Host').toBe('alive')
    const bAfterARestart = requireStatusFields(await sceneB.runProfileDaemon('status'), {
      host: 'ready', manager: 'launchd', unit: reservedB.reservation.unitName, 'unit-state': 'running',
    }, 'Profile B status after A restart')
    expect(Number(bAfterARestart.pid)).toBe(hostBPid)
    expect(bAfterARestart.instance).toBe(startedB.instance)

    // ── an ACTIVE A uninstall removes only A ───────────────────────────────
    const uninstalledA = requireStatusFields(await sceneA.runProfileDaemon('uninstall'), {
      host: 'stopped', manager: 'unmanaged', unit: 'none', 'unit-state': 'not-found',
    }, 'Profile A active uninstall')
    expect(uninstalledA.pid).toBeUndefined()
    await waitForKernelTerminal(restartedAPid, restartedABirth, 'Profile A Host after uninstall')
    expect(regularFileMode(reservedA.reservation.unitPath), 'the A uninstall left the A plist').toBeUndefined()
    expect(launchdJob(environment, reservedA.reservation.unitName)).toBe('not-loaded')
    expect((await sceneA.verifyManagedService()).observation).toMatchObject({
      state: 'removed', file: 'absent', managerState: 'not-loaded', mainPid: null,
    })
    expect(readFileSync(reservedB.reservation.unitPath), 'the A uninstall rewrote the B plist')
      .toEqual(plistB.bytes)
    expect(regularFileMode(reservedB.reservation.unitPath), 'the A uninstall changed the B plist mode').toBe(plistB.mode)
    const bAfterAUninstall = requireStatusFields(await sceneB.runProfileDaemon('status'), {
      host: 'ready', manager: 'launchd', unit: reservedB.reservation.unitName, 'unit-state': 'running',
    }, 'Profile B after A uninstall')
    expect(Number(bAfterAUninstall.pid)).toBe(hostBPid)
    expect(kernelState(hostBPid, birthB), 'uninstalling A terminated the B Host').toBe('alive')
    const jobBAfter = launchdJob(environment, reservedB.reservation.unitName)
    if (jobBAfter === 'not-loaded' || jobBAfter === 'unknown') throw new Error('the B job is no longer loaded')
    expect(jobBAfter.pid).toBe(hostBPid)

    // ── B has its own normal terminal path ─────────────────────────────────
    requireStatusFields(await sceneB.runProfileDaemon('stop'), {
      host: 'stopped', manager: 'unmanaged', unit: reservedB.reservation.unitName, 'unit-state': 'not-found',
    }, 'Profile B stop')
    await waitForKernelTerminal(hostBPid, birthB, 'Profile B Host after stop')
    const uninstalledB = requireStatusFields(await sceneB.runProfileDaemon('uninstall'), {
      host: 'stopped', unit: 'none', 'unit-state': 'not-found',
    }, 'Profile B uninstall')
    expect(uninstalledB.pid).toBeUndefined()
    expect(regularFileMode(reservedB.reservation.unitPath), 'the B uninstall left the B plist').toBeUndefined()
    expect((await sceneB.verifyManagedService()).observation).toMatchObject({ state: 'removed', file: 'absent' })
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
}, TEST_TIMEOUT_MS)
