/**
 * P4-B §5.6: the real Host startup environment through systemd (Process +
 * Platform).
 *
 * The delivered `host-default-environment` C1 workload provides the fixed
 * harmless probes. This file proves the LAST independent boundary that no
 * resolver Unit or ordinary Host smoke can: the real environment of the
 * installed Process (detached, Direct and systemd-managed), the official
 * foreground bash tool result, one real background job settlement, one real
 * official `ctx.subprocess` spawn and the actual Host-only `inherit` opt-out.
 *
 * It does NOT repeat the resolver directory/override Unit matrix; that keeps
 * its existing owner.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import { readWorkProof, waitForWorkProof } from '../../../support/split-work-proof.ts'
import {
  createSplitProcessScene,
  type ProcessNativeWorkloadFacts,
  type PublicDaemonLaunch,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import {
  fileMode,
  findExactToolResult,
  kernelBirth,
  kernelState,
  messageText,
  parseStatusFields,
  renderSystemdEnvironment,
  requireStatusFields,
  requireSystemdEnvironment,
  systemctlUser,
  toolResultText,
  waitForExactTurn,
  waitForKernelTerminal,
  waitForPaintedText,
  waitForUnitState,
} from './qualification.ts'

const TEST_TITLE = 'runs the Host tool environment from the real startup PATH and preserves the Client boundary'
const TEST_TIMEOUT_MS = 1_200_000

test(TEST_TITLE, async () => {
  const environment = requireSystemdEnvironment()
  const scene = await createSplitProcessScene({ native: 'systemd', workload: 'host-default-environment' })
  let primary: unknown
  let reserved = false
  const launches: PublicDaemonLaunch[] = []
  let dropInDir: string | undefined
  let dropInPath: string | undefined
  let dropInDirCreated = false
  try {
    const facts = scene.nativeWorkload
    expect(facts, 'the Scene did not record its PATH workload facts').toBeDefined()
    expect(facts!.mode).toBe('host-default-environment')
    for (const key of [
      'nonce', 'sentinel', 'hostHome', 'hostWorkRoot', 'directWorkRoot', 'explicitBin', 'clientOnlyBin',
      'rawEnvironment', 'detachedEnvironment', 'directEnvironment', 'peerClientEnvironment',
      'managedEnvironment', 'markers', 'probeCommands', 'rawShellControl',
    ] as const) {
      expect((facts as unknown as Record<string, unknown>)[key], `the PATH workload did not prepare ${key}`).toBeDefined()
    }
    const eventsPath = join(facts!.hostWorkRoot!, 'events.jsonl')

    const reservationSnapshot = await scene.reserveManagedService()
    reserved = true
    expect(reservationSnapshot.observation.state).toBe('reserved-but-absent')
    const reservation = reservationSnapshot.reservation
    const unitPath = reservation.unitPath

    // ── raw-shell positive/negative control (no Host augmentation) ──────────
    assertRawShellControl(facts!, facts!.rawEnvironment!, 'the restricted PATH workload')

    // ── P1: the detached Host augments the inherited PATH ───────────────────
    const cold = await scene.startPublicDaemon({ label: 'path-cold', backend: 'daemon', pathEnvironment: 'host' })
    launches.push(cold)
    expect(cold.ready, 'the detached PATH Client never reached a usable surface').toBe(true)
    expect(cold.host, 'the detached PATH launch captured no Host').not.toBeNull()
    expect(cold.host!.native, 'the detached PATH Host was mislabelled as manager-owned').toBe(false)
    const detachedHostPid = cold.host!.pid
    const detachedHostBirth = kernelBirth(detachedHostPid)
    requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'process',
      'user-manager': 'not-checked',
      unit: 'none',
    }, 'the detached PATH Host status')
    const p1 = await runForegroundProbe(scene, cold, facts!, 'path-detached')
    assertProbeOutput(p1.text, facts!, { augmented: true, label: 'the detached Host' })
    expect(JSON.stringify(p1.events), 'the synthetic sensitive value leaked into the Session').not.toContain(facts!.sentinel!)

    // ── P2a: the Direct process never receives the Host augmentation ────────
    const direct = await scene.startPublicDaemon({ label: 'path-direct', backend: 'direct', pathEnvironment: 'host' })
    launches.push(direct)
    expect(direct.ready, 'the Direct Client never reached a usable surface').toBe(true)
    expect(direct.host, 'the Direct backend started a Host').toBeNull()
    const p2 = await runForegroundProbe(scene, direct, facts!, 'path-direct')
    assertProbeOutput(p2.text, facts!, { augmented: false, label: 'the Direct backend' })
    await direct.submit('/exit')
    expect((await direct.waitForExit(120_000)).code, 'the Direct Client did not exit 0').toBe(0)
    await direct.close()

    // ── P2b: a different Client env shares the SAME Host ────────────────────
    await cold.submit('/exit')
    expect((await cold.waitForExit(120_000)).code, 'the cold PATH Client did not exit 0').toBe(0)
    await cold.close()
    const survivor = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'process',
    }, 'the detached Host after its Client exit')
    expect(Number(survivor.pid)).toBe(detachedHostPid)
    const peer = await scene.startPublicDaemon({ label: 'path-peer', backend: 'daemon', pathEnvironment: 'peer' })
    launches.push(peer)
    expect(peer.ready, 'the peer PATH Client never reached a usable surface').toBe(true)
    expect(peer.host!.pid, 'the peer Client replaced the Host').toBe(detachedHostPid)
    expect(peer.host!.instanceId).toBe(cold.host!.instanceId)
    const p2b = await runForegroundProbe(scene, peer, facts!, 'path-peer')
    assertProbeOutput(p2b.text, facts!, { augmented: true, label: 'the peer Client Host' })
    expect(JSON.stringify(p2b.events), 'the synthetic sensitive value leaked into the Session').not.toContain(facts!.sentinel!)
    await peer.submit('/exit')
    expect((await peer.waitForExit(120_000)).code, 'the peer PATH Client did not exit 0').toBe(0)
    await peer.close()

    // The existing public stop ends the detached Host; no unit is involved.
    await peer.stopHost()
    await waitForKernelTerminal(detachedHostPid, detachedHostBirth, 'the stopped detached PATH Host')
    requireStatusFields(await scene.runProfileDaemon('status'), { host: 'stopped', unit: 'none' }, 'the stopped detached PATH Host')

    // ── P3: the real systemd startup environment and managed Host ───────────
    const install = await scene.runProfileDaemon('install')
    expect(install.exitCode, `the managed install failed: ${install.stderr}`).toBe(0)
    expect((await scene.verifyManagedService()).observation).toMatchObject({ state: 'installed-inactive', mainPid: null })
    const unitText = readFileSync(unitPath, 'utf8')
    expect(unitText, 'the generated definition gained the test PATH').not.toContain(facts!.explicitBin!)
    for (const anchor of ['DSH_HOME=', 'SPLIT_PROCESS_DSH_ANCHOR=', 'SPLIT_PROCESS_PROFILE=']) {
      expect(unitText, `the generated definition lost the official anchor ${anchor}`).toContain(anchor)
    }
    dropInDir = `${unitPath}.d`
    expect(lstatOrUndefined(dropInDir), 'a foreign drop-in directory is already present').toBeUndefined()
    mkdirSync(dropInDir, { mode: 0o700 })
    dropInDirCreated = true
    dropInPath = join(dropInDir, '50-host-environment.conf')
    writeFileSync(dropInPath, renderSystemdEnvironment(facts!.managedEnvironment!), { mode: 0o644 })
    expect(systemctlUser(['daemon-reload'], environment).status).toBe(0)
    assertRawShellControl(facts!, facts!.managedEnvironment!, 'the managed service PATH before start')

    const managed = requireStatusFields(await scene.runProfileDaemon('start'), {
      host: 'ready',
      manager: 'systemd',
      unit: reservation.unitName,
      'unit-state': 'active',
      compatibility: 'compatible',
    }, 'the managed PATH start')
    const managedPid = Number(managed.pid)
    const managedBirth = kernelBirth(managedPid)
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'managed-active',
      mainPid: managedPid,
      authenticatedHostReady: true,
    })
    const managedEnvironmentVars = processEnvironment(managedPid)
    expect(managedEnvironmentVars, 'the managed Host did not receive the same-session work root').toContain(`C1_WORK_ROOT=${facts!.hostWorkRoot!}`)
    expect(managedEnvironmentVars, 'the managed Host did not receive the synthetic sensitive marker').toContain(`PR1_API_KEY=${facts!.sentinel!}`)
    // `/proc/<pid>/environ` is the exec-time block: PATH augmentation appends
    // only to the Host's effective child environment, which the foreground tool
    // output below proves authoritatively. The exec block must be exactly the
    // manager-provided inherited PATH.
    const managedPath = managedEnvironmentVars.find(entry => entry.startsWith('PATH='))
    expect(managedPath, `the managed Host did not receive the drop-in PATH as the inherited PATH: ${String(managedPath)}`)
      .toBe(`PATH=${facts!.managedEnvironment!.PATH!}`)

    // ── a real Client attaches; the same-call tool output is authoritative ──
    const managedClient = await scene.startPublicDaemon({ label: 'path-managed', backend: 'daemon', pathEnvironment: 'peer' })
    launches.push(managedClient)
    expect(managedClient.ready, 'the managed PATH Client never reached a usable surface').toBe(true)
    expect(managedClient.host!.pid, 'the managed PATH Client attached to another Host').toBe(managedPid)
    const p3 = await runForegroundProbe(scene, managedClient, facts!, 'path-managed')
    assertProbeOutput(p3.text, facts!, { augmented: true, label: 'the managed Host' })
    expect(JSON.stringify(p3.events), 'the synthetic sensitive value leaked into the Session').not.toContain(facts!.sentinel!)

    // ── one real background job settlement and one official ctx.subprocess ──
    const backgroundPrompt = `pr1-background-probe p4-${facts!.nonce!}`
    await managedClient.submit(backgroundPrompt)
    const backgroundTurn = await waitForExactTurn(scene, p3.sessionId, backgroundPrompt, 'the managed background turn')
    const backgroundResult = findExactToolResult(backgroundTurn.events, `pr1-background-${p3.sessionId}`)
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
    await waitForExactTurn(scene, p3.sessionId, subprocessPrompt, 'the managed subprocess turn')
    await waitForWorkProof(eventsPath,
      event => event.kind === 'subprocess-probe' && event.sessionId === p3.sessionId
        && event.exitCode === 0 && typeof event.stdout === 'string'
        && event.stdout.includes(facts!.markers!.user!) && event.stderr === '',
      'the official ctx.subprocess bare spawn for the exact Session', 180_000)

    // ── warm reuse, same-build restart, unchanged definition/drop-in ────────
    const warm = requireStatusFields(await scene.runProfileDaemon('start'), { host: 'ready' }, 'the managed warm start')
    expect(Number(warm.pid)).toBe(managedPid)
    expect(warm.instance).toBe(managed.instance)
    const definitionBefore = { text: readFileSync(unitPath, 'utf8'), mode: fileMode(unitPath), path: managedPath }
    const dropInBefore = readFileSync(dropInPath)
    const restarted = requireStatusFields(await scene.runProfileDaemon('restart'), {
      host: 'ready',
      manager: 'systemd',
      unit: reservation.unitName,
    }, 'the managed restart')
    const restartedPid = Number(restarted.pid)
    expect(restarted.instance).not.toBe(managed.instance)
    expect(readFileSync(unitPath, 'utf8'), 'the same-build restart changed the service definition').toBe(definitionBefore.text)
    expect(fileMode(unitPath), 'the same-build restart changed the service definition mode').toBe(definitionBefore.mode)
    expect(readFileSync(dropInPath).equals(dropInBefore), 'the same-build restart changed the test drop-in').toBe(true)
    expect((await scene.verifyManagedService()).observation).toMatchObject({ state: 'managed-active', mainPid: restartedPid, authenticatedHostReady: true })
    const restartedClient = await scene.startPublicDaemon({ label: 'path-restarted', backend: 'daemon', pathEnvironment: 'peer' })
    launches.push(restartedClient)
    expect(restartedClient.host!.pid, 'the restarted PATH Client attached to another Host').toBe(restartedPid)
    const p5 = await runForegroundProbe(scene, restartedClient, facts!, 'path-restarted')
    assertProbeOutput(p5.text, facts!, { augmented: true, label: 'the restarted Host' })
    await restartedClient.submit('/exit')
    expect((await restartedClient.waitForExit(120_000)).code, 'the restarted PATH Client did not exit 0').toBe(0)
    await restartedClient.close()

    // ── the ACTUAL Host-only inherit opt-out ────────────────────────────────
    requireStatusFields(await scene.runProfileDaemon('stop'), { host: 'stopped' }, 'the pre-inherit managed stop')
    await waitForUnitState(environment, reservation.unitName,
      state => state.activeState === 'inactive' && state.mainPid === 0, 'the pre-inherit stopped unit', 60_000)
    writeFileSync(dropInPath, renderSystemdEnvironment({
      ...facts!.managedEnvironment!,
      DSH_PI_TUI_HOST_PATH_MODE: 'inherit',
    }), { mode: 0o644 })
    expect(systemctlUser(['daemon-reload'], environment).status).toBe(0)
    const inherited = requireStatusFields(await scene.runProfileDaemon('start'), {
      host: 'ready',
      manager: 'systemd',
      unit: reservation.unitName,
      'unit-state': 'active',
    }, 'the inherit cold start')
    const inheritedPid = Number(inherited.pid)
    const inheritedBirth = kernelBirth(inheritedPid)
    expect((await scene.verifyManagedService()).observation).toMatchObject({ state: 'managed-active', mainPid: inheritedPid, authenticatedHostReady: true })
    const inheritedVars = processEnvironment(inheritedPid)
    expect(inheritedVars, 'the inherit Host did not receive the real mode').toContain('DSH_PI_TUI_HOST_PATH_MODE=inherit')
    expect(inheritedVars.find(entry => entry.startsWith('PATH=')),
      'the inherit Host PATH is not exactly the inherited drop-in PATH').toBe(`PATH=${facts!.managedEnvironment!.PATH!}`)
    const inheritClient = await scene.startPublicDaemon({ label: 'path-inherit', backend: 'daemon', pathEnvironment: 'peer' })
    launches.push(inheritClient)
    expect(inheritClient.host!.pid, 'the inherit PATH Client attached to another Host').toBe(inheritedPid)
    const p6 = await runForegroundProbe(scene, inheritClient, facts!, 'path-inherit')
    assertProbeOutput(p6.text, facts!, { augmented: false, label: 'the inherit Host' })
    await inheritClient.submit('/exit')
    expect((await inheritClient.waitForExit(120_000)).code, 'the inherit PATH Client did not exit 0').toBe(0)
    await inheritClient.close()

    // ── closing terminal and service cleanup ────────────────────────────────
    requireStatusFields(await scene.runProfileDaemon('stop'), { host: 'stopped' }, 'the closing inherit stop')
    await waitForKernelTerminal(inheritedPid, inheritedBirth, 'the inherit managed Host')
    const uninstalled = requireStatusFields(await scene.runProfileDaemon('uninstall'), {
      unit: 'none',
      'unit-state': 'not-found',
      host: 'stopped',
    }, 'the closing PATH uninstall')
    expect(uninstalled.pid).toBeUndefined()
    expect(existsSync(unitPath), 'the closing uninstall did not remove the unit').toBe(false)
    expect((await scene.verifyManagedService()).observation).toMatchObject({ state: 'removed', file: 'absent' })
  } catch (error) {
    primary = error
    throw error
  } finally {
    const cleanupErrors: unknown[] = []
    // A failing assertion may still own open foreground sessions or a live
    // detached Host. Reclaim the real terminals, stop only a detached Host while
    // the service target is absent/inactive, then let Scene cleanup own the
    // managed unit.
    for (const launch of [...launches].reverse()) {
      if (launch.closed) continue
      try {
        await launch.reclaim()
      } catch (error) {
        cleanupErrors.push(new Error(`${launch.label} reclaim: ${error instanceof Error ? error.message : String(error)}`))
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
      } catch (error) {
        cleanupErrors.push(new Error(`detached Host teardown: ${error instanceof Error ? error.message : String(error)}`))
      }
    }
    // Remove ONLY this run's private drop-in after the managed Host is terminal.
    if (dropInPath !== undefined) {
      try {
        unlinkSync(dropInPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') cleanupErrors.push(error)
      }
    }
    if (dropInDirCreated && dropInDir !== undefined) {
      try {
        const directory = lstatOrUndefined(dropInDir)
        if (directory !== undefined) {
          if (!directory.isDirectory() || directory.isSymbolicLink() || readdirSync(dropInDir).length > 0) {
            cleanupErrors.push(new Error('the run-owned drop-in directory is not empty; preserving it'))
          } else {
            rmdirSync(dropInDir)
          }
        }
      } catch (error) {
        cleanupErrors.push(error)
      }
    }
    if (dropInPath !== undefined || dropInDirCreated) {
      const reload = systemctlUser(['daemon-reload'], environment)
      if (reload.status !== 0) cleanupErrors.push(new Error('the drop-in cleanup daemon-reload failed'))
    }
    try {
      await scene.dispose()
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError)
    }
    if (cleanupErrors.length > 0) {
      const message = `the PATH case cleanup failed: ${cleanupErrors.map(error => error instanceof Error ? error.message : String(error)).join(' | ')}`
      if (primary !== undefined) throw new AggregateError([primary, ...cleanupErrors], message)
      throw cleanupErrors.length === 1 ? cleanupErrors[0] : new AggregateError(cleanupErrors, message)
    }
  }
}, TEST_TIMEOUT_MS)

/** The fixed foreground probe on a real public surface with a fresh Session. */
async function runForegroundProbe(
  scene: SplitProcessScene,
  launch: PublicDaemonLaunch,
  facts: ProcessNativeWorkloadFacts,
  label: string,
): Promise<{ sessionId: string; events: Array<Record<string, any>>; text: string }> {
  const seed = `pr1-seed-${facts.nonce!}-${label}`
  await launch.submit(seed)
  // A public launcher activates its Session eagerly at startup, so the correct
  // identity is the Session that received THIS seed, not a Session-count delta.
  const sessionId = await resolveSeedSession(scene, seed, `${label} activated Session`)
  await waitForExactTurn(scene, sessionId, seed, `${label} seed settlement`)
  await launch.submit('/yolo')
  await waitForPaintedText(launch, '[yolo]', `${label} full-access footer`)
  const prompt = `pr1-foreground-probe ${label}-${facts.nonce!}`
  await launch.submit(prompt)
  const turn = await waitForExactTurn(scene, sessionId, prompt, `${label} foreground settlement`)
  const result = findExactToolResult(turn.events, `pr1-foreground-${sessionId}`)
  expect((result.data as Record<string, any>)?.message?.isError, `${label}: the bash tool result is an error`).not.toBe(true)
  return { sessionId, events: turn.events as Array<Record<string, any>>, text: toolResultText(result) }
}

