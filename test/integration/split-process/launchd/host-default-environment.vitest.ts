/**
 * P4-C §4.6: the real Host startup environment through launchd (Process +
 * Platform), reusing the shared PATH workload and proof owner.
 *
 * The delivered `host-default-environment` C1 workload provides the fixed
 * harmless probes. This file proves only the Darwin managed leg that no
 * resolver Unit or Linux run can: the real launchd `EnvironmentVariables` as the
 * Host's startup input, the official foreground bash tool result, one real
 * background job settlement, one real official `ctx.subprocess` spawn, the real
 * `inherit` opt-out in the ACTUAL Host environment and the preserved user
 * plist. It does not repeat the Linux detached/Direct/peer matrix or the
 * resolver directory/override Unit matrix.
 */

import { chmodSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

import { expect, test } from 'vitest'

import { readWorkProof, waitForWorkProof } from '../../../support/split-work-proof.ts'
import {
  createSplitProcessScene,
  type PublicDaemonLaunch,
} from '../../../support/split-process-fixture.ts'
import {
  assertProbeOutput,
  assertRawShellControl,
  findExactToolResult,
  requireStatusFields,
  runForegroundProbe,
  toolResultText,
  waitForExactTurn,
  waitForManagedAuthentication,
} from '../../../support/split-native-process-qualification.ts'
import {
  decodePlist,
  kernelBirth,
  kernelState,
  launchdJob,
  launchdPrivateLogs,
  launchdServiceTarget,
  lintPlist,
  plistEnvironment,
  plistSnapshot,
  plutil,
  regularFileMode,
  waitForKernelTerminal,
  waitForLaunchdJob,
} from './qualification.ts'

const TEST_TITLE = 'runs Host tools with the real LaunchAgent startup PATH and honors inherit without rewriting the plist'
const TEST_TIMEOUT_MS = 1_500_000

test(TEST_TITLE, async () => {
  const scene = await createSplitProcessScene({ native: 'launchd', workload: 'host-default-environment' })
  let primary: unknown
  const launches: PublicDaemonLaunch[] = []
  const terminalPids: Array<{ pid: number; birth: string; label: string }> = []
  try {
    const facts = scene.nativeWorkload
    expect(facts, 'the Scene did not record its PATH workload facts').toBeDefined()
    expect(facts!.mode).toBe('host-default-environment')
    const eventsPath = join(facts!.hostWorkRoot!, 'events.jsonl')

    const reserved = await scene.reserveManagedService()
    expect(reserved.observation.state).toBe('reserved-but-absent')
    const reservation = reserved.reservation
    const environment = { uid: reservation.uid, accountHome: reservation.accountHome }
    const target = launchdServiceTarget(environment, scene.scope.scopeId)
    expect(reservation.unitPath).toBe(target.plistPath)

    // ── the official default install has no test PATH ───────────────────────
    const install = await scene.runProfileDaemon('install')
    expect(install.exitCode, `the managed install failed: ${install.stderr}`).toBe(0)
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'installed-inactive',
      file: 'owned',
      managerState: 'not-loaded',
      mainPid: null,
    })
    const defaultDecoded = decodePlist(reservation.unitPath)
    expect(defaultDecoded.ProgramArguments, 'the generated definition has no installed launch program').toBeDefined()
    for (const anchor of ['DSH_HOME', 'SPLIT_PROCESS_DSH_ANCHOR', 'SPLIT_PROCESS_PROFILE']) {
      expect(defaultDecoded.EnvironmentVariables, `the generated definition lost the ${anchor} anchor`).toHaveProperty(anchor)
    }
    expect(JSON.stringify(defaultDecoded.EnvironmentVariables), 'the generated definition gained the test PATH')
      .not.toContain(facts!.explicitBin!)

    // ── the run-owned managed environment becomes the real startup input ───
    expect(launchdJob(environment, reservation.unitName)).toBe('not-loaded')
    for (const [key, value] of Object.entries(facts!.managedEnvironment!)) {
      plutil(reservation.unitPath, ['-insert', `EnvironmentVariables.${key}`, '-string', value])
    }
    chmodSync(reservation.unitPath, 0o600)
    lintPlist(reservation.unitPath)
    const managedSnapshot = plistSnapshot(reservation.unitPath)
    expect(managedSnapshot.mode).toBe(0o600)
    const managedDecoded = decodePlist(reservation.unitPath)
    expect(managedDecoded.ProgramArguments).toEqual(defaultDecoded.ProgramArguments)
    expect(managedDecoded.Label).toBe(reservation.unitName)
    expect(managedDecoded['X-DshPiTuiScopeId']).toBe(reservation.scopeId)
    for (const anchor of ['DSH_HOME', 'SPLIT_PROCESS_DSH_ANCHOR', 'SPLIT_PROCESS_PROFILE']) {
      expect(managedDecoded.EnvironmentVariables[anchor]).toBe(defaultDecoded.EnvironmentVariables[anchor])
    }
    for (const [key, value] of Object.entries(facts!.managedEnvironment!)) {
      expect(plistEnvironment(reservation.unitPath)[key], `the managed startup input lost ${key}`).toBe(value)
    }
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'installed-inactive',
      file: 'owned',
      managerState: 'not-loaded',
      mainPid: null,
    })
    assertRawShellControl(facts!, facts!.managedEnvironment!, 'the managed service PATH before start')

    // ── the real launchd-managed Host starts and authenticates ─────────────
    const managed = requireStatusFields(await scene.runProfileDaemon('start'), {
      host: 'ready',
      manager: 'launchd',
      unit: reservation.unitName,
      'unit-state': 'running',
      compatibility: 'compatible',
    }, 'the managed PATH start')
    const managedPid = Number(managed.pid)
    expect(Number.isInteger(managedPid) && managedPid > 0, 'the managed start published no Host PID').toBe(true)
    const managedBirth = kernelBirth(managedPid)
    terminalPids.push({ pid: managedPid, birth: managedBirth, label: 'the managed PATH Host' })
    await waitForManagedAuthentication(scene, 'the launchd PATH Host', managedPid)
    const loaded = launchdJob(environment, reservation.unitName)
    if (loaded === 'not-loaded' || loaded === 'unknown') throw new Error('the managed PATH job is not loaded')
    expect(loaded.pid).toBe(managedPid)
    expect(loaded.environment.PATH, 'the loaded job did not receive the managed PATH').toBe(facts!.managedEnvironment!.PATH)
    expect(loaded.environment.C1_WORK_ROOT, 'the loaded job did not receive the managed work root').toBe(facts!.hostWorkRoot)
    expect(loaded.environment.XDG_DATA_HOME).toBe(facts!.managedEnvironment!.XDG_DATA_HOME)
    expect(loaded.environment.MISE_SHIMS_DIR).toBe(facts!.managedEnvironment!.MISE_SHIMS_DIR)
    expect(loaded.environment.CARGO_HOME).toBe(facts!.managedEnvironment!.CARGO_HOME)
    expect(loaded.environment.PNPM_HOME).toBe(facts!.managedEnvironment!.PNPM_HOME)
    // The synthetic credential is compared, never printed.
    expect(loaded.environment.PR1_API_KEY === facts!.sentinel, 'the loaded job did not receive the managed sensitive marker').toBe(true)

    // ── a real peer Client attaches; the same-call result is authoritative ─
    const managedClient = await scene.startPublicDaemon({ label: 'path-managed', backend: 'daemon', pathEnvironment: 'peer' })
    launches.push(managedClient)
    expect(managedClient.ready, 'the managed PATH Client never reached a usable surface').toBe(true)
    expect(managedClient.host!.pid, 'the managed PATH Client attached to another Host').toBe(managedPid)
    const managedProbe = await runForegroundProbe(scene, managedClient, facts!, 'path-managed')
    assertProbeOutput(managedProbe.text, facts!, { augmented: true, label: 'the launchd managed Host' })
    expect(JSON.stringify(managedProbe.events), 'the synthetic sensitive value leaked into the Session').not.toContain(facts!.sentinel!)

    // ── one real background job settlement and one ctx.subprocess ──────────
    const backgroundPrompt = `pr1-background-probe p4-${facts!.nonce!}`
    await managedClient.submit(backgroundPrompt)
    const backgroundTurn = await waitForExactTurn(scene, managedProbe.sessionId, backgroundPrompt, 'the managed background turn')
    const backgroundResult = findExactToolResult(backgroundTurn.events, `pr1-background-${managedProbe.sessionId}`)
    expect((backgroundResult.data as Record<string, any>)?.message?.isError,
      'the managed background bash tool result is an error').not.toBe(true)
    const backgroundText = toolResultText(backgroundResult)
    const jobId = /started background job (\S+)/u.exec(backgroundText)?.[1]
    expect(jobId, `the managed background result carries no job id: ${backgroundText.slice(-1200)}`).toBeTruthy()
    await waitForWorkProof(eventsPath,
      event => event.kind === 'job-event' && event.jobId === jobId && event.event === 'settled'
        && event.status === 'completed' && typeof event.output === 'string'
        && event.output.includes(facts!.markers!.user!),
      `the exact managed background job ${String(jobId)} settlement`, 180_000)

    const subprocessPrompt = `pr1-subprocess-probe p4-${facts!.nonce!}`
    await managedClient.submit(subprocessPrompt)
    await waitForExactTurn(scene, managedProbe.sessionId, subprocessPrompt, 'the managed subprocess turn')
    await waitForWorkProof(eventsPath,
      event => event.kind === 'subprocess-probe' && event.sessionId === managedProbe.sessionId
        && event.exitCode === 0 && typeof event.stdout === 'string'
        && event.stdout.includes(facts!.markers!.user!) && event.stderr === '',
      'the official ctx.subprocess bare spawn for the exact Session', 180_000)
    await managedClient.submit('/exit')
    expect((await managedClient.waitForExit(120_000)).code, 'the managed PATH Client did not exit 0').toBe(0)
    await managedClient.close()

    // ── warm reuse, same-build restart, unchanged definition ───────────────
    const warm = requireStatusFields(await scene.runProfileDaemon('start'), { host: 'ready' }, 'the managed warm start')
    expect(Number(warm.pid)).toBe(managedPid)
    expect(warm.instance).toBe(managed.instance)
    const restarted = requireStatusFields(await scene.runProfileDaemon('restart'), {
      host: 'ready',
      manager: 'launchd',
      unit: reservation.unitName,
      'unit-state': 'running',
    }, 'the managed restart')
    const restartedPid = Number(restarted.pid)
    expect(restarted.instance).not.toBe(managed.instance)
    await waitForKernelTerminal(managedPid, managedBirth, 'the restarted managed PATH Host')
    const restartedBirth = kernelBirth(restartedPid)
    terminalPids.push({ pid: restartedPid, birth: restartedBirth, label: 'the restarted PATH Host' })
    await waitForManagedAuthentication(scene, 'the restarted launchd PATH Host', restartedPid)
    expect(plistSnapshot(reservation.unitPath).bytes.equals(managedSnapshot.bytes),
      'the same-build restart changed the service definition').toBe(true)
    expect(plistSnapshot(reservation.unitPath).mode).toBe(managedSnapshot.mode)
    const restartedJob = launchdJob(environment, reservation.unitName)
    if (restartedJob === 'not-loaded' || restartedJob === 'unknown') throw new Error('the restarted PATH job is not loaded')
    expect(restartedJob.pid).toBe(restartedPid)
    expect(restartedJob.path === reservation.unitPath
      || realpathSync(restartedJob.path) === realpathSync(reservation.unitPath),
    'the restarted job no longer names this run plist').toBe(true)
    expect(restartedJob.environment.PATH).toBe(facts!.managedEnvironment!.PATH)
    const restartedClient = await scene.startPublicDaemon({ label: 'path-restarted', backend: 'daemon', pathEnvironment: 'peer' })
    launches.push(restartedClient)
    expect(restartedClient.host!.pid, 'the restarted PATH Client attached to another Host').toBe(restartedPid)
    const p5 = await runForegroundProbe(scene, restartedClient, facts!, 'path-restarted')
    assertProbeOutput(p5.text, facts!, { augmented: true, label: 'the restarted launchd Host' })
    await restartedClient.submit('/exit')
    expect((await restartedClient.waitForExit(120_000)).code, 'the restarted PATH Client did not exit 0').toBe(0)
    await restartedClient.close()

    // ── the ACTUAL Host-only inherit opt-out ────────────────────────────────
    requireStatusFields(await scene.runProfileDaemon('stop'), { host: 'stopped' }, 'the pre-inherit managed stop')
    await waitForKernelTerminal(restartedPid, restartedBirth, 'the stopped pre-inherit PATH Host')
    await waitForLaunchdJob(environment, reservation.unitName, service => service === 'not-loaded', 'the pre-inherit job removal', 60_000)
    plutil(reservation.unitPath, ['-insert', 'EnvironmentVariables.DSH_PI_TUI_HOST_PATH_MODE', '-string', 'inherit'])
    chmodSync(reservation.unitPath, 0o600)
    lintPlist(reservation.unitPath)
    const inheritSnapshot = plistSnapshot(reservation.unitPath)
    const inheritDecoded = decodePlist(reservation.unitPath)
    expect(inheritDecoded.EnvironmentVariables.DSH_PI_TUI_HOST_PATH_MODE).toBe('inherit')
    for (const [key, value] of Object.entries(facts!.managedEnvironment!)) {
      expect(inheritDecoded.EnvironmentVariables[key]).toBe(value)
    }
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'installed-inactive',
      file: 'owned',
      managerState: 'not-loaded',
      mainPid: null,
    })
    const inherited = requireStatusFields(await scene.runProfileDaemon('start'), {
      host: 'ready',
      manager: 'launchd',
      unit: reservation.unitName,
      'unit-state': 'running',
    }, 'the inherit cold start')
    const inheritedPid = Number(inherited.pid)
    const inheritedBirth = kernelBirth(inheritedPid)
    terminalPids.push({ pid: inheritedPid, birth: inheritedBirth, label: 'the inherit PATH Host' })
    await waitForManagedAuthentication(scene, 'the inherit launchd PATH Host', inheritedPid)
    const inheritedJob = launchdJob(environment, reservation.unitName)
    if (inheritedJob === 'not-loaded' || inheritedJob === 'unknown') throw new Error('the inherit PATH job is not loaded')
    expect(inheritedJob.environment.DSH_PI_TUI_HOST_PATH_MODE).toBe('inherit')
    expect(inheritedJob.environment.PATH).toBe(facts!.managedEnvironment!.PATH)
    expect(plistSnapshot(reservation.unitPath).bytes.equals(inheritSnapshot.bytes),
      'the inherit start rewrote the owned plist').toBe(true)
    expect(plistSnapshot(reservation.unitPath).mode).toBe(inheritSnapshot.mode)
    const inheritClient = await scene.startPublicDaemon({ label: 'path-inherit', backend: 'daemon', pathEnvironment: 'peer' })
    launches.push(inheritClient)
    expect(inheritClient.host!.pid, 'the inherit PATH Client attached to another Host').toBe(inheritedPid)
    const p6 = await runForegroundProbe(scene, inheritClient, facts!, 'path-inherit')
    assertProbeOutput(p6.text, facts!, { augmented: false, label: 'the inherit launchd Host' })
    expect(JSON.stringify(p6.events), 'the synthetic sensitive value leaked into the inherit Session').not.toContain(facts!.sentinel!)
    await inheritClient.submit('/exit')
    expect((await inheritClient.waitForExit(120_000)).code, 'the inherit PATH Client did not exit 0').toBe(0)
    await inheritClient.close()

    // ── closing terminal and service cleanup ────────────────────────────────
    requireStatusFields(await scene.runProfileDaemon('stop'), { host: 'stopped' }, 'the closing inherit stop')
    await waitForKernelTerminal(inheritedPid, inheritedBirth, 'the inherit managed PATH Host')
    await waitForLaunchdJob(environment, reservation.unitName, service => service === 'not-loaded', 'the closing job removal', 60_000)
    const uninstalled = requireStatusFields(await scene.runProfileDaemon('uninstall'), {
      host: 'stopped',
      unit: 'none',
      'unit-state': 'not-found',
    }, 'the closing PATH uninstall')
    expect(uninstalled.pid).toBeUndefined()
    expect(regularFileMode(reservation.unitPath), 'the closing uninstall did not remove the plist').toBeUndefined()
    expect(launchdJob(environment, reservation.unitName)).toBe('not-loaded')
    for (const generation of terminalPids) {
      expect(kernelState(generation.pid, generation.birth), `${generation.label} is not terminal`).not.toBe('alive')
    }
    for (const [, path] of Object.entries(launchdPrivateLogs(scene.scopeDir))) {
      expect(regularFileMode(path), 'the closing uninstall removed a retained launchd log').toBe(0o600)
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
      if (primary !== undefined) throw new AggregateError([primary, ...cleanupErrors], 'the launchd PATH case failed and cleanup also failed')
      throw cleanupErrors.length === 1 ? cleanupErrors[0] : new AggregateError(cleanupErrors, 'the launchd PATH Scene cleanup failed')
    }
  }
}, TEST_TIMEOUT_MS)
