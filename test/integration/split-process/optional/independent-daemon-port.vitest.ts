/**
 * Split-process optional anchor: independent daemon Host port policy.
 *
 * Companion to `independent-daemon-control.vitest.ts` (lifecycle and held-work
 * interruption). Proves next-start-only fixed port persistence, restart
 * adoption, occupied-port failure/recovery, advanced webserver override
 * authority, and the opt-in shared default port (3081) qualification.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer, type AddressInfo, type Server } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type IndependentDaemonHostFacts,
  type IndependentDaemonResult,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'

function statusFields(stdout: string): Record<string, string> {
  const fields: Record<string, string> = {}
  for (const line of stdout.split('\n')) {
    const at = line.indexOf('=')
    if (at <= 0) continue
    const key = line.slice(0, at)
    if (key.includes(' ')) continue
    fields[key] = line.slice(at + 1)
  }
  return fields
}

function hostLogPath(scene: SplitProcessScene): string {
  return join(scene.scopeDir, 'host.log')
}

async function waitForHostLog(scene: SplitProcessScene, marker: string, label: string, timeoutMs = 60_000): Promise<void> {
  const path = hostLogPath(scene)
  const started = Date.now()
  for (;;) {
    if (existsSync(path) && readFileSync(path, 'utf8').includes(marker)) return
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: ${marker} did not appear within ${String(timeoutMs)}ms`)
    await sleep(50)
  }
}

function requireHost(result: IndependentDaemonResult, label: string): IndependentDaemonHostFacts {
  expect(result.host, `${label}: no Host identity was returned`).not.toBeNull()
  return result.host!
}

async function disposeScene(scene: SplitProcessScene, primary: unknown): Promise<void> {
  try {
    await scene.dispose()
  } catch (cleanupError) {
    if (primary !== undefined) {
      throw new AggregateError([primary, cleanupError], 'independent daemon port case failed and Scene cleanup also failed')
    }
    throw cleanupError
  }
}

async function listenLoopback(port: number): Promise<Server> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  })
  return server
}

async function closeLoopback(server: Server): Promise<void> {
  if (!server.listening) return
  await new Promise<void>((resolve, reject) => {
    server.close(error => error === undefined ? resolve() : reject(error))
  })
}

async function freeLoopbackPort(): Promise<number> {
  const server = await listenLoopback(0)
  const port = (server.address() as AddressInfo).port
  await closeLoopback(server)
  return port
}

function hostPort(host: IndependentDaemonHostFacts): number {
  expect(host.origin, 'authenticated Host has no origin').toBeTypeOf('string')
  return Number(new URL(host.origin!).port)
}

async function httpProbe(port: number): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const request = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/',
      method: 'GET',
      timeout: 5_000,
    }, response => {
      response.resume()
      response.once('end', () => resolve(response.statusCode ?? 0))
    })
    request.once('error', reject)
    request.once('timeout', () => { request.destroy(new Error(`HTTP probe on 127.0.0.1:${String(port)} timed out`)) })
    request.end()
  })
}

// 3081 is a shared OS resource. This qualification is opt-in so ordinary
// parallel optional runs stay on dynamic ports; run it in a dedicated
// single-worker invocation with SPLIT_VITEST_DEFAULT_PORT_QUALIFICATION=1.
test.skipIf(process.env.SPLIT_VITEST_DEFAULT_PORT_QUALIFICATION !== '1')(
  'default Host port prefers 3081, falls back while a real blocker holds it, and retries after release',
  async () => {
    const scene = await createSplitProcessScene({ independentDaemon: 'plain', portPolicy: 'auto' })
    let blocker: Server | undefined
    let primary: unknown
    try {
      // The default is a shared OS resource: prove this isolated scene owns it
      // before claiming the no-conflict branch.
      let probe: Server
      try {
        probe = await listenLoopback(3081)
      } catch (error) {
        throw new Error(`isolated default-port qualification requires 3081 to be free: ${String(error)}`)
      }
      await closeLoopback(probe)

      const first = await scene.runIndependentDaemon('start')
      expect(first.exit).toEqual({ code: 0, signal: null })
      const firstHost = requireHost(first, 'default start')
      expect(hostPort(firstHost)).toBe(3081)
      const firstStatus = await scene.runIndependentDaemon('status')
      expect(firstStatus.exit).toEqual({ code: 0, signal: null })
      expect(statusFields(firstStatus.stdout)).toMatchObject({ host: 'ready', port: '3081' })
      expect(firstStatus.stdout.trimEnd().split('\n').at(-1)).toBe('port=3081')
      expect(first.scope.service, 'the public port start installed a manager definition').toBe('absent')

      const stoppedFirst = await scene.runIndependentDaemon('stop')
      expect(stoppedFirst.exit).toEqual({ code: 0, signal: null })
      blocker = await listenLoopback(3081)

      const fallback = await scene.runIndependentDaemon('start')
      expect(fallback.exit).toEqual({ code: 0, signal: null })
      const fallbackHost = requireHost(fallback, 'occupied-default fallback start')
      const fallbackPort = hostPort(fallbackHost)
      expect(fallbackPort).toBeGreaterThan(0)
      expect(fallbackPort).not.toBe(3081)
      await waitForHostLog(
        scene,
        'preferred Host port 3081 is unavailable; requesting an OS-assigned port',
        'the auto fallback Host log',
      )
      const fallbackStatus = await scene.runIndependentDaemon('status')
      expect(fallbackStatus.exit).toEqual({ code: 0, signal: null })
      expect(statusFields(fallbackStatus.stdout)).toMatchObject({
        host: 'ready',
        port: String(fallbackPort),
      })
      expect(blocker.listening, 'the test-owned 3081 blocker was replaced or closed').toBe(true)
      expect((blocker.address() as AddressInfo).port).toBe(3081)

      const stoppedFallback = await scene.runIndependentDaemon('stop')
      expect(stoppedFallback.exit).toEqual({ code: 0, signal: null })
      await closeLoopback(blocker)
      blocker = undefined

      const retry = await scene.runIndependentDaemon('start')
      expect(retry.exit).toEqual({ code: 0, signal: null })
      expect(hostPort(requireHost(retry, 'post-release default retry'))).toBe(3081)
      const retryStatus = await scene.runIndependentDaemon('status')
      expect(statusFields(retryStatus.stdout).port).toBe('3081')
      const stoppedRetry = await scene.runIndependentDaemon('stop')
      expect(stoppedRetry.exit).toEqual({ code: 0, signal: null })
    } catch (error) {
      primary = error
      throw error
    } finally {
      if (blocker !== undefined) await closeLoopback(blocker).catch(() => undefined)
      await disposeScene(scene, primary)
    }
  },
)

test('public CLI port policy is next-start only, adopts on restart, and recovers from an occupied fixed port', async () => {
  const scene = await createSplitProcessScene({ independentDaemon: 'plain', portPolicy: 'auto' })
  let blocker: Server | undefined
  let primary: unknown
  try {
    const firstPort = await freeLoopbackPort()
    let secondPort = await freeLoopbackPort()
    while (secondPort === firstPort) secondPort = await freeLoopbackPort()

    const initialQuery = await scene.runIndependentDaemon('port')
    expect(initialQuery.exit).toEqual({ code: 0, signal: null })
    expect(initialQuery.stdout).toBe('port=auto\n')

    const setFirst = await scene.runIndependentDaemon('port', { port: firstPort })
    expect(setFirst.exit).toEqual({ code: 0, signal: null })
    expect(setFirst.stdout).toBe(`port=${String(firstPort)}\n`)
    expect(setFirst.scope.service, 'saving a port installed a manager definition').toBe('absent')
    expect((await scene.runIndependentDaemon('port')).stdout).toBe(`port=${String(firstPort)}\n`)

    const started = await scene.runIndependentDaemon('start')
    expect(started.exit).toEqual({ code: 0, signal: null })
    const firstHost = requireHost(started, 'fixed-port start')
    expect(hostPort(firstHost)).toBe(firstPort)
    expect((await scene.runIndependentDaemon('status')).stdout).toMatch(new RegExp(`^port=${String(firstPort)}$`, 'mu'))

    const setSecond = await scene.runIndependentDaemon('port', { port: secondPort })
    expect(setSecond.exit).toEqual({ code: 0, signal: null })
    expect(setSecond.stdout).toBe(`port=${String(secondPort)}\n`)
    const whileRunning = await scene.runIndependentDaemon('status')
    expect(whileRunning.exit).toEqual({ code: 0, signal: null })
    const whileRunningFields = statusFields(whileRunning.stdout)
    expect(whileRunningFields).toMatchObject({
      host: 'ready',
      pid: String(firstHost.pid),
      instance: String(firstHost.instanceId).slice(0, 8),
      port: String(firstPort),
    })
    expect(whileRunningFields.port, 'saving a policy migrated the running listener').not.toBe(String(secondPort))
    const oldListenerStatus = await httpProbe(firstPort)
    expect(oldListenerStatus).toBeGreaterThanOrEqual(200)
    expect(oldListenerStatus).toBeLessThan(500)

    const warm = await scene.runIndependentDaemon('start')
    expect(warm.exit).toEqual({ code: 0, signal: null })
    expect(warm.stdout.split('\n').slice(0, -1)).toEqual([
      'profile=pi-tui',
      'host=ready',
      'compatibility=compatible',
      `pid=${String(firstHost.pid)}`,
      `instance=${String(firstHost.instanceId).slice(0, 8)}`,
    ])
    expect(hostPort(requireHost(warm, 'warm start after policy change'))).toBe(firstPort)

    const restarted = await scene.runIndependentDaemon('restart')
    expect(restarted.exit).toEqual({ code: 0, signal: null })
    const secondHost = requireHost(restarted, 'restart onto the saved port')
    expect(secondHost.instanceId).not.toBe(firstHost.instanceId)
    expect(hostPort(secondHost)).toBe(secondPort)
    const afterRestart = await scene.runIndependentDaemon('status')
    expect(statusFields(afterRestart.stdout)).toMatchObject({
      host: 'ready',
      port: String(secondPort),
    })
    expect(afterRestart.stdout.trimEnd().split('\n').at(-1)).toBe(`port=${String(secondPort)}`)
    const newListenerStatus = await httpProbe(secondPort)
    expect(newListenerStatus).toBeGreaterThanOrEqual(200)
    expect(newListenerStatus).toBeLessThan(500)
    const oldPortProbe = await listenLoopback(firstPort)
    await closeLoopback(oldPortProbe)

    const stoppedSecond = await scene.runIndependentDaemon('stop')
    expect(stoppedSecond.exit).toEqual({ code: 0, signal: null })
    blocker = await listenLoopback(secondPort)

    const refused = await scene.runIndependentDaemon('start')
    expect(refused.exit.signal).toBeNull()
    expect(refused.exit.code, 'a fixed occupied port must fail, not fall back').not.toBe(0)
    expect(refused.host, 'the failed fixed-port attempt published a Host').toBeNull()
    expect(refused.stdout).toBe('')
    expect(refused.stderr).toMatch(/TRANSITION_UNCERTAIN|MANAGER_OR_OS_FAILURE/u)
    expect(refused.stderr).toContain('daemon status')
    expect(refused.stderr).toContain('daemon logs')
    expect(refused.stderr).toContain('daemon port auto')
    expect(refused.scope.liveHosts).toEqual([])
    expect(refused.scope.registry).toBe('absent')
    await waitForHostLog(
      scene,
      `Host webserver bind failed (EADDRINUSE; requested port ${String(secondPort)})`,
      'the fixed-port bind diagnostic',
    )
    const failedLogs = await scene.runIndependentDaemon('logs', { lines: 100 })
    expect(failedLogs.exit).toEqual({ code: 0, signal: null })
    expect(failedLogs.stdout).toContain('EADDRINUSE')
    expect(failedLogs.stdout).toContain(`requested port ${String(secondPort)}`)
    expect(failedLogs.stdout).toContain('daemon port auto')
    expect(blocker.listening, 'the fixed-port blocker was replaced or closed').toBe(true)

    const setZero = await scene.runIndependentDaemon('port', { port: 0 })
    expect(setZero.exit).toEqual({ code: 0, signal: null })
    expect(setZero.stdout).toBe('port=0\n')
    const recovered = await scene.runIndependentDaemon('start')
    expect(recovered.exit).toEqual({ code: 0, signal: null })
    const recoveredHost = requireHost(recovered, 'OS-assigned recovery start')
    const recoveredPort = hostPort(recoveredHost)
    expect(recoveredPort).toBeGreaterThan(0)
    expect(recoveredPort).not.toBe(secondPort)
    expect(blocker.listening).toBe(true)
    const recoveredStatus = await scene.runIndependentDaemon('status')
    expect(statusFields(recoveredStatus.stdout)).toMatchObject({
      host: 'ready',
      port: String(recoveredPort),
    })
    const stoppedRecovered = await scene.runIndependentDaemon('stop')
    expect(stoppedRecovered.exit).toEqual({ code: 0, signal: null })

    const setAuto = await scene.runIndependentDaemon('port', { port: 'auto' })
    expect(setAuto.exit).toEqual({ code: 0, signal: null })
    expect(setAuto.stdout).toBe('port=auto\n')
    const autoRecovered = await scene.runIndependentDaemon('start')
    expect(autoRecovered.exit).toEqual({ code: 0, signal: null })
    const autoHost = requireHost(autoRecovered, 'auto recovery start')
    expect(hostPort(autoHost)).not.toBe(secondPort)
    expect(blocker.listening).toBe(true)
    const stoppedAuto = await scene.runIndependentDaemon('stop')
    expect(stoppedAuto.exit).toEqual({ code: 0, signal: null })
  } catch (error) {
    primary = error
    throw error
  } finally {
    if (blocker !== undefined) await closeLoopback(blocker).catch(() => undefined)
    await disposeScene(scene, primary)
  }
})

test('an existing advanced webserver config remains authoritative for the real Host and port CLI', async () => {
  const scene = await createSplitProcessScene({ independentDaemon: 'plain' })
  let primary: unknown
  try {
    const advancedPort = await freeLoopbackPort()
    const profilePatch = join(scene.installation.profileDir, 'cordis.patch.yml')
    writeFileSync(profilePatch, [
      '- id: webserver',
      '  config:',
      '    host: 127.0.0.1',
      `    port: ${String(advancedPort)}`,
      '',
    ].join('\n'))
    const before = readFileSync(profilePatch)
    const query = await scene.runIndependentDaemon('port')
    expect(query.exit).toEqual({ code: 0, signal: null })
    expect(query.stdout).toBe('port=overridden\nport-source=webserver\n')

    const refused = await scene.runIndependentDaemon('port', { port: 8080 })
    expect(refused.exit.code).not.toBe(0)
    expect(refused.exit.signal).toBeNull()
    expect(refused.stdout).toBe('')
    expect(refused.stderr).toMatch(/advanced webserver configuration/u)
    expect(readFileSync(profilePatch).equals(before), 'the refused save rewrote the advanced config').toBe(true)

    const started = await scene.runIndependentDaemon('start')
    expect(started.exit).toEqual({ code: 0, signal: null })
    const host = requireHost(started, 'advanced webserver start')
    expect(hostPort(host)).toBe(advancedPort)
    const status = await scene.runIndependentDaemon('status')
    expect(statusFields(status.stdout)).toMatchObject({
      host: 'ready',
      port: String(advancedPort),
    })
    const stopped = await scene.runIndependentDaemon('stop')
    expect(stopped.exit).toEqual({ code: 0, signal: null })
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary)
  }
})
