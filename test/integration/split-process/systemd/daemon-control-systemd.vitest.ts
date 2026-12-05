/**
 * P4-B §5.3: native systemd control actions with independent platform value
 * (real enable/disable, journal logs, user definition/drop-in, failed start).
 *
 * It does not repeat the complete install/start/stop lifecycle or the U3
 * Session/credential proof; those keep their existing owners. This file owns
 * only what needs the REAL manager: the native enablement state, the
 * deterministic unit journal, an edited run-owned definition (0644 environment)
 * and a real per-unit drop-in actually reaching the Host process, the fixed
 * `ExecStart=/usr/bin/false` negative with no detached fallback, and the
 * canonical linked source uninstall edge.
 */

import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import { createSplitProcessScene } from '../../../support/split-process-fixture.ts'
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
  unitFilePath,
  waitForUnitState,
} from './qualification.ts'

const TEST_TITLE = 'manages native enablement, journal logs and a user-owned systemd definition'
const TEST_TIMEOUT_MS = 900_000

test(TEST_TITLE, async () => {
  const environment = requireSystemdEnvironment()
  const scene = await createSplitProcessScene({ native: 'systemd' })
  let primary: unknown
  let dropInPath: string | undefined
  let dropInDir: string | undefined
  let dropInDirCreated = false
  try {
    const reserved = await scene.reserveManagedService()
    expect(reserved.observation.state).toBe('reserved-but-absent')
    const reservation = reserved.reservation
    const unitPath = reservation.unitPath
    expect(unitPath).toBe(unitFilePath(environment, reservation.unitName))
    const install = await scene.runProfileDaemon('install')
    expect(install.exitCode, `daemon install failed: ${install.stderr}`).toBe(0)
    expect((await scene.verifyManagedService()).observation).toMatchObject({ state: 'installed-inactive', mainPid: null })

    // ── enable/disable are real native install-state actions ────────────────
    const enabled = await scene.runProfileDaemon('enable')
    expect(enablementLines(enabled), 'daemon enable did not print the verified native state').toEqual([
      'profile=pi-tui',
      `unit=${reservation.unitName}`,
      'unit-file-state=enabled',
    ])
    const enabledFacts = observeUnitState(environment, reservation.unitName, 'the enabled unit')
    expect(enabledFacts.unitFileState).toBe('enabled')
    expect(enabledFacts.activeState).toBe('inactive')
    expect(enabledFacts.mainPid).toBe(0)

    const started = requireStatusFields(await scene.runProfileDaemon('start'), {
      host: 'ready',
      manager: 'systemd',
      unit: reservation.unitName,
      'unit-state': 'active',
      compatibility: 'compatible',
    }, 'the managed start')
    const startedPid = Number(started.pid)
    expect(Number.isInteger(startedPid) && startedPid > 0, 'the managed start published no Host PID').toBe(true)
    expect((await scene.verifyManagedService()).observation.mainPid).toBe(startedPid)

    const disabled = await scene.runProfileDaemon('disable')
    expect(enablementLines(disabled), 'daemon disable did not print the verified native state').toEqual([
      'profile=pi-tui',
      `unit=${reservation.unitName}`,
      'unit-file-state=disabled',
    ])
    expect(observeUnitState(environment, reservation.unitName, 'the live-disabled unit').unitFileState).toBe('disabled')
    const liveDisabled = requireStatusFields(await scene.runProfileDaemon('status'), { host: 'ready' }, 'status after a live disable')
    expect(Number(liveDisabled.pid)).toBe(startedPid)
    expect(liveDisabled.instance).toBe(started.instance)

    const reenabled = await scene.runProfileDaemon('enable')
    expect(enablementLines(reenabled).at(-1)).toBe('unit-file-state=enabled')
    expect(observeUnitState(environment, reservation.unitName, 'the re-enabled unit').unitFileState).toBe('enabled')

    // ── the deterministic unit journal carries the readable production line
    const journal = await waitForJournalReady(scene)
    expect(journal.stdout).toContain(JOURNAL_HEADER)
    expect(journalSection(journal.stdout), 'the journal section carried no current-unit startup record')
      .toContain('dsh-pi-tui host: ready')

    // ── a user-owned 0644 definition is executed as written ────────────────
    requireStatusFields(await scene.runProfileDaemon('stop'), { host: 'stopped', 'unit-state': 'inactive' }, 'the pre-custom stop')
    await waitForUnitState(environment, reservation.unitName, facts => facts.activeState === 'inactive' && facts.mainPid === 0,
      'the pre-custom stopped unit', 60_000)
    const defaultUnit = readFileSync(unitPath)
    const defaultMode = fileMode(unitPath)
    const customized = `${defaultUnit.toString('utf8')}\n[Service]\nEnvironment="QUALIFICATION_CUSTOM_FLAG=1"\n`
    writeFileSync(unitPath, customized)
    chmodSync(unitPath, 0o644)
    expect(systemctlUser(['daemon-reload'], environment).status).toBe(0)
    const customStart = requireStatusFields(await scene.runProfileDaemon('start'), { host: 'ready', manager: 'systemd' }, 'the custom 0644 started Host')
    const customPid = Number(customStart.pid)
    expect(processEnvironment(customPid)).toContain('QUALIFICATION_CUSTOM_FLAG=1')
    expect(readFileSync(unitPath, 'utf8')).toBe(customized)
    expect(fileMode(unitPath)).toBe(0o644)

    // ── a real per-unit drop-in reaches the Host process ───────────────────
    const dropInDirCandidate = `${unitPath}.d`
    expect(lstatOrUndefined(dropInDirCandidate), 'a foreign drop-in directory is already present').toBeUndefined()
    mkdirSync(dropInDirCandidate, { mode: 0o700 })
    dropInDir = dropInDirCandidate
    dropInDirCreated = true
    const dropInFile = join(dropInDirCandidate, '50-qualification.conf')
    writeFileSync(dropInFile, '[Service]\nEnvironment="QUALIFICATION_DROPIN_FLAG=1"\n', { mode: 0o644 })
    dropInPath = dropInFile
    expect(systemctlUser(['daemon-reload'], environment).status).toBe(0)
    const dropInBytes = readFileSync(dropInPath)
    const restarted = requireStatusFields(await scene.runProfileDaemon('restart'), { host: 'ready', manager: 'systemd' }, 'the drop-in restart')
    const restartedPid = Number(restarted.pid)
    expect(restartedPid).not.toBe(customPid)
    expect(processEnvironment(restartedPid)).toContain('QUALIFICATION_DROPIN_FLAG=1')
    expect(readFileSync(unitPath, 'utf8')).toBe(customized)
    expect(readFileSync(dropInPath).equals(dropInBytes), 'restart rewrote the user drop-in').toBe(true)
    requireStatusFields(await scene.runProfileDaemon('stop'), { host: 'stopped' }, 'the drop-in stop')
    await waitForUnitState(environment, reservation.unitName, facts => facts.activeState === 'inactive' && facts.mainPid === 0,
      'the drop-in stopped unit', 60_000)

    // ── a broken ExecStart must fail without a detached fallback ───────────
    const broken = customized.replace(/^ExecStart=.*$/mu, 'ExecStart=/usr/bin/false')
    expect(broken).not.toBe(customized)
    writeFileSync(unitPath, broken)
    expect(systemctlUser(['daemon-reload'], environment).status).toBe(0)
    const failedStart = await scene.runProfileDaemon('start', { expectExitFailure: true })
    expect(failedStart.exitCode, 'a non-Host service must make the official start nonzero').not.toBe(0)
    expect([4, 5], 'a non-Host service must use the stable manager/transition taxonomy').toContain(failedStart.exitCode)
    expect(`${failedStart.stdout}\n${failedStart.stderr}`)
      .toMatch(/MANAGER_OR_OS_FAILURE|TRANSITION_UNCERTAIN|HOST_STOP_TIMEOUT/u)
    expect(readFileSync(unitPath, 'utf8'), 'a failed start rewrote the user definition').toBe(broken)
    const failedFacts = await waitForUnitState(environment, reservation.unitName,
      facts => facts.activeState !== 'active' && facts.activeState !== 'activating' && facts.mainPid === 0,
      'the failed non-Host unit', 60_000)
    expect(failedFacts.activeState).not.toBe('active')
    expect((await scene.publicScopeState()).hosts, 'a failed managed start left a detached fallback Host').toEqual([])
    writeFileSync(unitPath, customized)
    expect(systemctlUser(['daemon-reload'], environment).status).toBe(0)
    requireStatusFields(await scene.runProfileDaemon('start'), { host: 'ready', manager: 'systemd' }, 'the restored start')
    requireStatusFields(await scene.runProfileDaemon('stop'), { host: 'stopped' }, 'the restored stop')
    await waitForUnitState(environment, reservation.unitName, facts => facts.activeState === 'inactive' && facts.mainPid === 0,
      'the restored stopped unit', 60_000)

    // ── canonical linked user source + enablement, then public uninstall ────
    await scene.runProfileDaemon('enable')
    const wantsLink = join(dirname(unitPath), 'default.target.wants', reservation.unitName)
    expect(lstatOrUndefined(wantsLink), 'the enabled owned unit has no default.target.wants registration').not.toBeUndefined()
    const profileManifest = readFileSync(join(scene.installation.profileDir, 'package.json'))
    const sourceDir = join(scene.workDir, 'user-service-source')
    mkdirSync(sourceDir, { mode: 0o700 })
    const source = join(sourceDir, reservation.unitName)
    writeFileSync(source, customized, { mode: 0o644 })
    chmodSync(source, 0o644)
    unlinkSync(unitPath)
    symlinkSync(source, unitPath)
    expect(systemctlUser(['daemon-reload'], environment).status).toBe(0)
    const linkedStart = requireStatusFields(await scene.runProfileDaemon('start'), {
      host: 'ready',
      manager: 'systemd',
      unit: reservation.unitName,
    }, 'the linked-source start')
    const linkedPid = Number(linkedStart.pid)
    const linkedBirth = kernelBirth(linkedPid)
    expect((await scene.verifyManagedService()).observation.mainPid).toBe(linkedPid)
    const fragment = systemctlUser(['show', reservation.unitName, '-p', 'FragmentPath', '--value'], environment)
    expect(fragment.status).toBe(0)
    expect(realpathSync(fragment.stdout.trim())).toBe(realpathSync(source))
    // The linked unit is ACTIVE here: uninstall owns the manager stop and must
    // prove the exact Host terminal while preserving the user source/drop-in.
    const uninstalled = requireStatusFields(await scene.runProfileDaemon('uninstall'), {
      unit: 'none',
      'unit-state': 'not-found',
      'unit-file-state': 'not-found',
      host: 'unknown',
      manager: 'unmanaged',
      compatibility: 'unknown',
    }, 'the linked-source uninstall')
    expect(uninstalled.pid).toBeUndefined()
    expect(kernelState(linkedPid, linkedBirth), 'uninstall did not terminate the linked Host').toBe('gone')
    expect(lstatOrUndefined(wantsLink), 'uninstall left the default.target.wants registration').toBeUndefined()
    expect(existsSync(unitPath), 'uninstall did not remove only the profile unit link').toBe(false)
    expect(readFileSync(source, 'utf8'), 'uninstall removed the linked user source').toBe(customized)
    expect(readFileSync(dropInPath).equals(dropInBytes), 'uninstall removed the user drop-in').toBe(true)
    expect(readFileSync(join(scene.installation.profileDir, 'package.json')).equals(profileManifest),
      'uninstall rewrote the Profile manifest').toBe(true)
    expect(await scene.verifyManagedService()).toMatchObject({ observation: { state: 'removed' } })
  } catch (error) {
    primary = error
    throw error
  } finally {
    const cleanupErrors: unknown[] = []
    // The native Supervisor is the ONE owner of the unit/Host terminal. Dispose
    // FIRST; only after it proves terminal do we remove files this run created.
    // On a dispose failure the drop-in and linked source stay in place for the
    // original owner and the truthful failure is reported.
    let disposed = false
    try {
      await scene.dispose()
      disposed = true
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError)
    }
    if (disposed) {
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
          if (directory !== undefined && directory.isDirectory() && !directory.isSymbolicLink()
            && readdirSync(dropInDir).length === 0) {
            rmdirSync(dropInDir)
          }
        } catch (error) {
          cleanupErrors.push(error)
        }
      }
      if (dropInPath !== undefined || dropInDirCreated) {
        const reload = systemctlUser(['daemon-reload'], environment)
        if (reload.status !== 0) cleanupErrors.push(new Error('the drop-in cleanup daemon-reload failed'))
      }
    }
    if (cleanupErrors.length > 0) {
      const message = `the native control case cleanup failed: ${cleanupErrors.map(error => error instanceof Error ? error.message : String(error)).join(' | ')}`
      if (primary !== undefined) {
        throw new AggregateError([primary, ...cleanupErrors], message)
      }
      throw cleanupErrors.length === 1 ? cleanupErrors[0] : new AggregateError(cleanupErrors, message)
    }
  }
}, TEST_TIMEOUT_MS)

