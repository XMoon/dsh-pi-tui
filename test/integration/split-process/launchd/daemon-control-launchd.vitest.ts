/**
 * P4-C §4.3: a foreign same-label LaunchAgent source, a REAL native launch
 * failure and the loaded-idle user edit (real Platform + Process).
 *
 * The run's own plist is installed, but no Host runs. A temporary alternate
 * source with the same label and the same three profile anchors is bootstrapped
 * as a PID-less job: `daemon status` must refuse it with the identity/ownership
 * class and must not rewrite either definition. The stimulus is booted out
 * again only after the exact alternate source is re-proven. Then the run's own
 * valid plist is made executable-free through the native `plutil`; launchd
 * itself must reject the start with the stable manager failure and no detached
 * fallback, and the broken bytes are preserved. The own default plist is then
 * bootstrapped PID-less, its on-disk definition is edited with legal user
 * configuration, and `daemon start` must execute the CURRENT definition
 * (reload), preserve the user bytes and deliver the Host ready line to the
 * custom sink. The final stop/uninstall proves the real terminal.
 *
 * It does not rebuild a manager failure matrix; the foreign-refusal and
 * filesystem→decision permutations stay with the existing lower-tier owners.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import { createSplitProcessScene } from '../../../support/split-process-fixture.ts'
import {
  parseStatusFields,
  requireStatusFields,
} from '../../../support/split-native-process-qualification.ts'
import {
  appendPlistComment,
  bootoutLaunchdJob,
  bootstrapLaunchdJob,
  decodePlist,
  kernelBirth,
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
  writePlist,
} from './qualification.ts'

const TEST_TITLE = 'rejects a foreign LaunchAgent source and a failed native start, then runs the edited idle definition unchanged'
const TEST_TIMEOUT_MS = 1_200_000

test(TEST_TITLE, async () => {
  const scene = await createSplitProcessScene({ native: 'launchd' })
  let primary: unknown
  try {
    const reserved = await scene.reserveManagedService()
    expect(reserved.observation.state).toBe('reserved-but-absent')
    const reservation = reserved.reservation
    const environment = { uid: reservation.uid, accountHome: reservation.accountHome }
    const target = launchdServiceTarget(environment, scene.scope.scopeId)
    expect(reservation.unitName).toBe(target.label)
    expect(reservation.unitPath).toBe(target.plistPath)

    const install = await scene.runProfileDaemon('install')
    expect(install.exitCode, `daemon install failed: ${install.stderr}`).toBe(0)
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'installed-inactive',
      file: 'owned',
      managerState: 'not-loaded',
      mainPid: null,
    })
    const ownSnapshot = plistSnapshot(reservation.unitPath)
    const ownEnvironment = plistEnvironment(reservation.unitPath)
    const ownDecoded = decodePlist(reservation.unitPath)

    // ── the one temporary same-label alternate source ───────────────────────
    expect(existsSync('/usr/bin/true'), 'the fixed alternate program /usr/bin/true is missing').toBe(true)
    const alternateDir = join(scene.workDir, 'foreign-launchagent')
    mkdirSync(alternateDir, { mode: 0o700 })
    const alternatePath = join(alternateDir, `${reservation.unitName}.plist`)
    writePlist(alternatePath, renderForeignPlist(reservation.unitName, ownEnvironment))
    lintPlist(alternatePath)
    let alternateLoaded = false
    try {
      const bootstrapped = bootstrapLaunchdJob(environment, alternatePath)
      expect(bootstrapped.status, `bootstrapping the alternate source failed: ${bootstrapped.stderr}`).toBe(0)
      alternateLoaded = true
      const loadedAlternate = launchdJob(environment, reservation.unitName)
      if (loadedAlternate === 'not-loaded' || loadedAlternate === 'unknown') {
        throw new Error(`the alternate same-label job is not loaded (${loadedAlternate})`)
      }
      expect(realpathSync(loadedAlternate.path)).toBe(realpathSync(alternatePath))
      expect(loadedAlternate.pid, 'the alternate PID-less stimulus started a process').toBeUndefined()
      expect(loadedAlternate.state).toBe('not running')

      const refused = await scene.runProfileDaemon('status', { expectExitFailure: true })
      expect(refused.exitCode, 'a foreign loaded source must be refused with exit 3').toBe(3)
      expect(refused.stderr, 'the foreign refusal did not use the stable identity class')
        .toMatch(/IDENTITY_OR_OWNERSHIP_REFUSED/u)
      const refusedFields = parseStatusFields(refused.stdout)
      expect(refusedFields.manager, 'the foreign source was mislabelled as verified manager supervision').not.toBe('launchd')
      expect(refusedFields.host, 'a foreign source must never report a ready Host').not.toBe('ready')
      expect(plistSnapshot(reservation.unitPath).bytes.equals(ownSnapshot.bytes),
        'the foreign refusal rewrote the run-owned plist').toBe(true)
      expect(regularFileMode(reservation.unitPath)).toBe(0o600)
      const stillAlternate = launchdJob(environment, reservation.unitName)
      if (stillAlternate === 'not-loaded' || stillAlternate === 'unknown') {
        throw new Error('the foreign stimulus disappeared during the read-only refusal')
      }
      expect(realpathSync(stillAlternate.path)).toBe(realpathSync(alternatePath))
      expect(stillAlternate.pid).toBeUndefined()
      expect((await scene.verifyManagedService()).observation).toMatchObject({
        state: 'unverifiable',
        file: 'owned',
        mainPid: null,
        authenticatedHostReady: false,
      })
      expect((await scene.publicScopeState()).hosts, 'the foreign refusal started a Host').toEqual([])
    } finally {
      if (alternateLoaded) {
        restoreForeignStimulus(environment, reservation.unitName, alternatePath)
        alternateLoaded = false
      }
    }
    expect(launchdJob(environment, reservation.unitName)).toBe('not-loaded')
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'installed-inactive',
      file: 'owned',
      managerState: 'not-loaded',
      mainPid: null,
    })

    // ── the native launch failure: a valid plist without a program ─────────
    plutil(reservation.unitPath, ['-remove', 'ProgramArguments'])
    const brokenDecoded = decodePlist(reservation.unitPath)
    expect(brokenDecoded.ProgramArguments, 'the removed ProgramArguments came back').toBeUndefined()
    expect(brokenDecoded.Program, 'the plist unexpectedly carries a Program command').toBeUndefined()
    expect(brokenDecoded.Label).toBe(reservation.unitName)
    expect(brokenDecoded['X-DshPiTuiOwner']).toBe('local-host-launchd-v1')
    expect(brokenDecoded['X-DshPiTuiScopeId']).toBe(reservation.scopeId)
    expect(brokenDecoded.RunAtLoad).toBe(false)
    expect(brokenDecoded.KeepAlive).toBe(false)
    expect(brokenDecoded.EnvironmentVariables).toMatchObject(ownEnvironment)
    lintPlist(reservation.unitPath)
    const brokenSnapshot = plistSnapshot(reservation.unitPath)
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'installed-inactive',
      file: 'owned',
      managerState: 'not-loaded',
      ownerVerified: true,
      mainPid: null,
    })

    const failedStart = await scene.runProfileDaemon('start', { expectExitFailure: true })
    expect(failedStart.exitCode, 'launchd must reject the executable-free definition').toBe(4)
    expect(`${failedStart.stdout}\n${failedStart.stderr}`)
      .toMatch(/MANAGER_OR_OS_FAILURE|HOST_MANAGER_ERROR|HOST_MANAGER_START_FAILED/u)
    expect(failedStart.stderr, 'the native launchctl rejection is not the stable manager failure')
      .toMatch(/launchctl bootstrap failed/u)
    expect(parseStatusFields(failedStart.stdout).host, 'the failed native start reported a ready Host').not.toBe('ready')
    expect(plistSnapshot(reservation.unitPath).bytes.equals(brokenSnapshot.bytes),
      'the failed start "repaired" the broken user input').toBe(true)
    expect(regularFileMode(reservation.unitPath)).toBe(0o600)
    expect(launchdJob(environment, reservation.unitName)).toBe('not-loaded')
    expect((await scene.publicScopeState()).hosts, 'the failed managed start left a detached fallback Host').toEqual([])

    // Restore the OWN bytes only after the real job is genuinely not loaded.
    writePlist(reservation.unitPath, ownSnapshot.text, ownSnapshot.mode)
    lintPlist(reservation.unitPath)
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'installed-inactive',
      mainPid: null,
    })
    const recoveredStart = requireStatusFields(await scene.runProfileDaemon('start'), {
      host: 'ready',
      manager: 'launchd',
      unit: reservation.unitName,
      'unit-state': 'running',
      compatibility: 'compatible',
    }, 'the successful start after the native launch failure')
    const recoveredPid = Number(recoveredStart.pid)
    const recoveredBirth = kernelBirth(recoveredPid)
    await waitForLaunchdJob(environment, reservation.unitName,
      service => service !== 'not-loaded' && service.pid === recoveredPid,
      'the recovered managed job', 60_000)
    requireStatusFields(await scene.runProfileDaemon('stop'), { host: 'stopped' }, 'the recovered managed stop')
    await waitForKernelTerminal(recoveredPid, recoveredBirth, 'the recovered Host after stop')
    await waitForLaunchdJob(environment, reservation.unitName,
      service => service === 'not-loaded', 'the recovered job removal', 60_000)
    expect(plistSnapshot(reservation.unitPath).bytes.equals(ownSnapshot.bytes),
      'the recovered start/stop rewrote the own default plist').toBe(true)

    // ── PID-less loaded default, then a legal current on-disk edit ─────────
    const ownBootstrap = bootstrapLaunchdJob(environment, reservation.unitPath)
    expect(ownBootstrap.status, `bootstrapping the own default plist failed: ${ownBootstrap.stderr}`).toBe(0)
    const idle = await waitForLaunchdJob(environment, reservation.unitName,
      service => service !== 'not-loaded' && service.state === 'not running',
      'the PID-less loaded default job', 60_000)
    if (idle === 'not-loaded') throw new Error('the own default job did not stay loaded')
    expect(idle.pid, 'the loaded default job unexpectedly has a PID').toBeUndefined()
    requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'stopped',
      manager: 'unmanaged',
      unit: reservation.unitName,
      'unit-state': 'not-running',
    }, 'the status of the loaded PID-less default definition')

    const customDir = join(scene.workDir, 'custom-sinks')
    mkdirSync(customDir, { mode: 0o700 })
    const customStdout = join(customDir, 'custom.stdout.log')
    const customStderr = join(customDir, 'custom.stderr.log')
    // The user's own private sinks are prepared 0600; launchd appends as written.
    writeFileSync(customStdout, '', { mode: 0o600 })
    writeFileSync(customStderr, '', { mode: 0o600 })
    const nonce = `launchd-edit-${reservation.scopeId.slice(0, 8)}`
    plutil(reservation.unitPath, ['-insert', 'EnvironmentVariables.PI_TUI_TEST_LAUNCHD_EDIT', '-string', nonce])
    plutil(reservation.unitPath, ['-replace', 'RunAtLoad', '-bool', 'YES'])
    plutil(reservation.unitPath, ['-insert', 'X-DshPiTuiProfileIdentity', '-string', 'a'.repeat(64)])
    plutil(reservation.unitPath, ['-insert', 'X-DshPiTuiInstallBuild', '-string', 'b'.repeat(64)])
    plutil(reservation.unitPath, ['-replace', 'StandardOutPath', '-string', customStdout])
    plutil(reservation.unitPath, ['-replace', 'StandardErrorPath', '-string', customStderr])
    appendPlistComment(reservation.unitPath, 'user-maintained-launch-agent-comment')
    const editedSnapshot = plistSnapshot(reservation.unitPath)
    const edited = decodePlist(reservation.unitPath)
    expect(edited.RunAtLoad).toBe(true)
    expect(edited.KeepAlive).toBe(false)
    expect(edited.StandardOutPath).toBe(customStdout)
    expect(edited.StandardErrorPath).toBe(customStderr)
    expect(edited['X-DshPiTuiProfileIdentity']).toBe('a'.repeat(64))
    expect(edited['X-DshPiTuiInstallBuild']).toBe('b'.repeat(64))
    expect(edited.EnvironmentVariables).toMatchObject({ ...ownEnvironment, PI_TUI_TEST_LAUNCHD_EDIT: nonce })
    expect(editedSnapshot.text).toContain('user-maintained-launch-agent-comment')
    expect(editedSnapshot.mode).toBe(0o600)
    // The installed entry/anchors and the user policy stay untouched.
    expect(edited.ProgramArguments, 'the user edit changed the installed launch program').toEqual(ownDecoded.ProgramArguments)
    expect(edited.Label).toBe(reservation.unitName)

    // `daemon install` reuses the existing definition byte-for-byte and does
    // not start the loaded idle job.
    const reuse = await scene.runProfileDaemon('install')
    expect(reuse.exitCode, `the existing-definition install failed: ${reuse.stderr}`).toBe(0)
    expect(plistSnapshot(reservation.unitPath).bytes.equals(editedSnapshot.bytes),
      'the existing-definition install rewrote the user configuration').toBe(true)
    const stillIdle = launchdJob(environment, reservation.unitName)
    if (stillIdle === 'not-loaded' || stillIdle === 'unknown') throw new Error('the install unloaded the idle job')
    expect(stillIdle.pid).toBeUndefined()
    expect(stillIdle.state).toBe('not running')

    // ── `daemon start` reloads the CURRENT on-disk definition ──────────────
    const customStart = requireStatusFields(await scene.runProfileDaemon('start'), {
      host: 'ready',
      manager: 'launchd',
      unit: reservation.unitName,
      'unit-state': 'running',
      compatibility: 'compatible',
    }, 'the edited-definition managed start')
    const customPid = Number(customStart.pid)
    const customBirth = kernelBirth(customPid)
    const customJob = launchdJob(environment, reservation.unitName)
    if (customJob === 'not-loaded' || customJob === 'unknown') throw new Error('the edited job is not loaded')
    expect(customJob.pid).toBe(customPid)
    expect(customJob.environment.PI_TUI_TEST_LAUNCHD_EDIT).toBe(nonce)
    expect(customJob.environment.DSH_HOME).toBe(scene.installation.dshHome)
    expect(customJob.environment.SPLIT_PROCESS_PROFILE).toBe('pi-tui')
    const customReady = `dsh-pi-tui host: ready (profile=pi-tui, pid=${String(customPid)})`
    await waitForFileText(customStdout, customReady, 'the custom launchd stdout sink')
    // The default private sink must NOT receive the re-launched job's output.
    const defaultSinks = launchdPrivateLogs(scene.scopeDir)
    expect(readTextOrEmpty(defaultSinks.stdout)).not.toContain(customReady)
    expect(plistSnapshot(reservation.unitPath).bytes.equals(editedSnapshot.bytes),
      'the start rewrote the user-edited plist').toBe(true)
    expect(plistSnapshot(reservation.unitPath).mode).toBe(editedSnapshot.mode)

    // ── explicit stop and uninstall preserve the user/custom artifacts ─────
    requireStatusFields(await scene.runProfileDaemon('stop'), {
      host: 'stopped',
      manager: 'unmanaged',
      unit: reservation.unitName,
      'unit-state': 'not-found',
    }, 'the edited-definition managed stop')
    await waitForKernelTerminal(customPid, customBirth, 'the edited-definition Host after stop')
    expect(launchdJob(environment, reservation.unitName)).toBe('not-loaded')
    const uninstalled = requireStatusFields(await scene.runProfileDaemon('uninstall'), {
      host: 'stopped',
      unit: 'none',
      'unit-state': 'not-found',
    }, 'the edited-definition uninstall')
    expect(uninstalled.pid).toBeUndefined()
    expect(regularFileMode(reservation.unitPath), 'the uninstall left the plist').toBeUndefined()
    expect(readTextOrEmpty(customStdout), 'the custom stdout sink history was removed').toContain(customReady)
    expect(regularFileMode(customStdout), 'the custom stdout sink lost its 0600 mode').toBe(0o600)
    expect(regularFileMode(customStderr), 'the custom stderr sink was removed or changed mode').toBe(0o600)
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
        throw new AggregateError([primary, ...cleanupErrors], 'the launchd control case failed and Scene cleanup also failed')
      }
      throw cleanupErrors.length === 1 ? cleanupErrors[0] : new AggregateError(cleanupErrors, 'the launchd control Scene cleanup failed')
    }
  }
}, TEST_TIMEOUT_MS)

/**
 * Remove only the case-created alternate job after re-proving that exact
 * source, label, anchors and a PID-less not-running state. Any unknown or
 * changed state is preserved for the operator; it is never guessed.
 */
