/**
 * P4-C §4.1: the independent Host across a real LaunchAgent installation and
 * removal, and the detached re-entry after uninstall (Process + Platform).
 *
 * One single-candidate Process Scene reserves THIS run's launchd label while
 * no plist and no job exist, then ONE real public Client cold-starts the
 * ordinary detached Host. The GUI domain is reachable but the manager takes
 * over nothing. The Client exits and the Host survives. An explicit
 * `daemon install` beside the running independent Host creates an owned,
 * unloaded plist without migrating it; the warm CLI start still reuses the same
 * Host. `daemon uninstall` removes only the plist and the Host keeps running;
 * the explicit public daemon stop then ends that Host through the real
 * `removed` observation route. A second detached cold start begins a NEW Host,
 * an install + explicit stop keeps the plist, and only the NEXT official CLI
 * start launches a manager-owned Host that an active uninstall terminates.
 *
 * It does not repeat the universal independent daemon matrix already owned by
 * P4-I, nor any Session business.
 */

import { realpathSync } from 'node:fs'
import { join } from 'node:path'

import { expect, test } from 'vitest'

import { createSplitProcessScene, type PublicDaemonLaunch } from '../../../support/split-process-fixture.ts'
import { parseStatusFields, requireStatusFields } from '../../../support/split-native-process-qualification.ts'
import {
  assertPathAbsent,
  decodePlist,
  kernelBirth,
  kernelState,
  launchdJob,
  launchdServiceTarget,
  plistEnvironment,
  plistSnapshot,
  regularFileMode,
  waitForKernelTerminal,
} from './qualification.ts'

const TEST_TITLE = 'keeps the independent Host across LaunchAgent installation and removal and starts detached again after uninstall'

