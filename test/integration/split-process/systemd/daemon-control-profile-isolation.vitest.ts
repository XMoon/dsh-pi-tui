/**
 * P4-B §5.4: two independent Profiles, two run-owned systemd units, ONE real
 * current-user manager (the accepted two-Profile topology).
 *
 * Both Scenes are real installed candidates with distinct canonical profile
 * paths, distinct scopes and distinct units. Both Hosts are active at the same
 * time. Stopping, restarting and uninstalling A never changes B's unit, source
 * or authenticated Host. One temporary foreign definition proves the read-only
 * ownership refusal without rewriting anything; one set of retired metadata
 * proves install/restart preserve user bytes; the product uninstall removes
 * only A's unit.
 *
 * Evidence level: two real Scenes under the same Worker, the real manager and
 * the real authenticated Host identities. It does not repeat P4-I's two
 * independent no-unit Hosts or the complete Unit-level foreign matrix.
 */

import { readFileSync, writeFileSync } from 'node:fs'

import { expect, test } from 'vitest'

import { createSplitProcessScene, type SplitProcessScene } from '../../../support/split-process-fixture.ts'
import {
  fileMode,
  parseStatusFields,
  requireStatusFields,
} from '../../../support/split-native-process-qualification.ts'
import {
  kernelBirth,
  kernelState,
  observeUnitState,
  requireSystemdEnvironment,
  systemctlUser,
  waitForKernelTerminal,
  waitForUnitState,
} from './qualification.ts'

const TEST_TITLE = 'keeps two run-owned systemd Profiles isolated across stop restart and uninstall'
const TEST_TIMEOUT_MS = 900_000

