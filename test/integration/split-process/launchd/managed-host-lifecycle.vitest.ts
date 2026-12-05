/**
 * P4-C §4.2: an installed LaunchAgent started through the PUBLIC daemon entry,
 * its real log sources, restart/stop and an ACTIVE uninstall (Process + real
 * Platform + the necessary public surface).
 *
 * One single-candidate Process Scene reserves and installs ONE run-owned
 * launchd LaunchAgent with the default policy. A plain
 * `daemon install --autostart` on the existing definition is only a legal
 * reuse: it preserves the bytes and prints the existing-definition note. A real
 * public `dsh --profile pi-tui` Client then starts the Host through launchd (no
 * CLI `start`); the manager source/anchors/PID and the authenticated identity
 * must agree. A second warm Client shares the same Host; the Host survives both
 * Client exits. The real launchd stdout/stderr sources, `daemon restart`,
 * `daemon stop` and an active `daemon uninstall` are observed with the exact
 * old Host kernel identity terminal and the private logs retained.
 *
 * This is the fixed external Worker-loss checkpoint target (`managed-host-client-attached`).
 * It does not repeat the P4-I management matrix, the U4 two-package upgrade or
 * the complete Session business.
 */

import { readFileSync, realpathSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import { createSplitProcessScene, type PublicDaemonLaunch } from '../../../support/split-process-fixture.ts'
import {
  parseStatusFields,
  requireStatusFields,
  waitForManagedAuthentication,
} from '../../../support/split-native-process-qualification.ts'
import {
  assertPathAbsent,
  decodePlist,
  kernelBirth,
  launchdJob,
  launchdLogSection,
  launchdPrivateLogs,
  launchdServiceTarget,
  plistSnapshot,
  regularFileMode,
  waitForKernelTerminal,
  waitForLaunchdJob,
} from './qualification.ts'

const TEST_TITLE = 'starts an installed LaunchAgent through the public daemon entry and preserves Host lifetime'
const EXISTING_DEFINITION_NOTE = 'existing definition preserved; --autostart applies only to a new installation'

test(TEST_TITLE, async () => {
  const scene = await createSplitProcessScene({ native: 'launchd' })
  let primary: unknown
  const launches: PublicDaemonLaunch[] = []
  try {
    // ── reserve then the official default install (never started) ───────────
    const reserved = await scene.reserveManagedService()
    expect(reserved.observation.state, 'the reservation is not a fresh absent LaunchAgent').toBe('reserved-but-absent')
    const reservation = reserved.reservation
    const environment = { uid: reservation.uid, accountHome: reservation.accountHome }
    const target = launchdServiceTarget(environment, scene.scope.scopeId)
    expect(reservation.unitName).toBe(target.label)
    expect(reservation.unitPath).toBe(target.plistPath)

    const install = await scene.runProfileDaemon('install')
    expect(install.exitCode, `daemon install failed: ${install.stderr}`).toBe(0)
    expect(parseStatusFields(install.stdout)).toMatchObject({ profile: 'pi-tui', unit: reservation.unitName })
    const installedObservation = (await scene.verifyManagedService()).observation
    expect(installedObservation).toMatchObject({
      state: 'installed-inactive',
      file: 'owned',
      managerState: 'not-loaded',
      ownerVerified: true,
      managerObserved: true,
      mainPid: null,
      authenticatedHostReady: false,
    })
    const defaultSnapshot = plistSnapshot(reservation.unitPath)
    expect(defaultSnapshot.mode, 'the default plist is not 0600').toBe(0o600)
    const defaultDecoded = decodePlist(reservation.unitPath)
    expect(defaultDecoded.RunAtLoad, 'the default plist does not stay unloaded at login').toBe(false)
    expect(defaultDecoded.KeepAlive, 'the default plist does not stay without crash restart').toBe(false)
    expect(launchdJob(environment, reservation.unitName)).toBe('not-loaded')

    // ── the legal existing-definition autostart reuse changes nothing ───────
    const reuse = await scene.runProfileDaemon('install', { autostart: true })
    expect(reuse.exitCode, `the existing-definition --autostart reuse failed: ${reuse.stderr}`).toBe(0)
    expect(reuse.stdout.split('\n').filter(line => line !== '')).toEqual([
      'profile=pi-tui',
      `unit=${reservation.unitName}`,
    ])
    expect(reuse.stderr, 'the existing-definition note was not printed').toContain(EXISTING_DEFINITION_NOTE)
    expect(plistSnapshot(reservation.unitPath).bytes.equals(defaultSnapshot.bytes),
      'the existing-definition reuse rewrote the plist').toBe(true)
    expect(plistSnapshot(reservation.unitPath).mode).toBe(defaultSnapshot.mode)
    expect(launchdJob(environment, reservation.unitName)).toBe('not-loaded')
    expect((await scene.verifyManagedService()).observation).toMatchObject({ state: 'installed-inactive', mainPid: null })

    // ── a real public Client starts the Host THROUGH launchd ────────────────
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
    const coldObservation = (await waitForManagedAuthentication(scene, 'the launchd cold Host', coldHost.pid)).observation
    expect(coldObservation).toMatchObject({
      state: 'managed-active',
      file: 'owned',
      managerState: 'active',
      ownerVerified: true,
      mainPid: coldHost.pid,
      authenticatedHostReady: true,
    })
    expect(coldObservation.authenticatedHostPid).toBe(coldHost.pid)
    const coldBirth = kernelBirth(coldHost.pid)
    const coldStatus = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'launchd',
      unit: reservation.unitName,
      'unit-state': 'running',
      compatibility: 'compatible',
    }, 'the status of the launchd-managed Host')
    expect(Number(coldStatus.pid)).toBe(coldHost.pid)
    expect(coldStatus.instance).toBe(coldHost.instanceId!.slice(0, 8))

    // The real manager facts: this exact plist source, a LaunchAgent, the
    // three profile anchors and the authenticated Host PID.
    const loaded = launchdJob(environment, reservation.unitName)
    if (loaded === 'not-loaded' || loaded === 'unknown') throw new Error(`the managed job is not loaded (${loaded})`)
    expect(loaded.type).toBe('LaunchAgent')
    expect(loaded.state).toBe('running')
    expect(loaded.pid).toBe(coldHost.pid)
    expect(loaded.environment.DSH_HOME).toBe(scene.installation.dshHome)
    expect(loaded.environment.SPLIT_PROCESS_PROFILE).toBe('pi-tui')
    expect(loaded.environment.SPLIT_PROCESS_DSH_ANCHOR).toBeTruthy()
    expect(realpathSync(loaded.path), 'the loaded job source is not this run plist').toBe(realpathSync(reservation.unitPath))

    // ── the first Client exits; the same Host survives ──────────────────────
    await cold.submit('/exit')
    expect((await cold.waitForExit(120_000)).code, 'the first managed Client did not exit 0').toBe(0)
    await cold.close()
    const afterFirst = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'launchd',
      unit: reservation.unitName,
      'unit-state': 'running',
      compatibility: 'compatible',
    }, 'the status after the first Client exit')
    expect(Number(afterFirst.pid)).toBe(coldHost.pid)
    expect(afterFirst.instance).toBe(coldStatus.instance)

    // ── the second warm Client attaches to the same surviving Host ──────────
    const warm = await scene.startPublicDaemon({ label: 'managed-warm', backend: 'daemon' })
    launches.push(warm)
    expect(warm.ready, 'the warm public Client never reached a usable surface').toBe(true)
    expect(warm.host!.pid, 'the warm Client started or attached to another Host').toBe(coldHost.pid)
    expect(warm.host!.instanceId).toBe(coldHost.instanceId)
    await warm.submit('/exit')
    expect((await warm.waitForExit(120_000)).code, 'the second managed Client did not exit 0').toBe(0)
    await warm.close()
    const afterBoth = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'launchd',
      unit: reservation.unitName,
      'unit-state': 'running',
    }, 'the status after both Clients exit')
    expect(Number(afterBoth.pid)).toBe(coldHost.pid)
    expect((await scene.verifyManagedService()).observation).toMatchObject({ state: 'managed-active', mainPid: coldHost.pid })

    // ── the two real launchd log sources and `daemon logs` ──────────────────
    const logs = launchdPrivateLogs(scene.scopeDir)
    for (const [name, path] of Object.entries(logs)) {
      expect(regularFileMode(path), `the launchd ${name} sink is not a regular 0600 file`).toBe(0o600)
    }
    const readyLine = `dsh-pi-tui host: ready (profile=pi-tui, pid=${String(coldHost.pid)})`
    await waitForFileText(logs.stdout, readyLine, 'the launchd stdout ready line')
    const daemonLogs = await scene.runProfileDaemon('logs')
    expect(daemonLogs.exitCode, `daemon logs failed: ${daemonLogs.stderr}`).toBe(0)
    const stdoutSection = launchdLogSection(daemonLogs.stdout, 'launchd stdout')
    expect(stdoutSection, 'daemon logs carried no launchd stdout section').toBeDefined()
    expect(stdoutSection, 'the launchd stdout section did not carry this Host ready line').toContain(readyLine)
    expect(stdoutSection, 'the ordinary ready source carried raw qualification JSON').not.toMatch(/"m4a0"|"ownerEntries"/u)

    // ── an explicit restart ends the old identity and starts a new one ──────
    const beforeRestart = plistSnapshot(reservation.unitPath)
    const restarted = requireStatusFields(await scene.runProfileDaemon('restart'), {
      host: 'ready',
      manager: 'launchd',
      unit: reservation.unitName,
      'unit-state': 'running',
      compatibility: 'compatible',
    }, 'the explicit managed restart')
    const restartedPid = Number(restarted.pid)
    expect(restartedPid).not.toBe(coldHost.pid)
    expect(restarted.instance).not.toBe(coldHost.instanceId!.slice(0, 8))
    await waitForKernelTerminal(coldHost.pid, coldBirth, 'the restarted old Host generation')
    const restartedBirth = kernelBirth(restartedPid)
    await waitForManagedAuthentication(scene, 'the restarted launchd Host', restartedPid)
    expect(plistSnapshot(reservation.unitPath).bytes.equals(beforeRestart.bytes),
      'the restart rewrote the installed plist').toBe(true)
    expect(plistSnapshot(reservation.unitPath).mode).toBe(beforeRestart.mode)
    const restartedJob = launchdJob(environment, reservation.unitName)
    if (restartedJob === 'not-loaded' || restartedJob === 'unknown') throw new Error('the restarted job is not loaded')
    expect(restartedJob.pid).toBe(restartedPid)

    // ── an explicit stop keeps the plist and its policy ─────────────────────
    requireStatusFields(await scene.runProfileDaemon('stop'), {
      host: 'stopped',
      manager: 'unmanaged',
      unit: reservation.unitName,
      'unit-state': 'not-found',
    }, 'the explicit managed stop')
    await waitForKernelTerminal(restartedPid, restartedBirth, 'the explicitly stopped managed Host')
    expect(plistSnapshot(reservation.unitPath).bytes.equals(beforeRestart.bytes),
      'the managed stop rewrote the plist policy').toBe(true)
    expect(launchdJob(environment, reservation.unitName)).toBe('not-loaded')
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'installed-inactive',
      file: 'owned',
      managerState: 'not-loaded',
      mainPid: null,
    })

    // ── start again, then an ACTIVE uninstall terminates the Host ───────────
    const recovered = requireStatusFields(await scene.runProfileDaemon('start'), {
      host: 'ready',
      manager: 'launchd',
      unit: reservation.unitName,
      'unit-state': 'running',
      compatibility: 'compatible',
    }, 'the recovered managed start')
    const recoveredPid = Number(recovered.pid)
    const recoveredBirth = kernelBirth(recoveredPid)
    await waitForManagedAuthentication(scene, 'the recovered launchd Host', recoveredPid)
    const uninstalled = requireStatusFields(await scene.runProfileDaemon('uninstall'), {
      host: 'unknown',
      manager: 'unmanaged',
      compatibility: 'unknown',
      unit: 'none',
      'unit-state': 'not-found',
    }, 'the active managed uninstall')
    expect(uninstalled.pid).toBeUndefined()
    await waitForKernelTerminal(recoveredPid, recoveredBirth, 'the actively uninstalled managed Host')
    assertPathAbsent(reservation.unitPath)
    expect(launchdJob(environment, reservation.unitName)).toBe('not-loaded')
    for (const [name, path] of Object.entries(logs)) {
      expect(regularFileMode(path), `uninstall removed the retained launchd ${name} log`).toBe(0o600)
    }
    const retainedReady = `dsh-pi-tui host: ready (profile=pi-tui, pid=${String(recoveredPid)})`
    await waitForFileText(logs.stdout, retainedReady, 'the recovered launchd stdout ready history')
    await waitForFileText(logs.stdout, 'dsh-pi-tui host: stopped', 'the retained launchd stdout stopped history')
    const history = await scene.runProfileDaemon('logs')
    expect(history.exitCode, 'daemon logs is no longer readable after uninstall').toBe(0)
    const retainedSection = launchdLogSection(history.stdout, 'launchd stdout')
    expect(retainedSection, 'the retained launchd stdout history is gone').toBeDefined()
    expect(retainedSection, 'the retained stdout section lost the recovered Host ready history').toContain(retainedReady)
    expect(retainedSection, 'the retained stdout section lost the real Host stopped history').toContain('dsh-pi-tui host: stopped')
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
    try {
      await scene.dispose()
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError)
    }
    if (cleanupErrors.length > 0) {
      if (primary !== undefined) {
        throw new AggregateError([primary, ...cleanupErrors], 'the launchd managed lifecycle case failed and Scene cleanup also failed')
      }
      throw cleanupErrors.length === 1 ? cleanupErrors[0] : new AggregateError(cleanupErrors, 'the launchd managed lifecycle Scene cleanup failed')
    }
  }
})

/** Bounded file-text observation; the ready line is the real Host's own output. */
async function waitForFileText(path: string, needle: string, label: string, timeoutMs = 60_000): Promise<string> {
  const started = Date.now()
  for (;;) {
    const text = (() => {
      try {
        return readFileSync(path, 'utf8')
      } catch {
        return ''
      }
    })()
    if (text.includes(needle)) return text
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: ${path} never carried ${JSON.stringify(needle)} within ${String(timeoutMs)}ms; last=${JSON.stringify(text.slice(-1200))}`)
    }
    await sleep(100)
  }
}
