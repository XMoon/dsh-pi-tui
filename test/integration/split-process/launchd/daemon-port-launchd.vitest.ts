/**
 * Real macOS launchd qualification for the next-cold-start Host port policy.
 *
 * One run-owned LaunchAgent is installed, a fixed port is saved through the
 * public CLI, both native start and restart deliver an authenticated Host on
 * the saved actual port, and the installed plist bytes/identity stay unchanged
 * across every port/config/start/restart/stop step.
 */

import { createServer, type AddressInfo } from 'node:net'
import { existsSync } from 'node:fs'
import { expect, test } from 'vitest'
import { createSplitProcessScene } from '../../../support/split-process-fixture.ts'
import {
  parseStatusFields,
  requireStatusFields,
} from '../../../support/split-native-process-qualification.ts'
import {
  assertPathAbsent,
  assertOwnedPlistCurrent,
  kernelBirth,
  launchdJob,
  plistSnapshot,
  regularFileMode,
  waitForKernelTerminal,
} from './qualification.ts'

const PORT_COLD_START_NOTICE = 'dsh-pi-tui daemon: note: port policy applies on the next Host cold start; run daemon restart to apply to a running Host\n'

async function freeLoopbackPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const port = (server.address() as AddressInfo).port
  await new Promise<void>((resolve, reject) => {
    server.close(error => error === undefined ? resolve() : reject(error))
  })
  return port
}

test('a real launchd Host applies saved port policy on start and restart without rewriting its definition', async () => {
  const scene = await createSplitProcessScene({ native: 'launchd' })
  let primary: unknown
  try {
    const reserved = await scene.reserveManagedService()
    const reservation = reserved.reservation
    const environment = { uid: reservation.uid, accountHome: reservation.accountHome }
    const install = await scene.runProfileDaemon('install')
    expect(install.exitCode, `daemon install failed: ${install.stderr}`).toBe(0)
    expect(regularFileMode(reservation.unitPath)).toBe(0o600)
    const definition = plistSnapshot(reservation.unitPath)
    expect(existsSync(reservation.unitPath)).toBe(true)
    expect(launchdJob(environment, reservation.unitName)).toBe('not-loaded')

    const firstPort = await freeLoopbackPort()
    let secondPort = await freeLoopbackPort()
    while (secondPort === firstPort) secondPort = await freeLoopbackPort()

    const setFirst = await scene.runProfileDaemon('port', { port: firstPort })
    expect(setFirst.exitCode, `daemon port fixed failed: ${setFirst.stderr}`).toBe(0)
    expect(setFirst.stdout).toBe(`port=${String(firstPort)}\n`)
    expect(setFirst.stderr).toBe(PORT_COLD_START_NOTICE)
    assertOwnedPlistCurrent(definition)
    expect(plistSnapshot(reservation.unitPath).bytes.equals(definition.bytes),
      'saving the port rewrote the installed launchd definition').toBe(true)
    expect(launchdJob(environment, reservation.unitName), 'saving the port loaded the launchd job').toBe('not-loaded')
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'installed-inactive',
      file: 'owned',
      managerState: 'not-loaded',
      mainPid: null,
    })
    const queryFirst = await scene.runProfileDaemon('port')
    expect(queryFirst.exitCode, queryFirst.stderr).toBe(0)
    expect(queryFirst.stdout).toBe(`port=${String(firstPort)}\n`)
    expect(queryFirst.stderr).toBe('')

    const started = requireStatusFields(await scene.runProfileDaemon('start'), {
      host: 'ready',
      manager: 'launchd',
      unit: reservation.unitName,
      'unit-state': 'running',
      compatibility: 'compatible',
    }, 'the managed start on the saved fixed port')
    expect(started.port, 'cold start must not gain the status-only port field').toBeUndefined()
    const firstStatus = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'launchd',
      unit: reservation.unitName,
      'unit-state': 'running',
      compatibility: 'compatible',
      port: String(firstPort),
    }, 'status after the managed fixed-port start')
    const firstPid = Number(started.pid)
    expect(firstStatus.pid).toBe(String(firstPid))
    const firstBirth = kernelBirth(firstPid)
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'managed-active',
      authenticatedHostReady: true,
      authenticatedHostPid: firstPid,
    })
    expect(plistSnapshot(reservation.unitPath).bytes.equals(definition.bytes),
      'starting the managed Host rewrote its launchd definition').toBe(true)

    const setSecond = await scene.runProfileDaemon('port', { port: secondPort })
    expect(setSecond.exitCode, setSecond.stderr).toBe(0)
    expect(setSecond.stdout).toBe(`port=${String(secondPort)}\n`)
    const whileRunning = parseStatusFields((await scene.runProfileDaemon('status')).stdout)
    expect(whileRunning).toMatchObject({
      host: 'ready',
      manager: 'launchd',
      pid: String(firstPid),
      port: String(firstPort),
    })
    expect(plistSnapshot(reservation.unitPath).bytes.equals(definition.bytes)).toBe(true)

    const restarted = requireStatusFields(await scene.runProfileDaemon('restart'), {
      host: 'ready',
      manager: 'launchd',
      unit: reservation.unitName,
      'unit-state': 'running',
      compatibility: 'compatible',
    }, 'the managed restart adopting the saved fixed port')
    expect(restarted.port, 'restart must not gain the status-only port field').toBeUndefined()
    const secondStatus = requireStatusFields(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'launchd',
      unit: reservation.unitName,
      'unit-state': 'running',
      compatibility: 'compatible',
      port: String(secondPort),
    }, 'status after the managed fixed-port restart')
    const secondPid = Number(restarted.pid)
    expect(secondStatus.pid).toBe(String(secondPid))
    expect(secondPid).not.toBe(firstPid)
    const secondBirth = kernelBirth(secondPid)
    await waitForKernelTerminal(firstPid, firstBirth, 'the managed Host replaced by restart')
    expect((await scene.verifyManagedService()).observation).toMatchObject({
      state: 'managed-active',
      authenticatedHostReady: true,
      authenticatedHostPid: secondPid,
    })
    expect(plistSnapshot(reservation.unitPath).bytes.equals(definition.bytes),
      'restarting the managed Host rewrote its launchd definition').toBe(true)
    expect((await scene.runProfileDaemon('port')).stdout).toBe(`port=${String(secondPort)}\n`)

    const stopped = requireStatusFields(await scene.runProfileDaemon('stop'), {
      host: 'stopped',
      manager: 'unmanaged',
      unit: reservation.unitName,
      'unit-state': 'not-found',
    }, 'the managed fixed-port Host stop')
    await waitForKernelTerminal(secondPid, secondBirth, 'the managed fixed-port Host after stop')
    expect(stopped.port).toBeUndefined()
    expect(existsSync(reservation.unitPath)).toBe(true)
    expect(plistSnapshot(reservation.unitPath).bytes.equals(definition.bytes),
      'stopping the managed Host rewrote its launchd definition').toBe(true)

    const uninstalled = requireStatusFields(await scene.runProfileDaemon('uninstall'), {
      profile: 'pi-tui',
      unit: 'none',
    }, 'the managed fixed-port Host uninstall')
    expect(uninstalled.port).toBeUndefined()
    assertPathAbsent(reservation.unitPath)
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
        throw new AggregateError([primary, ...cleanupErrors], 'the launchd port case failed and Scene cleanup also failed')
      }
      throw cleanupErrors.length === 1 ? cleanupErrors[0] : new AggregateError(cleanupErrors, 'the launchd port Scene cleanup failed')
    }
  }
})
