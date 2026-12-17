/**
 * Split-process optional anchor: the independent daemon management contract.
 *
 * Two real public `dsh --profile pi-tui daemon ...` children run against one
 * immutable packed candidate. There is no PTY, no Browser and no service
 * manager: the cold/restart producer is the real CLI itself and the Supervisor
 * captures its direct detached Host child while the parent is alive. The
 * held-work case reuses the delivered legacy workload fixture as ordinary
 * profile configuration, so the managed-interruption evidence is real Host
 * work rather than an injected production hook.
 *
 * Evidence level: real installed packed CLI and Host processes, the real
 * authenticated Host identity, the real profile scope/seat and the real
 * durable Session log.
 */

import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer, type AddressInfo, type Server } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import { readWorkProof, waitForWorkProofEvent } from '../../../support/split-work-proof.ts'
import {
  createSplitProcessScene,
  type IndependentDaemonHostFacts,
  type IndependentDaemonResult,
  type IndependentDaemonSceneFacts,
  type IndependentDaemonScopeFacts,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'

const STATUS_STOPPED = {
  host: 'stopped',
  manager: 'unmanaged',
  'user-manager': 'not-checked',
  unit: 'none',
  'unit-state': 'not-found',
  compatibility: 'none',
} as const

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

/**
 * The management command's own startup must not report a Direct-only row
 * pending on tuiStartup. The stable diagnostic is the warning text itself;
 * this is not a historical row roster, and real Host/manager diagnostics stay
 * allowed.
 */
function assertNoManagementEntryPendingWarnings(
  result: Pick<IndependentDaemonResult, 'stdout' | 'stderr'>,
  label: string,
): void {
  for (const line of `${result.stdout}\n${result.stderr}`.split('\n')) {
    if (!line.includes('pending (waiting for') || !line.includes('tuiStartup')) continue
    throw new Error(`${label}: a Direct-only row stayed pending on tuiStartup: ${line.trim()}`)
  }
}

function expectReadOnlyScope(
  result: { truncated?: boolean; scope: IndependentDaemonScopeFacts },
  label: string,
): void {
  expect(result.scope.registry, `${label}: registry material`).toBe('absent')
  expect(result.scope.launch, `${label}: launch material`).toBe('absent')
  expect(result.scope.service, `${label}: service definition`).toBe('absent')
  expect(result.scope.liveHosts, `${label}: live Host`).toEqual([])
  expect(result.scope.liveClients, `${label}: live surface Client`).toEqual([])
  expect(result.scope.hostSeatHeld, `${label}: Host seat`).toBe(false)
  expect(result.scope.adminSeatHeld, `${label}: admin seat`).toBe(false)
  if (process.platform === 'darwin') {
    expect(result.scope.accountScopeDir, `${label}: Darwin account scope directory`).toBe('absent')
  }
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

function requireHeldWorkFacts(scene: SplitProcessScene): IndependentDaemonSceneFacts {
  expect(scene.independentDaemon, 'the Scene did not record its independentDaemon opt-in').toBeDefined()
  expect(scene.independentDaemon!.mode).toBe('held-work')
  expect(scene.independentDaemon!.proofPath, 'the held-work proof path').toBeTypeOf('string')
  expect(scene.independentDaemon!.markerPath, 'the held-work marker path').toBeTypeOf('string')
  expect(scene.independentDaemon!.sessionId, 'the held-work Session id').toBeTypeOf('string')
  return scene.independentDaemon!
}

async function disposeScene(scene: SplitProcessScene, primary: unknown): Promise<void> {
  try {
    await scene.dispose()
  } catch (cleanupError) {
    if (primary !== undefined) {
      throw new AggregateError([primary, cleanupError], 'independent daemon case failed and Scene cleanup also failed')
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

test('controls an independent Host through the installed daemon CLI without a service definition', async () => {
  const scene = await createSplitProcessScene({ independentDaemon: 'plain' })
  let primary: unknown
  try {
    expect(await scene.sessionIds(), 'a fresh Scene owns no Session').toEqual([])
    expect(existsSync(scene.scopeDir), 'a fresh Scene owns no profile run scope').toBe(false)

    // Real no-definition status is a pure read and ignores the TUI backend
    // override, including the illegal wire-local value. Neither retained form
    // may create a scope, a seat, a Host or a Client.
    for (const backend of ['omitted', 'wire-local'] as const) {
      const status = await scene.runIndependentDaemon('status', { backend })
      expect(status.exit, `status with backend=${backend}`).toEqual({ code: 0, signal: null })
      assertNoManagementEntryPendingWarnings(status, `status with backend=${backend}`)
      expectReadOnlyScope(status, `status with backend=${backend}`)
      expect(statusFields(status.stdout), `status with backend=${backend}`).toMatchObject(STATUS_STOPPED)
      expect(existsSync(scene.scopeDir), `status with backend=${backend} created a run scope`).toBe(false)
    }
    expect(await scene.sessionIds(), 'read-only status created a Session').toEqual([])

    const emptyLogs = await scene.runIndependentDaemon('logs', { lines: 20 })
    expect(emptyLogs.exit).toEqual({ code: 4, signal: null })
    expectReadOnlyScope(emptyLogs, 'empty logs')
    assertNoManagementEntryPendingWarnings(emptyLogs, 'empty logs')
    expect(emptyLogs.stderr).toContain('LOG_SOURCE_UNAVAILABLE')
    expect(emptyLogs.stdout, 'an empty log read must not fabricate a section').toBe('')
    expect(existsSync(scene.scopeDir), 'read-only logs created a run scope').toBe(false)

    // The launcher row negative is a real profile patch transaction: the
    // restored bytes leave the ordinary management graph again.
    const refused = await scene.runBootstrapCli('daemon-launcher-missing')
    expect(refused.exit.code, 'a missing daemon launcher row must fail nonzero').not.toBe(0)
    expect(refused.exit.signal).toBeNull()
    expect(refused.markers.launcherRowMissing, 'the stable control-not-mounted reason').toBe(true)
    expect(refused.profilePatchRestored, 'the private profile patch was not restored').toBe(true)
    expect(refused.scope, 'the launcher-missing negative returned no real read-only scope facts').toBeDefined()
    expectReadOnlyScope({ scope: refused.scope! }, 'launcher-missing negative')
    expect(await scene.sessionIds(), 'the launcher-missing negative created a Session').toEqual([])
    const restoredStatus = await scene.runIndependentDaemon('status')
    expect(restoredStatus.exit).toEqual({ code: 0, signal: null })
    assertNoManagementEntryPendingWarnings(restoredStatus, 'restored status')
    expectReadOnlyScope(restoredStatus, 'restored status')
    expect(statusFields(restoredStatus.stdout)).toMatchObject(STATUS_STOPPED)

    // Cold start through the real CLI; its direct detached Host child is
    // captured and authenticated during this same producer transaction.
    const cold = await scene.runIndependentDaemon('start')
    expect(cold.exit).toEqual({ code: 0, signal: null })
    assertNoManagementEntryPendingWarnings(cold, 'cold start')
    const coldHost = requireHost(cold, 'cold start')
    const coldFields = statusFields(cold.stdout)
    expect(coldFields).toMatchObject({
      host: 'ready',
      manager: 'process',
      'user-manager': 'not-checked',
      unit: 'none',
      compatibility: 'compatible',
    })
    expect(coldFields.pid).toBe(String(coldHost.pid))
    expect(coldFields.instance).toBe(String(coldHost.instanceId).slice(0, 8))
    expect(coldHost.published).toBe(true)
    expect(coldHost.winner).toBe(true)
    expect(coldHost.authenticatedAt, 'the cold Host was never officially authenticated').toBeTypeOf('string')
    expect(coldHost.buildId).toBe(scene.scope.buildId)
    expect(cold.scope.service, 'the cold start installed a service definition').toBe('absent')
    expect(cold.scope.liveHosts, 'the cold start did not leave exactly one live Host').toEqual([
      { pid: coldHost.pid, birth: coldHost.birth },
    ])
    expect(await scene.sessionIds(), 'the independent CLI created a business Session').toEqual([])

    const ready = await scene.runIndependentDaemon('status')
    expect(ready.exit).toEqual({ code: 0, signal: null })
    assertNoManagementEntryPendingWarnings(ready, 'ready status')
    const readyFields = statusFields(ready.stdout)
    expect(readyFields).toMatchObject({ host: 'ready', manager: 'process', compatibility: 'compatible' })
    expect(readyFields.pid).toBe(String(coldHost.pid))
    expect(readyFields.instance).toBe(String(coldHost.instanceId).slice(0, 8))

    // A warm start reuses the same authenticated instance and prints exactly the
    // five newline-terminated Host-only lines; it starts no new Host.
    const warm = await scene.runIndependentDaemon('start')
    expect(warm.exit).toEqual({ code: 0, signal: null })
    assertNoManagementEntryPendingWarnings(warm, 'warm start')
    expect(warm.stderr).toBe('')
    const warmLines = warm.stdout.split('\n')
    expect(warmLines.at(-1)).toBe('')
    expect(warmLines.slice(0, -1)).toEqual([
      'profile=pi-tui',
      'host=ready',
      'compatibility=compatible',
      `pid=${String(coldHost.pid)}`,
      `instance=${String(coldHost.instanceId).slice(0, 8)}`,
    ])
    expect(requireHost(warm, 'warm start').pid).toBe(coldHost.pid)
    expect(warm.scope.liveHosts, 'a warm start started a second Host').toEqual([
      { pid: coldHost.pid, birth: coldHost.birth },
    ])

    // The private host.log is 0600 and the real logs command reads it as one
    // fixed historical source; the default production stream carries no
    // qualification JSON or credentials.
    await waitForHostLog(scene, 'dsh-pi-tui host: ready', 'the default Host ready line')
    const logPath = hostLogPath(scene)
    expect(statSync(logPath).mode & 0o777, 'the private host.log mode').toBe(0o600)
    const logs = await scene.runIndependentDaemon('logs', { lines: 20 })
    expect(logs.exit).toEqual({ code: 0, signal: null })
    assertNoManagementEntryPendingWarnings(logs, 'default logs')
    expect(logs.stdout).toContain('[dsh-pi-tui daemon: host.log]')
    expect(logs.stdout).toContain('dsh-pi-tui host: ready')
    expect(logs.stdout).not.toMatch(/"m4a0"|ownerEntries|profile-booted|services/u)
    expect(logs.stdout).not.toMatch(/connectUrl=\S|token=\S/iu)

    // A no-definition uninstall is an idempotent success and never replaces or
    // stops the live independent Host.
    const uninstall = await scene.runIndependentDaemon('uninstall')
    expect(uninstall.exit).toEqual({ code: 0, signal: null })
    assertNoManagementEntryPendingWarnings(uninstall, 'uninstall')
    expect(statusFields(uninstall.stdout)).toMatchObject({
      host: 'unknown',
      manager: 'unmanaged',
      compatibility: 'unknown',
      unit: 'none',
      'unit-state': 'not-found',
    })
    expect(statusFields(uninstall.stdout).pid).toBeUndefined()
    expect(uninstall.scope.service, 'uninstall created a service definition').toBe('absent')
    const afterUninstallStatus = await scene.runIndependentDaemon('status')
    expect(afterUninstallStatus.exit).toEqual({ code: 0, signal: null })
    assertNoManagementEntryPendingWarnings(afterUninstallStatus, 'status after uninstall')
    expect(statusFields(afterUninstallStatus.stdout)).toMatchObject({
      host: 'ready',
      pid: String(coldHost.pid),
      instance: String(coldHost.instanceId).slice(0, 8),
    })

    // A real product stop proves the exact old kernel terminal, group, seat and
    // scope material, then a repeated stop is an idempotent success.
    const stop = await scene.runIndependentDaemon('stop')
    expect(stop.exit).toEqual({ code: 0, signal: null })
    assertNoManagementEntryPendingWarnings(stop, 'stop')
    expect(statusFields(stop.stdout)).toMatchObject({ host: 'stopped' })
    expect(stop.host?.reclaimed).toBe(true)
    expect(stop.host?.normalStop).toBe(true)
    expect(stop.scope.registry).toBe('absent')
    expect(stop.scope.launch).toBe('absent')
    expect(stop.scope.liveHosts).toEqual([])
    const repeatedStop = await scene.runIndependentDaemon('stop')
    expect(repeatedStop.exit).toEqual({ code: 0, signal: null })
    assertNoManagementEntryPendingWarnings(repeatedStop, 'repeated stop')
    expect(statusFields(repeatedStop.stdout)).toMatchObject({ host: 'stopped' })

    // Historical diagnostic content: only synthetic text is added. The real
    // logs command must tail it, strip terminal controls, redact credential and
    // URL-token material, and never rewrite the raw source bytes.
    const synthetic = [
      'old excluded sentinel OLD-EXCLUDED-MARKER',
      'tail filler one',
      'tail filler two',
      'Authorization: Bearer qualification-secret',
      'https://example.test/path?token=url-secret-token',
      'plain tail marker PLAIN-TAIL-MARKER',
      '\u001b[31mterminal-control-marker\u001b[0m',
      '',
    ].join('\n')
    appendFileSync(logPath, `\n${synthetic}`, { mode: 0o600 })
    const historicalBytes = readFileSync(logPath)
    const historicalLogs = await scene.runIndependentDaemon('logs', { lines: 4 })
    expect(historicalLogs.exit).toEqual({ code: 0, signal: null })
    expect(historicalLogs.stdout).not.toContain('OLD-EXCLUDED-MARKER')
    expect(historicalLogs.stdout).toContain('PLAIN-TAIL-MARKER')
    expect(historicalLogs.stdout).toMatch(/authorization=\[redacted\]/iu)
    expect(historicalLogs.stdout).toContain('[redacted-url]')
    expect(historicalLogs.stdout).not.toContain('qualification-secret')
    expect(historicalLogs.stdout).not.toContain('url-secret-token')
    expect(historicalLogs.stdout).not.toContain('\u001b[31m')
    expect(readFileSync(logPath).equals(historicalBytes), 'the log read rewrote the raw source').toBe(true)

    // A real cold start from stopped publishes a new generation. The separate
    // concurrency case owns the actual restart transition while a second
    // independent Profile is live; do not start another generation here.
    const restartedFromStopped = await scene.runIndependentDaemon('start')
    expect(restartedFromStopped.exit).toEqual({ code: 0, signal: null })
    assertNoManagementEntryPendingWarnings(restartedFromStopped, 'start from stopped')
    const generationA = requireHost(restartedFromStopped, 'start from stopped')
    expect(generationA.instanceId).not.toBe(coldHost.instanceId)
    expect(`${String(generationA.pid)}:${String(generationA.birth)}`)
      .not.toBe(`${String(coldHost.pid)}:${String(coldHost.birth)}`)

    const finalStop = await scene.runIndependentDaemon('stop')
    expect(finalStop.exit).toEqual({ code: 0, signal: null })
    assertNoManagementEntryPendingWarnings(finalStop, 'final stop')
    expect(statusFields(finalStop.stdout)).toMatchObject({ host: 'stopped' })
    expect(finalStop.scope.liveHosts).toEqual([])
    expect(finalStop.scope.registry).toBe('absent')
    expect(finalStop.scope.launch).toBe('absent')

    const finalLogs = await scene.runIndependentDaemon('logs', { lines: 20 })
    expect(finalLogs.exit).toEqual({ code: 0, signal: null })
    assertNoManagementEntryPendingWarnings(finalLogs, 'final logs')
    expect(finalLogs.stdout).toContain('PLAIN-TAIL-MARKER')
    expect(finalLogs.scope.service, 'a log read installed a service definition').toBe('absent')
    expect(finalLogs.scope.liveHosts, 'a log read started a Host').toEqual([])
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary)
  }
})

test('interrupts real held work through daemon stop without replaying it in the successor Host', async () => {
  const scene = await createSplitProcessScene({ independentDaemon: 'held-work' })
  let primary: unknown
  try {
    const facts = requireHeldWorkFacts(scene)
    const started = await scene.runIndependentDaemon('start')
    expect(started.exit).toEqual({ code: 0, signal: null })
    assertNoManagementEntryPendingWarnings(started, 'held-work start')
    const host = requireHost(started, 'held-work start')
    expect(host.authenticatedAt).toBeTypeOf('string')

    const turnStart = await waitForWorkProofEvent(facts.proofPath!, 'turn-start', 'the fixture in-flight turn')
    expect(turnStart.pid, 'the fixture turn did not run inside the authenticated Host').toBe(host.pid)
    const sessionCreated = await waitForWorkProofEvent(facts.proofPath!, 'session-created', 'the fixture Session')
    expect(sessionCreated.pid, 'the fixture Session did not run inside the authenticated Host').toBe(host.pid)
    const turnSubmitted = await waitForWorkProofEvent(facts.proofPath!, 'turn-submitted', 'the fixture submitted turn')
    expect(turnSubmitted.pid, 'the fixture turn was submitted outside the authenticated Host').toBe(host.pid)
    expect(turnSubmitted.sessionId).toBe(sessionCreated.sessionId)
    const sessionId = String(sessionCreated.sessionId)
    expect(sessionId, 'the fixture Session id is missing').not.toBe('')

    const user = await scene.waitForSessionEvent(
      sessionId, 0,
      event => event.type === 'user/message'
        && (event.data as Record<string, any>)?.source?.kind === 'user',
      'the in-flight durable user message',
    )
    const userSeq = (user as Record<string, any>).seq
    expect(userSeq, 'the durable user message sequence').toBeTypeOf('number')
    const turn = (scene.sessionEvents(sessionId) ?? [])
      .filter(event => event.type === 'turn/start'
        && typeof (event as Record<string, any>).seq === 'number'
        && (event as Record<string, any>).seq < userSeq)
      .at(-1)
    expect(turn, 'the durable user message has no enclosing turn/start').toBeDefined()
    const eventsBeforeStop = scene.sessionEvents(sessionId) ?? []
    expect(eventsBeforeStop.some(event => event.type === 'assistant/message'),
      'the held turn already produced an assistant final message').toBe(false)

    const stopped = await scene.runIndependentDaemon('stop')
    expect(stopped.exit).toEqual({ code: 0, signal: null })
    assertNoManagementEntryPendingWarnings(stopped, 'held-work stop')
    expect(statusFields(stopped.stdout)).toMatchObject({ host: 'stopped' })
    expect(stopped.host?.reclaimed).toBe(true)
    expect(stopped.host?.normalStop).toBe(true)
    expect(stopped.scope.registry).toBe('absent')
    expect(stopped.scope.launch).toBe('absent')
    expect(stopped.scope.liveHosts).toEqual([])

    const turnAborted = await waitForWorkProofEvent(facts.proofPath!, 'turn-aborted', 'the Host-observed turn abort')
    expect(turnAborted.pid, 'the aborted turn did not belong to the stopped Host').toBe(host.pid)
    const eventsAfterStop = scene.sessionEvents(sessionId) ?? []
    const userMessages = eventsAfterStop.filter(event => event.type === 'user/message'
      && (event.data as Record<string, any>)?.source?.kind === 'user')
    expect(userMessages, 'the interrupted turn must keep exactly one durable user message').toHaveLength(1)
    expect(eventsAfterStop.some(event => event.type === 'assistant/message'),
      'the interrupted turn settled into an assistant message').toBe(false)

    expect(existsSync(facts.markerPath!), 'the fixture one-shot marker disappeared').toBe(true)
    const successor = await scene.runIndependentDaemon('start')
    expect(successor.exit).toEqual({ code: 0, signal: null })
    const successorHost = requireHost(successor, 'successor start')
    expect(successorHost.instanceId).not.toBe(host.instanceId)
    expect(`${String(successorHost.pid)}:${String(successorHost.birth)}`)
      .not.toBe(`${String(host.pid)}:${String(host.birth)}`)
    expect(successorHost.authenticatedAt).toBeTypeOf('string')

    const successorStatus = await scene.runIndependentDaemon('status')
    expect(successorStatus.exit).toEqual({ code: 0, signal: null })
    assertNoManagementEntryPendingWarnings(successorStatus, 'successor status')
    expect(statusFields(successorStatus.stdout)).toMatchObject({
      host: 'ready',
      pid: String(successorHost.pid),
      instance: String(successorHost.instanceId).slice(0, 8),
    })

    const finalStop = await scene.runIndependentDaemon('stop')
    expect(finalStop.exit).toEqual({ code: 0, signal: null })
    assertNoManagementEntryPendingWarnings(finalStop, 'successor final stop')
    expect(statusFields(finalStop.stdout)).toMatchObject({ host: 'stopped' })
    expect(finalStop.scope.liveHosts).toEqual([])

    // The successor has reached its settled terminal cut. The proof file is
    // complete; every row is validated, and the exact durable Session must show
    // one submission/abort with no replay or fabricated completion.
    const settledProof = readWorkProof(facts.proofPath!, 'held-work settled proof')
    expect(settledProof.filter(event => event.kind === 'session-created')).toHaveLength(1)
    expect(settledProof.filter(event => event.kind === 'turn-submitted')).toHaveLength(1)
    expect(settledProof.filter(event => event.kind === 'turn-start')).toHaveLength(1)
    expect(settledProof.filter(event => event.kind === 'turn-aborted')).toHaveLength(1)
    expect(settledProof.every(event => event.pid === host.pid),
      'a settled proof row belongs to a process other than the interrupted Host').toBe(true)
    const eventsAfterSuccessor = scene.sessionEvents(sessionId) ?? []
    expect(eventsAfterSuccessor.filter(event => event.type === 'user/message'
      && (event.data as Record<string, any>)?.source?.kind === 'user'),
    'the successor Host submitted a duplicate user message').toHaveLength(1)
    expect(eventsAfterSuccessor.some(event => event.type === 'assistant/message'),
      'the successor Host fabricated a successful completion').toBe(false)
    expect(eventsAfterSuccessor.some(event => event.type === 'turn/end'
      && (event.data as Record<string, any>)?.reason?.kind === 'completed'),
    'the successor Host fabricated a completed turn').toBe(false)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary)
  }
})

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