test(TEST_TITLE, async () => {
  const scene = await createSplitProcessScene({ native: 'launchd' })
  let primary: unknown
  let reserved = false
  const launches: PublicDaemonLaunch[] = []
  try {
    // ── reserve with no seed, no plist and no loaded job ────────────────────
    const reservedSnapshot = await scene.reserveManagedService()
    reserved = true
    expect(reservedSnapshot.observation).toMatchObject({
      state: 'reserved-but-absent',
      file: 'absent',
      managerState: 'not-loaded',
      managerObserved: true,
      ownerVerified: false,
      mainPid: null,
      authenticatedHostReady: false,
    })
    const reservation = reservedSnapshot.reservation
    expect(reservation.manager).toBe('launchd')
    expect(reservation.scopeId).toBe(scene.scope.scopeId)
    expect(reservation.oldBuildId).toBe(scene.scope.buildId)
    expect(reservation.profile).toBe('pi-tui')
    const environment = { uid: reservation.uid, accountHome: reservation.accountHome }
    const target = launchdServiceTarget(environment, scene.scope.scopeId)
    expect(reservation.unitName).toBe(target.label)
    expect(reservation.unitPath).toBe(target.plistPath)
    assertPathAbsent(reservation.unitPath)
    expect(launchdJob(environment, reservation.unitName)).toBe('not-loaded')

    // ── ONE real public cold Client starts the ordinary detached Host ───────
    const cold = await scene.startPublicDaemon({ label: 'independent-cold', backend: 'daemon' })
    launches.push(cold)
    expect(cold.ready, 'the public cold Client never reached a usable surface').toBe(true)
    expect(cold.host, 'the public cold launch captured no Host').not.toBeNull()
    expect(cold.host!.native, 'the independent Host was mislabelled as manager-owned').toBe(false)
    const firstHost = cold.host!
    expect(firstHost.instanceId, 'the first independent Host published no instance identity').toBeTruthy()
    expect(firstHost.scopeId).toBe(scene.scope.scopeId)
    expect(firstHost.buildId).toBe(scene.scope.buildId)
    const coldStatus = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'process',
      'user-manager': 'not-checked',
      unit: 'none',
      'unit-state': 'not-found',
      compatibility: 'compatible',
    }, 'the status of the cold independent Host')
    expect(Number(coldStatus.pid)).toBe(firstHost.pid)
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'reserved-but-absent',
      file: 'absent',
      mainPid: null,
    })
    assertPathAbsent(reservation.unitPath)
    expect(launchdJob(environment, reservation.unitName)).toBe('not-loaded')

    // ── a normal Client exit leaves the independent Host running ────────────
    await cold.submit('/exit')
    expect((await cold.waitForExit(120_000)).code, 'the cold Client did not exit 0').toBe(0)
    await cold.close()
    const survivor = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'process',
      unit: 'none',
    }, 'the status after the cold Client exit')
    expect(Number(survivor.pid)).toBe(firstHost.pid)
    expect(kernelState(firstHost.pid, firstHost.birth)).toBe('alive')

    // ── an explicit default install beside the live Host ────────────────────
    const install = await scene.runProfileDaemon('install')
    expect(install.exitCode, `daemon install beside the independent Host failed: ${install.stderr}`).toBe(0)
    expect(parseStatusFields(install.stdout)).toMatchObject({ profile: 'pi-tui', unit: reservation.unitName })
    const installed = await scene.verifyManagedService()
    expect(installed.observation).toMatchObject({
      state: 'installed-inactive',
      file: 'owned',
      managerState: 'not-loaded',
      ownerVerified: true,
      managerObserved: true,
      mainPid: null,
      authenticatedHostReady: false,
    })
    expect(regularFileMode(reservation.unitPath), 'the fresh plist is not a regular 0600 file').toBe(0o600)
    const decoded = decodePlist(reservation.unitPath)
    expect(decoded.Label).toBe(reservation.unitName)
    expect(decoded['X-DshPiTuiScopeId']).toBe(reservation.scopeId)
    expect(decoded['X-DshPiTuiOwner']).toBe('local-host-launchd-v1')
    expect(decoded.RunAtLoad, 'the default plist does not stay unloaded at login').toBe(false)
    expect(decoded.KeepAlive, 'the default plist does not stay without crash restart').toBe(false)
    for (const anchor of ['DSH_HOME', 'SPLIT_PROCESS_DSH_ANCHOR', 'SPLIT_PROCESS_PROFILE']) {
      expect(plistEnvironment(reservation.unitPath), `the fresh plist lost the ${anchor} anchor`).toHaveProperty(anchor)
    }
    // The stable lexical profile entry is the installed Host entry, not a
    // frozen package-store path.
    const stableEntry = join(scene.installation.profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui', 'dist', 'local-host.mjs')
    expect(decodePlist(reservation.unitPath).ProgramArguments).toEqual([expect.any(String), stableEntry])
    expect(realpathSync(stableEntry)).toBe(realpathSync(scene.installation.entries.host))
    expect(launchdJob(environment, reservation.unitName)).toBe('not-loaded')
    expect(kernelState(firstHost.pid, firstHost.birth)).toBe('alive')

    // ── the warm CLI start still reuses that same Host ─────────────────────
    const warm = requireStatusFields(await scene.runProfileDaemon('start'), {
      host: 'ready',
      compatibility: 'compatible',
      pid: String(firstHost.pid),
      instance: coldStatus.instance,
    }, 'the official warm CLI start beside the independent Host')
    const afterWarm = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'process',
      unit: reservation.unitName,
      'unit-state': 'not-found',
    }, 'the status after the warm CLI start')
    expect(Number(afterWarm.pid)).toBe(firstHost.pid)
    expect(afterWarm.instance).toBe(coldStatus.instance)

    // ── uninstall removes only the plist; the independent Host keeps running ─
    const uninstalled = requireStatusFields(await scene.runProfileDaemon('uninstall'), {
      host: 'unknown',
      manager: 'unmanaged',
      compatibility: 'unknown',
      unit: 'none',
      'unit-state': 'not-found',
    }, 'the uninstall beside the live independent Host')
    expect(uninstalled.pid).toBeUndefined()
    assertPathAbsent(reservation.unitPath)
    expect(launchdJob(environment, reservation.unitName)).toBe('not-loaded')
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'removed',
      file: 'absent',
      managerState: 'not-loaded',
      mainPid: null,
    })
    expect(kernelState(firstHost.pid, firstHost.birth), 'uninstall killed the independent Host').toBe('alive')
    const afterUninstallStatus = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'process',
      unit: 'none',
      'unit-state': 'not-found',
    }, 'the status after removing only the plist beside a live independent Host')
    expect(Number(afterUninstallStatus.pid)).toBe(firstHost.pid)

    // ── the explicit public daemon stop uses the real `removed` route ───────
    await cold.stopHost()
    await waitForKernelTerminal(firstHost.pid, firstHost.birth, 'the stopped independent Host')
    requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'stopped',
      manager: 'unmanaged',
      unit: 'none',
      'unit-state': 'not-found',
    }, 'the status after the explicit public daemon stop')

    // ── after the historical `removed` state, a NEW detached cold start ─────
    const recold = await scene.startPublicDaemon({ label: 'independent-recold', backend: 'daemon' })
    launches.push(recold)
    expect(recold.ready, 'the second detached Client never reached a usable surface').toBe(true)
    expect(recold.host, 'the second detached cold launch captured no Host').not.toBeNull()
    expect(recold.host!.native, 'the second independent Host was mislabelled as managed').toBe(false)
    const secondHost = recold.host!
    expect(secondHost.instanceId, 'the second independent Host published no instance identity').toBeTruthy()
    expect(secondHost.pid).not.toBe(firstHost.pid)
    expect(secondHost.instanceId).not.toBe(firstHost.instanceId)
    expect(kernelState(secondHost.pid, secondHost.birth)).toBe('alive')
    assertPathAbsent(reservation.unitPath)
    expect(launchdJob(environment, reservation.unitName)).toBe('not-loaded')
    await recold.submit('/exit')
    expect((await recold.waitForExit(120_000)).code, 'the second detached Client did not exit 0').toBe(0)
    await recold.close()

    // ── a kept default definition; the explicit independent stop keeps it ──
    const secondInstall = await scene.runProfileDaemon('install')
    expect(secondInstall.exitCode, `the second default install failed: ${secondInstall.stderr}`).toBe(0)
    const installedAgain = plistSnapshot(reservation.unitPath)
    expect(installedAgain.mode).toBe(0o600)
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'installed-inactive',
      file: 'owned',
      managerState: 'not-loaded',
      mainPid: null,
    })
    await recold.stopHost()
    await waitForKernelTerminal(secondHost.pid, secondHost.birth, 'the explicitly stopped second independent Host')
    expect(launchdJob(environment, reservation.unitName)).toBe('not-loaded')
    expect(regularFileMode(reservation.unitPath), 'the independent stop removed the kept plist').toBe(0o600)
    expect(plistSnapshot(reservation.unitPath).bytes.equals(installedAgain.bytes),
      'the independent stop rewrote the kept plist').toBe(true)

    // ── only the NEXT official CLI start launches through launchd ───────────
    const managedStart = requireStatusFields(await scene.runProfileDaemon('start'), {
      host: 'ready',
      manager: 'launchd',
      unit: reservation.unitName,
      'unit-state': 'running',
      compatibility: 'compatible',
    }, 'the official manager start through the installed LaunchAgent')
    const managedPid = Number(managedStart.pid)
    expect(Number.isInteger(managedPid) && managedPid > 0, 'the managed start published no Host PID').toBe(true)
    expect(managedStart.instance).not.toBe(coldStatus.instance)
    const managedBirth = kernelBirth(managedPid)
    const managed = await scene.verifyManagedService()
    expect(managed.observation).toMatchObject({
      state: 'managed-active',
      file: 'owned',
      managerState: 'active',
      ownerVerified: true,
      mainPid: managedPid,
      authenticatedHostReady: true,
    })
    const loadedJob = launchdJob(environment, reservation.unitName)
    if (loadedJob === 'not-loaded' || loadedJob === 'unknown') {
      throw new Error(`the installed LaunchAgent is not loaded (${loadedJob})`)
    }
    expect(loadedJob.pid).toBe(managedPid)
    expect(loadedJob.type).toBe('LaunchAgent')
    expect(loadedJob.state).toBe('running')

    // ── an ACTIVE uninstall ends the Host and removes only the definition ───
    const activeUninstall = requireStatusFields(await scene.runProfileDaemon('uninstall'), {
      host: 'unknown',
      manager: 'unmanaged',
      compatibility: 'unknown',
      unit: 'none',
      'unit-state': 'not-found',
    }, 'the active managed uninstall')
    expect(activeUninstall.pid).toBeUndefined()
    await waitForKernelTerminal(managedPid, managedBirth, 'the actively uninstalled managed Host')
    assertPathAbsent(reservation.unitPath)
    expect(launchdJob(environment, reservation.unitName)).toBe('not-loaded')
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'removed',
      file: 'absent',
      managerState: 'not-loaded',
      mainPid: null,
    })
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
        throw new AggregateError([primary, ...cleanupErrors], 'the launchd independent lifecycle case failed and Scene cleanup also failed')
      }
      throw cleanupErrors.length === 1 ? cleanupErrors[0] : new AggregateError(cleanupErrors, 'the launchd independent Scene cleanup failed')
    }
  }
})