/** Resolve the ONE real Session that persisted this exact seed prompt. */
async function resolveSeedSession(scene: SplitProcessScene, seed: string, label: string, timeoutMs = 180_000): Promise<string> {
  const started = Date.now()
  for (;;) {
    const matches = (await scene.sessionIds()).filter(sessionId => (scene.sessionEvents(sessionId) ?? [])
      .some(event => event.type === 'user/message' && messageText(event).includes(seed)))
    if (matches.length === 1) return matches[0]!
    if (matches.length > 1) throw new Error(`${label}: the seed prompt reached ${String(matches.length)} Sessions`)
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the seed prompt was not persisted within ${String(timeoutMs)}ms`)
    }
    await sleep(100)
  }
}

/** The real raw shell must execute only the explicit directory, with no Host. */
function assertRawShellControl(facts: ProcessNativeWorkloadFacts, env: Record<string, string>, label: string): void {
  const result = spawnSync('/bin/sh', ['-c', facts.rawShellControl!], {
    cwd: facts.hostHome!,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  })
  expect(result.error, `${label}: the raw-shell control could not run`).toBeUndefined()
  expect(result.status, `${label}: the raw-shell control exited ${String(result.status)}: ${String(result.stderr).slice(-800)}`).toBe(0)
  const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  expect(text, `${label}: the raw shell could not execute the explicit program`).toContain(facts.markers!.explicitShadow!)
  expect(text, `${label}: the raw shell executed the default same-name program`).not.toContain('DEFAULT_SHADOWED')
  expect(text, `${label}: a default/shims program was discoverable before the Host started`).not.toContain('PR1_RAW_PRESENT=')
  for (const key of ['user', 'mise', 'cargo', 'pnpm', 'clientOnly'] as const) {
    expect(text, `${label}: the raw shell did not report ${facts.probeCommands![key]} absent`)
      .toContain(`PR1_ABSENT=${facts.probeCommands![key]}`)
  }
  expect(text, `${label}: the raw shell unexpectedly carried the managed DSH shell environment`).toContain('PR1_RAW_SHELL=unset')
}

/** The official foreground tool output contract for one Host environment. */
function assertProbeOutput(
  text: string,
  facts: ProcessNativeWorkloadFacts,
  options: { augmented: boolean; label: string },
): void {
  expect(text, `${options.label}: the explicit same-name program did not win`).toContain(facts.markers!.explicitShadow!)
  expect(text, `${options.label}: the default same-name program executed`).not.toContain('DEFAULT_SHADOWED')
  expect(text, `${options.label}: the official DSH managed shell marker is missing`).toContain('PR1_SHELL=1')
  expect(text, `${options.label}: the sensitive test variable was not scrubbed`).toContain('PR1_SECRET=unset')
  expect(text, `${options.label}: a Client-only program was visible to the Host shell`).toContain('PR1_ABSENT=dsh-pr1-client-only-probe')
  for (const key of ['user', 'mise', 'cargo', 'pnpm'] as const) {
    if (options.augmented) {
      expect(text, `${options.label}: the augmented ${key} probe did not resolve`).toContain(facts.markers![key]!)
    } else {
      expect(text, `${options.label}: the ${key} probe resolved without augmentation`)
        .toContain(`PR1_ABSENT=${facts.probeCommands![key]}`)
    }
  }
  expect(text, `${options.label}: the synthetic sensitive value leaked into the tool output`).not.toContain(facts.sentinel!)
}

function processEnvironment(pid: number): string[] {
  return readFileSync(`/proc/${String(pid)}/environ`, 'utf8').split('\0')
}

function lstatOrUndefined(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}