function restoreForeignStimulus(
  environment: { uid: number; accountHome: string },
  label: string,
  alternatePath: string,
): void {
  const service = launchdJob(environment, label)
  if (service === 'not-loaded') return
  if (service === 'unknown') throw new Error('the alternate stimulus state is unknown; preserving it for the operator')
  if (realpathSync(service.path) !== realpathSync(alternatePath)) {
    throw new Error('the alternate stimulus source changed; preserving the loaded job for the operator')
  }
  if (service.pid !== undefined || service.state !== 'not running') {
    throw new Error('the alternate stimulus is running/changing; preserving it for the operator')
  }
  const booted = bootoutLaunchdJob(environment, label)
  if (booted.status !== 0 && booted.status !== 3) {
    throw new Error(`the alternate stimulus bootout failed (${String(booted.status)})`)
  }
  const after = launchdJob(environment, label)
  if (after !== 'not-loaded') throw new Error(`the alternate stimulus is still loaded (${after})`)
}

/** The alternate same-label configuration: PID-less, never started. */
function renderForeignPlist(label: string, anchors: Record<string, string>): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${label}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    '    <string>/usr/bin/true</string>',
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <false/>',
    '  <key>KeepAlive</key>',
    '  <false/>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>DSH_HOME</key>',
    `    <string>${anchors.DSH_HOME}</string>`,
    '    <key>SPLIT_PROCESS_DSH_ANCHOR</key>',
    `    <string>${anchors.SPLIT_PROCESS_DSH_ANCHOR}</string>`,
    '    <key>SPLIT_PROCESS_PROFILE</key>',
    `    <string>${anchors.SPLIT_PROCESS_PROFILE}</string>`,
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

function readTextOrEmpty(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

/** Bounded file-text observation for the custom sink. */
async function waitForFileText(path: string, needle: string, label: string, timeoutMs = 60_000): Promise<string> {
  const started = Date.now()
  for (;;) {
    const text = readTextOrEmpty(path)
    if (text.includes(needle)) return text
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: ${path} never carried ${JSON.stringify(needle)} within ${String(timeoutMs)}ms; last=${JSON.stringify(text.slice(-1200))}`)
    }
    await sleep(100)
  }
}