test(TEST_TITLE, async () => {
  const environment = requireSystemdEnvironment()
  const sceneA = await createSplitProcessScene({ native: 'systemd' })
  let sceneB: SplitProcessScene | undefined
  let primary: unknown
  try {
    sceneB = await createSplitProcessScene({ native: 'systemd' })
    const reservedA = await sceneA.reserveManagedService()
    const reservedB = await sceneB.reserveManagedService()
    expect(reservedA.observation.state).toBe('reserved-but-absent')
    expect(reservedB.observation.state).toBe('reserved-but-absent')
    expect(reservedA.reservation.scopeId).not.toBe(reservedB.reservation.scopeId)
    expect(reservedA.reservation.unitName).not.toBe(reservedB.reservation.unitName)
    expect(reservedA.reservation.unitPath).not.toBe(reservedB.reservation.unitPath)

    for (const [label, scene] of [['A', sceneA], ['B', sceneB]] as const) {
      const install = await scene.runProfileDaemon('install')
      expect(install.exitCode, `Profile ${label} install failed: ${install.stderr}`).toBe(0)
    }
    const startedA = requireStatusFields(await sceneA.runProfileDaemon('start'), {
      host: 'ready', manager: 'systemd', unit: reservedA.reservation.unitName, 'unit-state': 'active',
    }, 'Profile A start')
    const startedB = requireStatusFields(await sceneB.runProfileDaemon('start'), {
      host: 'ready', manager: 'systemd', unit: reservedB.reservation.unitName, 'unit-state': 'active',
    }, 'Profile B start')
    const hostAPid = Number(startedA.pid)
    const hostBPid = Number(startedB.pid)
    expect(hostAPid).not.toBe(hostBPid)
    expect(startedA.instance).not.toBe(startedB.instance)
    const birthA = kernelBirth(hostAPid)
    const birthB = kernelBirth(hostBPid)
    expect((await sceneA.verifyManagedService()).observation).toMatchObject({ state: 'managed-active', mainPid: hostAPid, authenticatedHostReady: true })
    expect((await sceneB.verifyManagedService()).observation).toMatchObject({ state: 'managed-active', mainPid: hostBPid, authenticatedHostReady: true })
    const unitBText = readFileSync(reservedB.reservation.unitPath, 'utf8')
    const unitBMode = fileMode(reservedB.reservation.unitPath)

    // ── A stop must not touch B ─────────────────────────────────────────────
    requireStatusFields(await sceneA.runProfileDaemon('stop'), { host: 'stopped' }, 'Profile A stop')
    await waitForKernelTerminal(hostAPid, birthA, 'Profile A Host after stop')
    expect(kernelState(hostBPid, birthB), 'stopping A terminated the B Host').toBe('alive')
    const bAfterAStop = requireStatusFields(await sceneB.runProfileDaemon('status'), {
      host: 'ready', manager: 'systemd', unit: reservedB.reservation.unitName, 'unit-state': 'active',
    }, 'Profile B status after A stop')
    expect(Number(bAfterAStop.pid)).toBe(hostBPid)
    expect(bAfterAStop.instance).toBe(startedB.instance)
    expect(observeUnitState(environment, reservedB.reservation.unitName, 'B unit after A stop')).toMatchObject({
      activeState: 'active', mainPid: hostBPid,
    })

    // ── A restart must not touch B ──────────────────────────────────────────
    const restartedA = requireStatusFields(await sceneA.runProfileDaemon('restart'), {
      host: 'ready', manager: 'systemd', unit: reservedA.reservation.unitName, 'unit-state': 'active',
    }, 'Profile A restart')
    expect(restartedA.instance).not.toBe(startedA.instance)
    const restartedAPid = Number(restartedA.pid)
    const restartedABirth = kernelBirth(restartedAPid)
    expect((await sceneA.verifyManagedService()).observation).toMatchObject({ state: 'managed-active', mainPid: restartedAPid, authenticatedHostReady: true })
    expect(kernelState(hostBPid, birthB), 'restarting A terminated the B Host').toBe('alive')
    const bAfterARestart = requireStatusFields(await sceneB.runProfileDaemon('status'), {
      host: 'ready', manager: 'systemd', unit: reservedB.reservation.unitName, 'unit-state': 'active',
    }, 'Profile B status after A restart')
    expect(Number(bAfterARestart.pid)).toBe(hostBPid)
    expect(bAfterARestart.instance).toBe(startedB.instance)

    // ── one temporary foreign definition is refused read-only ──────────────
    requireStatusFields(await sceneA.runProfileDaemon('stop'), { host: 'stopped' }, 'Profile A stop before the foreign control')
    await waitForKernelTerminal(restartedAPid, restartedABirth, 'Profile A Host before the foreign control')
    const unitAPath = reservedA.reservation.unitPath
    const ownUnitA = readFileSync(unitAPath, 'utf8')
    const foreign = `[Unit]\nDescription=foreign qualification unit\nX-DshPiTuiOwner=foreign-qualification\nX-DshPiTuiScopeId=${'f'.repeat(64)}\n\n[Service]\nType=oneshot\nExecStart=/bin/true\n`
    writeFileSync(unitAPath, foreign, { mode: 0o600 })
    try {
      expect(systemctlUser(['daemon-reload'], environment).status).toBe(0)
      const refused = await sceneA.runProfileDaemon('status', { expectExitFailure: true })
      expect(refused.exitCode, 'a foreign unit must be refused with a nonzero identity refusal').toBe(3)
      expect(readFileSync(unitAPath, 'utf8'), 'the foreign unit was rewritten').toBe(foreign)
      const bUnchanged = requireStatusFields(await sceneB.runProfileDaemon('status'), { host: 'ready' }, 'Profile B after the foreign refusal')
      expect(Number(bUnchanged.pid)).toBe(hostBPid)
      expect((await sceneB.verifyManagedService()).observation).toMatchObject({ state: 'managed-active', mainPid: hostBPid })
    } finally {
      writeFileSync(unitAPath, ownUnitA, { mode: 0o600 })
      expect(systemctlUser(['daemon-reload'], environment).status).toBe(0)
    }

    // ── retired metadata is preserved by install and restart ───────────────
    const historicalA = ownUnitA.replace(
      'X-DshPiTuiOwner=local-host-manager-v1',
      `X-DshPiTuiOwner=local-host-manager-v1\nX-DshPiTuiProfileIdentity=${'a'.repeat(64)}\nX-DshPiTuiInstallBuild=${'b'.repeat(64)}`,
    )
    expect(historicalA).not.toBe(ownUnitA)
    writeFileSync(unitAPath, historicalA, { mode: 0o600 })
    expect(systemctlUser(['daemon-reload'], environment).status).toBe(0)
    const reinstalled = await sceneA.runProfileDaemon('install')
    expect(reinstalled.exitCode).toBe(0)
    expect(readFileSync(unitAPath, 'utf8'), 'install rewrote the retired-metadata user definition').toBe(historicalA)
    const historicalStart = requireStatusFields(await sceneA.runProfileDaemon('restart'), {
      host: 'ready', manager: 'systemd', unit: reservedA.reservation.unitName, 'unit-state': 'active',
    }, 'Profile A historical restart')
    const historicalPid = Number(historicalStart.pid)
    expect(readFileSync(unitAPath, 'utf8'), 'restart rewrote the retired-metadata user definition').toBe(historicalA)
    expect(observeUnitState(environment, reservedA.reservation.unitName, 'A unit after historical restart').mainPid).toBe(historicalPid)
    expect((await sceneA.verifyManagedService()).observation).toMatchObject({ state: 'managed-active', mainPid: historicalPid, authenticatedHostReady: true })

    // ── A uninstall removes only A's unit; B stays untouched ───────────────
    const uninstalledA = requireStatusFields(await sceneA.runProfileDaemon('uninstall'), {
      unit: 'none', 'unit-state': 'not-found', 'unit-file-state': 'not-found', host: 'unknown', manager: 'unmanaged', compatibility: 'unknown',
    }, 'Profile A uninstall')
    expect(uninstalledA.pid).toBeUndefined()
    expect((await sceneA.verifyManagedService()).observation).toMatchObject({ state: 'removed', file: 'absent' })
    expect(readFileSync(reservedB.reservation.unitPath, 'utf8'), 'A uninstall rewrote the B unit').toBe(unitBText)
    expect(fileMode(reservedB.reservation.unitPath), 'A uninstall changed the B unit mode').toBe(unitBMode)
    const bAfterAUninstall = requireStatusFields(await sceneB.runProfileDaemon('status'), {
      host: 'ready', manager: 'systemd', unit: reservedB.reservation.unitName, 'unit-state': 'active',
    }, 'Profile B after A uninstall')
    expect(Number(bAfterAUninstall.pid)).toBe(hostBPid)
    expect(kernelState(hostBPid, birthB), 'uninstalling A terminated the B Host').toBe('alive')
    expect(observeUnitState(environment, reservedB.reservation.unitName, 'B unit after A uninstall')).toMatchObject({
      activeState: 'active', mainPid: hostBPid,
    })

    // ── B has its own normal terminal path ──────────────────────────────────
    requireStatusFields(await sceneB.runProfileDaemon('stop'), { host: 'stopped' }, 'Profile B stop')
    await waitForUnitState(environment, reservedB.reservation.unitName, facts => facts.activeState === 'inactive' && facts.mainPid === 0,
      'Profile B stopped unit', 60_000)
    const uninstalledB = requireStatusFields(await sceneB.runProfileDaemon('uninstall'), {
      unit: 'none', 'unit-state': 'not-found', 'unit-file-state': 'not-found', host: 'unknown', manager: 'unmanaged', compatibility: 'unknown',
    }, 'Profile B uninstall')
    expect(uninstalledB.pid).toBeUndefined()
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
      if (primary !== undefined) throw new AggregateError([primary, ...cleanupErrors], 'the two-Profile case failed and cleanup also failed')
      throw cleanupErrors.length === 1 ? cleanupErrors[0] : new AggregateError(cleanupErrors, 'the two-Profile Scene cleanup failed')
    }
  }
}, TEST_TIMEOUT_MS)