function enablementLines(result: { exitCode: number; stdout: string; stderr: string }): string[] {
  if (result.exitCode !== 0) throw new Error(`daemon enable/disable failed: ${result.stderr.slice(-1200)}`)
  const lines = result.stdout.split('\n')
  if (lines.at(-1) !== '') {
    throw new Error(`daemon enable/disable did not end its stdout with a newline: ${JSON.stringify(result.stdout)}`)
  }
  return lines.slice(0, -1)
}

const JOURNAL_HEADER = '[dsh-pi-tui daemon: systemd user-unit journal]'

/** The journal section only: host.log is a different source in the same output. */
function journalSection(stdout: string): string | undefined {
  const start = stdout.indexOf(`${JOURNAL_HEADER}\n`)
  if (start < 0) return undefined
  const bodyStart = start + JOURNAL_HEADER.length + 1
  const next = stdout.indexOf('\n[dsh-pi-tui daemon: ', bodyStart)
  return stdout.slice(bodyStart, next === -1 ? undefined : next)
}

async function waitForJournalReady(
  scene: Awaited<ReturnType<typeof createSplitProcessScene>>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const started = Date.now()
  for (;;) {
    const result = await scene.runProfileDaemon('logs', { expectExitFailure: true })
    const section = journalSection(result.stdout)
    if (result.exitCode === 0 && section?.includes('dsh-pi-tui host: ready') === true) return result
    if (Date.now() - started >= 30_000) {
      throw new Error(`the deterministic user-unit journal never carried the ready line: exit=${String(result.exitCode)} journal=${JSON.stringify(section?.slice(-1200))} stderr=${JSON.stringify(result.stderr.slice(-600))}`)
    }
    await sleep(200)
  }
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
