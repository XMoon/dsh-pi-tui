/**
 * P4-B §5.1: the installed systemd Host lifecycle through the PUBLIC daemon
 * entry (Platform + real Process).
 *
 * One single-candidate Process Scene reserves and installs ONE run-owned
 * systemd user unit, then a real public `dsh --profile pi-tui` Client starts
 * the Host through the manager. A second warm Client shares that Host; the Host
 * survives both Client exits. A real manager stop, an official CLI start and a
 * real `Restart=on-failure` after one exact owned MainPID SIGKILL are proved; an
 * authentication negative confirms that an ACTIVE manager is not readiness, and
 * the explicit verified-unit stop still recovers. Finally a normal
 * start/stop/uninstall proves recoverability.
 *
 * Evidence level: real current-user systemd manager, real installed packed
 * public CLI/Client and Host processes, real kernel identities and the real
 * authenticated Host material. It does not repeat the full U3 upgrade
 * Session/credential matrix or the full UI matrix.
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, test } from 'vitest'

import { createSplitProcessScene, type PublicDaemonLaunch } from '../../../support/split-process-fixture.ts'
import {
  fileMode,
  parseStatusFields,
  requireStatusFields,
  waitForManagedAuthentication,
} from '../../../support/split-native-process-qualification.ts'
import {
  kernelBirth,
  kernelState,
  observeUnitState,
  requireSystemdEnvironment,
  systemctlUser,
  unitFilePath,
  waitForKernelTerminal,
  waitForUnitState,
} from './qualification.ts'

const TEST_TITLE = 'starts and recovers an installed systemd Host through the public daemon entry'
const TEST_TIMEOUT_MS = 900_000

test(TEST_TITLE, async () => {
  const environment = requireSystemdEnvironment()
  const scene = await createSplitProcessScene({ native: 'systemd' })
  let primary: unknown
  const launches: PublicDaemonLaunch[] = []
  try {
    // ── one real reservation, then the official install ─────────────────────
    const reserved = await scene.reserveManagedService()
    expect(reserved.observation.state, 'the reservation is not a fresh absent unit').toBe('reserved-but-absent')
    expect(reserved.observation).toMatchObject({
      managerState: 'not-loaded',
      managerObserved: true,
      ownerVerified: false,
      mainPid: null,
      authenticatedHostReady: false,
    })
    const reservation = reserved.reservation
    expect(reservation.manager).toBe('systemd')
    expect(reservation.uid).toBe(environment.uid)
    expect(reservation.profile).toBe('pi-tui')
    expect(reservation.scopeId).toBe(scene.scope.scopeId)
    expect(reservation.oldBuildId).toBe(scene.scope.buildId)
    expect(reservation.unitPath).toBe(unitFilePath(environment, reservation.unitName))

    const install = await scene.runProfileDaemon('install')
    expect(install.exitCode, 'daemon install failed').toBe(0)
    expect(parseStatusFields(install.stdout)).toMatchObject({ profile: 'pi-tui', unit: reservation.unitName })
    const installed = await scene.verifyManagedService()
    expect(installed.observation).toMatchObject({
      state: 'installed-inactive',
      file: 'owned',
      managerState: 'inactive',
      ownerVerified: true,
      managerObserved: true,
      mainPid: null,
      activeState: 'inactive',
      loadState: 'loaded',
      authenticatedHostReady: false,
    })
    expect(fileMode(reservation.unitPath), 'the generated unit is not 0600').toBe(0o600)
    const installedUnit = observeUnitState(environment, reservation.unitName, 'installed inactive unit')
    expect(installedUnit.activeState).toBe('inactive')
    expect(installedUnit.mainPid).toBe(0)

    // ── a real public cold Client starts the Host through the manager ───────
    const cold = await scene.startPublicDaemon({ label: 'managed-cold', backend: 'daemon' })
    launches.push(cold)
    expect(cold.ready, 'the public cold Client never reached a usable surface').toBe(true)
    expect(cold.host, 'the public cold launch captured no Host').not.toBeNull()
    expect(cold.host!.native, 'the public Host was not the manager-owned Host').toBe(true)
    expect(cold.cli).not.toBeNull()
    expect(cold.client).not.toBeNull()
    const coldHost = cold.host!
    expect(coldHost.scopeId).toBe(scene.scope.scopeId)
    expect(coldHost.buildId).toBe(scene.scope.buildId)
    expect(coldHost.instanceId).toBeTruthy()
    const coldObservation = (await scene.verifyManagedService()).observation
    expect(coldObservation).toMatchObject({
      state: 'managed-active',
      file: 'owned',
      managerState: 'active',
      ownerVerified: true,
      mainPid: coldHost.pid,
      authenticatedHostReady: true,
    })
    expect(coldObservation.authenticatedHostPid).toBe(coldHost.pid)

    // ── a second warm Client shares the same single Host ────────────────────
    const warm = await scene.startPublicDaemon({ label: 'managed-warm', backend: 'daemon' })
    launches.push(warm)
    expect(warm.ready, 'the warm public Client never reached a usable surface').toBe(true)
    expect(warm.host!.pid, 'the warm Client started or attached to another Host').toBe(coldHost.pid)
    expect(warm.host!.instanceId).toBe(coldHost.instanceId)
    const warmObservation = (await scene.verifyManagedService()).observation
    expect(warmObservation.mainPid).toBe(coldHost.pid)
    expect(warmObservation.authenticatedHostReady).toBe(true)

    // The first Client closes; the second stays usable and the Host remains.
    await cold.submit('/exit')
    expect((await cold.waitForExit(120_000)).code, 'the first managed Client did not exit 0').toBe(0)
    await cold.close()
    const afterFirst = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'systemd',
      unit: reservation.unitName,
      'unit-state': 'active',
      compatibility: 'compatible',
    }, 'status after the first Client exit')
    expect(Number(afterFirst.pid)).toBe(coldHost.pid)
    // The sibling `/exit` is a real accepted interaction on the shared seat.
    await warm.submit('/exit')
    expect((await warm.waitForExit(120_000)).code, 'the second managed Client did not exit 0').toBe(0)
    await warm.close()
    const afterBoth = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'systemd',
      unit: reservation.unitName,
      'unit-state': 'active',
    }, 'status after both Clients exit')
    expect(Number(afterBoth.pid)).toBe(coldHost.pid)
    const activeAfterClients = (await scene.verifyManagedService()).observation
    expect(activeAfterClients).toMatchObject({ state: 'managed-active', mainPid: coldHost.pid, authenticatedHostReady: true })

    // ── a real manager stop, then the official CLI start ────────────────────
    const stoppedUnit = systemctlUser(['stop', reservation.unitName], environment)
    expect(stoppedUnit.status, `systemctl --user stop failed: ${stoppedUnit.stderr}`).toBe(0)
    await waitForKernelTerminal(coldHost.pid, coldHost.birth, 'the manager-stopped Host')
    const inactiveUnit = observeUnitState(environment, reservation.unitName, 'manager-stopped unit')
    expect(inactiveUnit.activeState).toBe('inactive')
    expect(inactiveUnit.mainPid).toBe(0)

    const started = requireStatusFields(await scene.runProfileDaemon('start'), {
      host: 'ready',
      manager: 'systemd',
      unit: reservation.unitName,
      'unit-state': 'active',
      compatibility: 'compatible',
    }, 'the official managed start after the manager stop')
    const generationA = Number(started.pid)
    expect(Number.isInteger(generationA) && generationA > 0, 'the official start published no Host PID').toBe(true)
    expect(started.instance).toBeTruthy()
    const generationAObservation = (await scene.verifyManagedService()).observation
    expect(generationAObservation).toMatchObject({ state: 'managed-active', mainPid: generationA, authenticatedHostReady: true })
    const generationAUnit = observeUnitState(environment, reservation.unitName, 'the official managed start unit')
    expect(generationAUnit.mainPid).toBe(generationA)

    // ── systemd Restart=on-failure after one exact owned MainPID SIGKILL ────
    const killedPid = generationA
    const killedBirth = kernelBirth(killedPid)
    process.kill(killedPid, 'SIGKILL')
    const restartedUnit = await waitForUnitState(environment, reservation.unitName,
      facts => facts.activeState === 'active' && facts.mainPid > 0 && facts.mainPid !== killedPid,
      'the systemd auto-restarted unit', 120_000)
    const restartedPid = restartedUnit.mainPid
    await waitForKernelTerminal(killedPid, killedBirth, 'the crashed Host generation')
    const restartedObservation = (await waitForManagedAuthentication(scene, 'the systemd auto-restarted Host', restartedPid)).observation
    expect(restartedObservation).toMatchObject({ state: 'managed-active', mainPid: restartedPid, authenticatedHostReady: true })
    const restartedStatus = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'systemd',
      unit: reservation.unitName,
      'unit-state': 'active',
    }, 'status of the auto-restarted Host')
    expect(Number(restartedStatus.pid)).toBe(restartedPid)
    expect(restartedStatus.instance).not.toBe(started.instance)

    // ── authentication negative: ACTIVE manager is not authenticated readiness
    const targetHost = { pid: restartedPid, birth: kernelBirth(restartedPid) }
    const launchPath = join(scene.scopeDir, 'launch.json')
    const originalLaunch = readFileSync(launchPath)
    let authNegativeFinished = false
    try {
      const material = JSON.parse(originalLaunch.toString('utf8')) as Record<string, any>
      material.connectUrl = String(material.connectUrl).replace(/token=[^&]+/u, 'token=tampered')
      writeFileSync(launchPath, `${JSON.stringify(material)}\n`, { mode: 0o600 })

      const refused = await scene.startPublicDaemon({ label: 'managed-auth-negative', backend: 'daemon' })
      launches.push(refused)
      expect(refused.refused, 'the tampered Host identity was not a real product refusal').toBe(true)
      expect(refused.exit, 'the refused public Client published no real exit').not.toBeNull()
      expect(refused.exit!.code, 'the refused public Client did not exit nonzero').not.toBe(0)
      expect(refused.exit!.signal).toBeNull()
      expect(refused.exitText, 'the public refusal does not carry the product authentication classification')
        .toMatch(/HOST_AUTH_FAILED|HOST_IDENTITY_MISMATCH|HOST_IDENTITY_REFUSED|LOCAL_FILE_UNSAFE/u)
      await refused.close()

      const failedStatus = await scene.runProfileDaemon('status', { expectExitFailure: true })
      expect(failedStatus.exitCode, 'a Host that fails authentication must make status nonzero').not.toBe(0)
      const failedFields = parseStatusFields(failedStatus.stdout)
      // The real product contract: an unauthenticated live Host is exactly
      // `unresponsive`, never `ready`/`stopped`, and the manager attribution is
      // only claimed for an AUTHENTICATED Host whose MainPID it supervises.
      expect(failedFields.host, 'an unauthenticated live Host must be exactly unresponsive').toBe('unresponsive')
      expect(failedFields.manager, 'an unauthenticated Host must not claim manager supervision').toBe('unmanaged')
      expect(failedFields.unit, 'the failed status did not read this run installed unit').toBe(reservation.unitName)

      // The real Host identity/unit is unchanged by the failed authentication.
      const stillActive = (await scene.verifyManagedService()).observation
      expect(stillActive).toMatchObject({ state: 'managed-active', mainPid: restartedPid })
      expect(kernelState(restartedPid, targetHost.birth)).toBe('alive')

      // The explicit verified-unit stop still manages a real unit while auth fails.
      requireStatusFields(await scene.runProfileDaemon('stop'), {
        host: 'stopped',
        'unit-state': 'inactive',
      }, 'the explicit verified-unit stop under failed authentication')
      await waitForKernelTerminal(restartedPid, targetHost.birth, 'the auth-negative Host terminal')
      authNegativeFinished = true
    } finally {
      // Only an unfinished failure may need its original launch material back:
      // restore it when the SAME target generation is still the live Host.
      if (!authNegativeFinished && kernelState(restartedPid, targetHost.birth) === 'alive') {
        writeFileSync(launchPath, originalLaunch, { mode: 0o600 })
      }
    }

    // ── normal recovery: start, stop, uninstall ─────────────────────────────
    const recovered = requireStatusFields(await scene.runProfileDaemon('start'), {
      host: 'ready',
      manager: 'systemd',
      unit: reservation.unitName,
      'unit-state': 'active',
      compatibility: 'compatible',
    }, 'the recovered managed start')
    const recoveredObservation = (await scene.verifyManagedService()).observation
    expect(recoveredObservation).toMatchObject({ state: 'managed-active', mainPid: Number(recovered.pid), authenticatedHostReady: true })
    requireStatusFields(await scene.runProfileDaemon('stop'), { host: 'stopped', 'unit-state': 'inactive' }, 'the recovered managed stop')
    const uninstalled = requireStatusFields(await scene.runProfileDaemon('uninstall'), {
      unit: 'none',
      'unit-state': 'not-found',
      'unit-file-state': 'not-found',
      host: 'unknown',
      manager: 'unmanaged',
      compatibility: 'unknown',
    }, 'the closing managed uninstall')
    expect(uninstalled.pid).toBeUndefined()
    const removed = await scene.verifyManagedService()
    expect(removed.observation).toMatchObject({ state: 'removed', file: 'absent', managerState: 'not-loaded', mainPid: null })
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
    try {
      await scene.dispose()
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError)
    }
    if (cleanupErrors.length > 0) {
      if (primary !== undefined) {
        throw new AggregateError([primary, ...cleanupErrors], 'the managed lifecycle case failed and Scene cleanup also failed')
      }
      throw cleanupErrors.length === 1 ? cleanupErrors[0] : new AggregateError(cleanupErrors, 'the managed lifecycle Scene cleanup failed')
    }
  }
}, TEST_TIMEOUT_MS)
