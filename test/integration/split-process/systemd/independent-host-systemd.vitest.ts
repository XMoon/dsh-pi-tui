/**
 * P4-B §5.2: one reachable current-user systemd manager, no unit yet, and the
 * real independent-Host → installed-unit transition (Platform).
 *
 * The Scene reserves THIS run's unit while its target is absent, then ONE real
 * public Client cold-starts the ordinary detached Host. The manager takes over
 * nothing: the status stays `manager=process, unit=none`. The Client exits and
 * the Host survives. An explicit `daemon install` beside the running
 * independent Host creates an owned inactive unit without migrating it, a warm
 * Client still reuses the same Host, the explicit public daemon stop ends the
 * old independent Host (the unit stays inactive), and only the NEXT official
 * CLI start launches the successor through systemd.
 *
 * It does not repeat the two-cold-Client convergence or the P4-I management
 * matrix; those remain the existing owners.
 */

import { expect, test } from 'vitest'

import { createSplitProcessScene, type PublicDaemonLaunch } from '../../../support/split-process-fixture.ts'
import {
  parseStatusFields,
  requireStatusFields,
} from '../../../support/split-native-process-qualification.ts'
import {
  kernelState,
  requireSystemdEnvironment,
  systemctlUser,
  unitFilePath,
  waitForKernelTerminal,
  waitForUnitState,
} from './qualification.ts'

const TEST_TITLE = 'takes over an independent Host through an explicitly installed systemd unit'
const TEST_TIMEOUT_MS = 900_000

