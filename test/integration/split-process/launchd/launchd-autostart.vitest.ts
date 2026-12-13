/**
 * P4-C §4.4: the explicit macOS login/crash-recovery opt-in (real Platform).
 *
 * A FRESH `daemon install --autostart` publishes a RunAtLoad /
 * KeepAlive={SuccessfulExit=false} LaunchAgent and prepares the private runtime
 * scope and both fixed log sinks, but does not load or start anything. ONE real
 * `launchctl bootstrap` of that owned plist is the only start request: launchd
 * itself starts the Host, and the supervisor proves the authenticated identity.
 * Exactly one SIGKILL is sent to the recorded Host after its kernel identity,
 * manager PID and scope are re-proven; launchd must recover a NEW authenticated
 * instance under the same label/path with no manual CLI start or kickstart.
 * `daemon stop` boots the job out (plist policy preserved) and `daemon uninstall`
 * removes only the plist while retaining the private logs/scope.
 *
 * This is the one real opt-in proof the old default-off cases cannot replace;
 * it does not restore a default-off matrix or a fault window.
 */

import { existsSync, realpathSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import { createSplitProcessScene } from '../../../support/split-process-fixture.ts'
import {
  parseStatusFields,
  requireStatusFields,
  waitForManagedAuthentication,
} from '../../../support/split-native-process-qualification.ts'
import {
  assertPathAbsent,
  bootstrapLaunchdJob,
  currentDarwinKernelIdentity,
  decodePlist,
  kernelBirth,
  launchdJob,
  launchdPrivateLogs,
  launchdServiceTarget,
  plistSnapshot,
  regularFileMode,
  waitForKernelTerminal,
  waitForLaunchdJob,
} from './qualification.ts'

const TEST_TITLE = 'loads an opted-in LaunchAgent and lets launchd recover an abnormally exited Host'

test(TEST_TITLE, async () => {
  const scene = await createSplitProcessScene({ native: 'launchd' })
  let primary: unknown
  try {
    const reserved = await scene.reserveManagedService()
    expect(reserved.observation).toMatchObject({
      state: 'reserved-but-absent',
      file: 'absent',
      managerState: 'not-loaded',
      managerObserved: true,
      mainPid: null,
    })
    const reservation = reserved.reservation
    const environment = { uid: reservation.uid, accountHome: reservation.accountHome }
    const target = launchdServiceTarget(environment, scene.scope.scopeId)
    expect(reservation.unitName).toBe(target.label)
    expect(reservation.unitPath).toBe(target.plistPath)

    // ── the fresh explicit autostart install is install-only ───────────────
    const install = await scene.runProfileDaemon('install', { autostart: true })
    expect(install.exitCode, `daemon install --autostart failed: ${install.stderr}`).toBe(0)
    expect(install.stdout.split('\n').filter(line => line !== '')).toEqual([
      'profile=pi-tui',
      `unit=${reservation.unitName}`,
    ])
    expect(parseStatusFields(install.stdout).host, 'the install claimed a Host state').toBeUndefined()
    const snapshot = plistSnapshot(reservation.unitPath)
    expect(snapshot.mode, 'the opted-in plist is not 0600').toBe(0o600)
    const decoded = decodePlist(reservation.unitPath)
    expect(decoded.RunAtLoad, 'the opted-in plist does not run at load').toBe(true)
    expect(decoded.KeepAlive, 'the opted-in plist has no failure-restart policy').toEqual({ SuccessfulExit: false })
    expect(decoded.Label).toBe(reservation.unitName)
    expect(decoded['X-DshPiTuiScopeId']).toBe(reservation.scopeId)
    for (const anchor of ['DSH_HOME', 'SPLIT_PROCESS_DSH_ANCHOR', 'SPLIT_PROCESS_PROFILE']) {
      expect(decoded.EnvironmentVariables, `the opted-in plist lost the ${anchor} anchor`).toHaveProperty(anchor)
    }
    // The fresh opt-in prepares the private scope and both 0600 log sinks.
    const logs = launchdPrivateLogs(scene.scopeDir)
    expect(existsSync(scene.scopeDir), 'the opt-in did not prepare the private runtime scope').toBe(true)
    expect(regularFileMode(logs.stdout), 'the opted-in stdout sink is not a regular 0600 file').toBe(0o600)
    expect(regularFileMode(logs.stderr), 'the opted-in stderr sink is not a regular 0600 file').toBe(0o600)
    expect(launchdJob(environment, reservation.unitName), 'the install loaded/started the job').toBe('not-loaded')
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'installed-inactive',
      file: 'owned',
      managerState: 'not-loaded',
      mainPid: null,
      authenticatedHostReady: false,
    })
    const preBootstrap = await scene.publicScopeState()
    expect(preBootstrap.hosts, 'the install started a Host').toEqual([])
    expect(preBootstrap.registry, 'the install published a Host registry').toBe('absent')
    expect(preBootstrap.launch, 'the install published Host launch material').toBe('absent')

    // ── ONE real bootstrap: launchd starts the Host itself ─────────────────
    const bootstrapped = bootstrapLaunchdJob(environment, reservation.unitPath)
    expect(bootstrapped.status, `launchctl bootstrap failed: ${bootstrapped.stderr}`).toBe(0)
    const first = await waitForManagedAuthentication(scene, 'the launchd load-started Host', undefined, 180_000)
    const firstPid = first.observation.mainPid
    expect(firstPid, 'the load-started Host exposed no real manager PID').not.toBeNull()
    const firstBirth = kernelBirth(firstPid!)
    const firstStatus = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'launchd',
      unit: reservation.unitName,
      'unit-state': 'running',
      compatibility: 'compatible',
    }, 'the status of the load-started Host')
    expect(Number(firstStatus.pid)).toBe(firstPid)
    expect(firstStatus.instance).toBeTruthy()
    const firstJob = launchdJob(environment, reservation.unitName)
    if (firstJob === 'not-loaded' || firstJob === 'unknown') throw new Error('the load-started job is not loaded')
    expect(firstJob.pid).toBe(firstPid)

    // ── exactly one SIGKILL after re-proving the CURRENT owned identity ────
    const currentFirst = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'launchd',
      unit: reservation.unitName,
    }, 'the identity re-proof before the abnormal exit')
    expect(Number(currentFirst.pid)).toBe(firstPid)
    expect(currentFirst.instance).toBe(firstStatus.instance)
    const beforeKillJob = launchdJob(environment, reservation.unitName)
    if (beforeKillJob === 'not-loaded' || beforeKillJob === 'unknown') throw new Error('the kill target job unexpectedly unloaded')
    expect(beforeKillJob.type).toBe('LaunchAgent')
    expect(realpathSync(beforeKillJob.path), 'the kill target no longer names the run-owned plist').toBe(realpathSync(reservation.unitPath))
    expect(beforeKillJob.environment.DSH_HOME).toBe(scene.installation.dshHome)
    expect(beforeKillJob.environment.SPLIT_PROCESS_PROFILE).toBe('pi-tui')
    expect(beforeKillJob.environment.SPLIT_PROCESS_DSH_ANCHOR).toBeTruthy()
    expect(beforeKillJob.pid).toBe(firstPid)
    expect(beforeKillJob.state).toBe('running')
    // Final synchronous identity/uid re-read, with no awaited operation between
    // this check and the one signal.
    const finalKernel = currentDarwinKernelIdentity(firstPid!)
    expect(finalKernel.birth).toBe(firstBirth)
    expect(finalKernel.uid).toBe(reservation.uid)
    process.kill(firstPid!, 'SIGKILL')

    // launchd owns the recovery; no manual CLI start/restart/kickstart runs.
    await waitForKernelTerminal(firstPid!, firstBirth, 'the abnormally exited Host generation')
    const restarted = await waitForRestartedHost(scene, firstPid!, 240_000)
    const restartedPid = restarted.observation.mainPid
    expect(restartedPid).not.toBeNull()
    expect(restartedPid).not.toBe(firstPid)
    const restartedBirth = kernelBirth(restartedPid!)
    const restartedStatus = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'launchd',
      unit: reservation.unitName,
      'unit-state': 'running',
      compatibility: 'compatible',
    }, 'the status of the launchd-recovered Host')
    expect(Number(restartedStatus.pid)).toBe(restartedPid)
    expect(restartedStatus.instance).not.toBe(firstStatus.instance)
    const recoveredJob = launchdJob(environment, reservation.unitName)
    if (recoveredJob === 'not-loaded' || recoveredJob === 'unknown') throw new Error('the recovered job is not loaded')
    expect(recoveredJob.pid).toBe(restartedPid)
    expect(plistSnapshot(reservation.unitPath).bytes.equals(snapshot.bytes),
      'the launchd recovery rewrote the opted-in plist').toBe(true)

    // ── the explicit stop keeps the login/recovery policy ──────────────────
    requireStatusFields(await scene.runProfileDaemon('stop'), {
      host: 'stopped',
      manager: 'unmanaged',
      unit: reservation.unitName,
      'unit-state': 'not-found',
    }, 'the explicit opted-in stop')
    await waitForKernelTerminal(restartedPid!, restartedBirth, 'the stopped recovered Host')
    await waitForLaunchdJob(environment, reservation.unitName, service => service === 'not-loaded', 'the job removal', 60_000)
    expect(plistSnapshot(reservation.unitPath).bytes.equals(snapshot.bytes),
      'the explicit stop rewrote the opted-in policy').toBe(true)
    expect(decodePlist(reservation.unitPath).RunAtLoad).toBe(true)

    // ── uninstall removes only the plist; logs and scope stay ──────────────
    const uninstalled = requireStatusFields(await scene.runProfileDaemon('uninstall'), {
      host: 'unknown',
      manager: 'unmanaged',
      compatibility: 'unknown',
      unit: 'none',
      'unit-state': 'not-found',
    }, 'the opted-in uninstall')
    expect(uninstalled.pid).toBeUndefined()
    assertPathAbsent(reservation.unitPath)
    expect(launchdJob(environment, reservation.unitName)).toBe('not-loaded')
    expect(existsSync(scene.scopeDir), 'the uninstall removed the private runtime scope').toBe(true)
    for (const [name, path] of Object.entries(logs)) {
      expect(regularFileMode(path), `the uninstall removed the retained launchd ${name} log`).toBe(0o600)
    }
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
    try {
      await scene.dispose()
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError)
    }
    if (cleanupErrors.length > 0) {
      if (primary !== undefined) {
        throw new AggregateError([primary, ...cleanupErrors], 'the launchd autostart case failed and Scene cleanup also failed')
      }
      throw cleanupErrors.length === 1 ? cleanupErrors[0] : new AggregateError(cleanupErrors, 'the launchd autostart Scene cleanup failed')
    }
  }
})

/** Wait for launchd's automatic recovery to a different authenticated instance. */
async function waitForRestartedHost(
  scene: Awaited<ReturnType<typeof createSplitProcessScene>>,
  exitedPid: number,
  timeoutMs: number,
): Promise<Awaited<ReturnType<typeof scene.verifyManagedService>>> {
  const started = Date.now()
  for (;;) {
    const snapshot = await scene.verifyManagedService()
    const observation = snapshot.observation
    if (observation.state === 'managed-active'
      && observation.authenticatedHostReady === true
      && observation.mainPid !== null
      && observation.mainPid !== exitedPid) {
      return snapshot
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`launchd did not recover a different authenticated Host within ${String(timeoutMs)}ms: ${JSON.stringify(observation)}`)
    }
    await sleep(200)
  }
}