test(TEST_TITLE, async () => {
  const environment = requireSystemdEnvironment()
  const scene = await createSplitProcessScene({ native: 'systemd' })
  let primary: unknown
  let reserved = false
  const launches: PublicDaemonLaunch[] = []
  try {
    // ── reserve with no seed and an absent/not-loaded unit ──────────────────
    const reservationSnapshot = await scene.reserveManagedService()
    reserved = true
    expect(reservationSnapshot.observation).toMatchObject({
      state: 'reserved-but-absent',
      file: 'absent',
      managerState: 'not-loaded',
      managerObserved: true,
      ownerVerified: false,
      mainPid: null,
      authenticatedHostReady: false,
    })
    const reservation = reservationSnapshot.reservation
    expect(reservation.scopeId).toBe(scene.scope.scopeId)
    expect(reservation.oldBuildId).toBe(scene.scope.buildId)
    expect(reservation.unitPath).toBe(unitFilePath(environment, reservation.unitName))
    const absent = systemctlUser([
      'show', reservation.unitName, '-p', 'LoadState', '-p', 'ActiveState', '-p', 'MainPID',
    ], environment)
    expect(absent.status).toBe(0)
    expect(parseStatusFields(absent.stdout)).toMatchObject({ LoadState: 'not-found', MainPID: '0' })

    // ── ONE real public cold Client starts the ordinary detached Host ───────
    const cold = await scene.startPublicDaemon({ label: 'independent-cold', backend: 'daemon' })
    launches.push(cold)
    expect(cold.ready, 'the public cold Client never reached a usable surface').toBe(true)
    expect(cold.host, 'the public cold launch captured no Host').not.toBeNull()
    expect(cold.host!.native, 'the independent Host was mislabelled as manager-owned').toBe(false)
    const independentHost = cold.host!
    expect(independentHost.scopeId).toBe(scene.scope.scopeId)
    expect(independentHost.buildId).toBe(scene.scope.buildId)
    const coldStatus = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'process',
      'user-manager': 'not-checked',
      unit: 'none',
      compatibility: 'compatible',
    }, 'the status of the cold independent Host')
    expect(Number(coldStatus.pid)).toBe(independentHost.pid)
    // The manager still owns no unit and no Host: the reservation target stays absent.
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'reserved-but-absent',
      file: 'absent',
      mainPid: null,
    })

    // ── a normal Client exit leaves the independent Host running ────────────
    await cold.submit('/exit')
    expect((await cold.waitForExit(120_000)).code, 'the cold Client did not exit 0').toBe(0)
    await cold.close()
    const survivor = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'process',
      unit: 'none',
    }, 'the status after the cold Client exit')
    expect(Number(survivor.pid)).toBe(independentHost.pid)
    expect(kernelState(independentHost.pid, independentHost.birth)).toBe('alive')

    // ── an explicit install beside the live Host must not migrate it ────────
    const install = await scene.runProfileDaemon('install')
    expect(install.exitCode, `daemon install beside the independent Host failed: ${install.stderr}`).toBe(0)
    expect(parseStatusFields(install.stdout)).toMatchObject({ profile: 'pi-tui', unit: reservation.unitName })
    const installed = await scene.verifyManagedService()
    expect(installed.observation).toMatchObject({
      state: 'installed-inactive',
      file: 'owned',
      managerState: 'inactive',
      ownerVerified: true,
      mainPid: null,
      authenticatedHostReady: false,
    })
    const afterInstall = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'process',
      unit: reservation.unitName,
    }, 'the status after install beside the independent Host')
    expect(Number(afterInstall.pid)).toBe(independentHost.pid)
    expect(afterInstall.instance).toBe(coldStatus.instance)

    // ── the official warm CLI start reuses that same Host; the installed unit
    //    stays inactive and does not take it over ─────────────────────────────
    const warmStart = requireStatusFields(await scene.runProfileDaemon('start'), {
      host: 'ready',
      compatibility: 'compatible',
      pid: String(independentHost.pid),
      instance: coldStatus.instance,
    }, 'the official warm CLI start beside the independent Host')
    expect(warmStart.instance).toBe(coldStatus.instance)
    const warmStatus = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'process',
      unit: reservation.unitName,
      'unit-state': 'inactive',
    }, 'the status after the warm CLI start')
    expect(Number(warmStatus.pid)).toBe(independentHost.pid)
    expect(warmStatus.instance).toBe(coldStatus.instance)

    // ── the explicit public daemon stop ends the detached Host only ─────────
    await cold.stopHost()
    await waitForKernelTerminal(independentHost.pid, independentHost.birth, 'the stopped independent Host')
    const afterPublicStop = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'stopped',
      manager: 'unmanaged',
      unit: reservation.unitName,
      'unit-state': 'inactive',
    }, 'the status after the explicit public daemon stop')
    expect(afterPublicStop.pid).toBeUndefined()
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'installed-inactive',
      file: 'owned',
      managerState: 'inactive',
      mainPid: null,
    })
    const inactiveUnit = systemctlUser([
      'show', reservation.unitName, '-p', 'ActiveState', '-p', 'MainPID',
    ], environment)
    expect(parseStatusFields(inactiveUnit.stdout)).toMatchObject({ ActiveState: 'inactive', MainPID: '0' })

    // ── only the NEXT official CLI start launches through systemd ───────────
    const managed = requireStatusFields(await scene.runProfileDaemon('start'), {
      host: 'ready',
      manager: 'systemd',
      unit: reservation.unitName,
      'unit-state': 'active',
      compatibility: 'compatible',
    }, 'the official CLI start through the installed unit')
    const managedPid = Number(managed.pid)
    expect(Number.isInteger(managedPid) && managedPid > 0, 'the managed start published no Host PID').toBe(true)
    expect(managed.instance).toBeTruthy()
    expect(managed.instance).not.toBe(coldStatus.instance)
    const managedObservation = (await scene.verifyManagedService()).observation
    expect(managedObservation).toMatchObject({ state: 'managed-active', mainPid: managedPid, authenticatedHostReady: true })
    const activeUnit = systemctlUser([
      'show', reservation.unitName, '-p', 'ActiveState', '-p', 'MainPID',
    ], environment)
    expect(parseStatusFields(activeUnit.stdout)).toMatchObject({ ActiveState: 'active', MainPID: String(managedPid) })
    const managedStatus = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'systemd',
      unit: reservation.unitName,
      'unit-state': 'active',
    }, 'the managed status after takeover')
    expect(Number(managedStatus.pid)).toBe(managedPid)

    // ── final stop and uninstall leave no owned service ─────────────────────
    requireStatusFields(await scene.runProfileDaemon('stop'), { host: 'stopped', 'unit-state': 'inactive' }, 'the closing managed stop')
    await waitForUnitState(environment, reservation.unitName, facts => facts.activeState === 'inactive' && facts.mainPid === 0,
      'the closing managed stop unit', 60_000)
    const uninstalled = requireStatusFields(await scene.runProfileDaemon('uninstall'), {
      unit: 'none',
      'unit-state': 'not-found',
      'unit-file-state': 'not-found',
      host: 'unknown',
      manager: 'unmanaged',
      compatibility: 'unknown',
    }, 'the closing managed uninstall')
    expect(uninstalled.pid).toBeUndefined()
    expect((await scene.verifyManagedService()).observation).toMatchObject({ state: 'removed', file: 'absent', mainPid: null })
  } catch (error) {
    primary = error
    throw error
  } finally {
    const cleanupErrors: unknown[] = []
    for (const launch of [...launches].reverse()) {
      if (launch.closed) continue
      try {
        await launch.reclaim()
      } catch (cleanupError) {
        cleanupErrors.push(new Error(`${launch.label} reclaim: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`))
      }
    }
    if (reserved) {
      try {
        const state = (await scene.verifyManagedService()).observation.state
        if (state !== 'managed-active') {
          const owner = [...launches].reverse().find(launch => launch.host !== null
            && kernelState(launch.host.pid, launch.host.birth) === 'alive')
          if (owner !== undefined) await owner.stopHost()
        }
      } catch (cleanupError) {
        cleanupErrors.push(new Error(`detached Host teardown: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`))
      }
    }
    try {
      await scene.dispose()
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError)
    }
    if (cleanupErrors.length > 0) {
      if (primary !== undefined) {
        throw new AggregateError([primary, ...cleanupErrors], 'the independent-to-managed case failed and Scene cleanup also failed')
      }
      throw cleanupErrors.length === 1 ? cleanupErrors[0] : new AggregateError(cleanupErrors, 'the independent-to-managed Scene cleanup failed')
    }
  }
}, TEST_TIMEOUT_MS)
