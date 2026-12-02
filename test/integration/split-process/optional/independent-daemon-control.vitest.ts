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

import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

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
 * The legacy management-path warning gate: a Direct-only supervisor row that
 * stays pending on tuiStartup is a real diagnostic, not normal Host output.
 * Real Host/manager warnings remain allowed.
 */
const DIRECT_ONLY_SUPERVISOR_IDS = [
  'pi-tui-extension-host', 'pi-tui-builtins', 'pi-tui-performance-host', 'workspace-files', 'tui-app',
  'workspace-controller', 'directory-picker', 'pi-tui-schedule',
  'pi-tui-direct-connection', 'pi-tui-direct-file-upload', 'pi-tui-direct-session-controller',
]

function expectCompleteCapture(result: { truncated?: boolean }, label: string): void {
  expect(result.truncated, `${label}: bounded stdout/stderr capture was truncated`).not.toBe(true)
}

function assertNoDirectOnlyPendingWarnings(
  result: Pick<IndependentDaemonResult, 'stdout' | 'stderr'>,
  label: string,
): void {
  for (const line of `${result.stdout}\n${result.stderr}`.split('\n')) {
    if (!line.includes('pending (waiting for')) continue
    const id = DIRECT_ONLY_SUPERVISOR_IDS.find(candidate => line.trim().startsWith(candidate)
      || line.includes(`${candidate} (`))
    expect(id, `${label}: ${id} stayed pending in the daemon supervisor: ${line.trim()}`).toBeUndefined()
  }
}

function expectReadOnlyScope(
  result: { truncated?: boolean; scope: IndependentDaemonScopeFacts },
  label: string,
): void {
  expectCompleteCapture(result, label)
  expect(result.scope.registry, `${label}: registry material`).toBe('absent')
  expect(result.scope.launch, `${label}: launch material`).toBe('absent')
  expect(result.scope.service, `${label}: service definition`).toBe('absent')
  expect(result.scope.liveHosts, `${label}: live Host`).toEqual([])
  expect(result.scope.hostSeatHeld, `${label}: Host seat`).toBe(false)
  expect(result.scope.clientSeatHeld, `${label}: qualification Client seat`).toBe(false)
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

/**
 * Read the append-only proof file. A live read may see one incomplete final
 * row (the writer appends one JSON line at a time); a settled read must not.
 * Every complete row is validated, never silently discarded.
 */
function proofEvents(
  path: string,
  label: string,
  options: { allowIncompleteTail?: boolean } = {},
): Array<Record<string, any>> {
  if (!existsSync(path)) return []
  const rows = readFileSync(path, 'utf8').split('\n')
  const trailing = rows.pop() ?? ''
  const events: Array<Record<string, any>> = []
  for (const [index, line] of rows.entries()) {
    if (line === '') continue
    try {
      events.push(JSON.parse(line) as Record<string, any>)
    } catch {
      throw new Error(`${label}: malformed complete proof row ${String(index + 1)}: ${line.slice(0, 200)}`)
    }
  }
  if (trailing !== '') {
    try {
      events.push(JSON.parse(trailing) as Record<string, any>)
    } catch {
      if (options.allowIncompleteTail !== true) {
        throw new Error(`${label}: incomplete final proof row`)
      }
    }
  }
  return events
}

async function waitForProofEvent(
  path: string,
  kind: string,
  label: string,
  timeoutMs = 120_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const events = proofEvents(path, `${label} live proof`, { allowIncompleteTail: true })
    const event = events.find(candidate => candidate.kind === kind)
    if (event !== undefined) return event
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no ${kind} proof event appeared within ${String(timeoutMs)}ms (${JSON.stringify(events.map(candidate => candidate.kind))})`)
    }
    await sleep(100)
  }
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

test('controls an independent Host through the installed daemon CLI without a service definition', async () => {
  const scene = await createSplitProcessScene({ independentDaemon: 'plain' })
  let primary: unknown
  try {
    expect(await scene.sessionIds(), 'a fresh Scene owns no Session').toEqual([])
    expect(existsSync(scene.scopeDir), 'a fresh Scene owns no profile run scope').toBe(false)

    // Real no-definition status is a pure read and ignores the TUI backend
    // override, including the illegal wire-local value. None of the four forms
    // may create a scope, a seat, a Host or a Client.
    for (const backend of ['omitted', 'direct', 'daemon', 'wire-local'] as const) {
      const status = await scene.runIndependentDaemon('status', { backend })
      expect(status.exit, `status with backend=${backend}`).toEqual({ code: 0, signal: null })
      expectCompleteCapture(status, `status with backend=${backend}`)
      assertNoDirectOnlyPendingWarnings(status, `status with backend=${backend}`)
      expectReadOnlyScope(status, `status with backend=${backend}`)
      expect(statusFields(status.stdout), `status with backend=${backend}`).toMatchObject(STATUS_STOPPED)
      expect(existsSync(scene.scopeDir), `status with backend=${backend} created a run scope`).toBe(false)
    }
    expect(await scene.sessionIds(), 'read-only status created a Session').toEqual([])

    const emptyLogs = await scene.runIndependentDaemon('logs', { lines: 20 })
    expect(emptyLogs.exit).toEqual({ code: 4, signal: null })
    expectCompleteCapture(emptyLogs, 'empty logs')
    expectReadOnlyScope(emptyLogs, 'empty logs')
    assertNoDirectOnlyPendingWarnings(emptyLogs, 'empty logs')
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
    expectCompleteCapture(restoredStatus, 'restored status')
    assertNoDirectOnlyPendingWarnings(restoredStatus, 'restored status')
    expectReadOnlyScope(restoredStatus, 'restored status')
    expect(statusFields(restoredStatus.stdout)).toMatchObject(STATUS_STOPPED)

    // Cold start through the real CLI; its direct detached Host child is
    // captured and authenticated during this same producer transaction.
    const cold = await scene.runIndependentDaemon('start')
    expect(cold.exit).toEqual({ code: 0, signal: null })
    expectCompleteCapture(cold, 'cold start')
    assertNoDirectOnlyPendingWarnings(cold, 'cold start')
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
    expectCompleteCapture(ready, 'ready status')
    assertNoDirectOnlyPendingWarnings(ready, 'ready status')
    const readyFields = statusFields(ready.stdout)
    expect(readyFields).toMatchObject({ host: 'ready', manager: 'process', compatibility: 'compatible' })
    expect(readyFields.pid).toBe(String(coldHost.pid))
    expect(readyFields.instance).toBe(String(coldHost.instanceId).slice(0, 8))

    // A warm start reuses the same authenticated instance and prints exactly the
    // five newline-terminated Host-only lines; it starts no new Host.
    const warm = await scene.runIndependentDaemon('start')
    expect(warm.exit).toEqual({ code: 0, signal: null })
    expectCompleteCapture(warm, 'warm start')
    assertNoDirectOnlyPendingWarnings(warm, 'warm start')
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
    expectCompleteCapture(logs, 'default logs')
    assertNoDirectOnlyPendingWarnings(logs, 'default logs')
    expect(logs.stdout).toContain('[dsh-pi-tui daemon: host.log]')
    expect(logs.stdout).toContain('dsh-pi-tui host: ready')
    expect(logs.stdout).not.toMatch(/"m4a0"|ownerEntries|profile-booted|services/u)
    expect(logs.stdout).not.toMatch(/connectUrl=\S|token=\S/iu)

    // A no-definition uninstall is an idempotent success and never replaces or
    // stops the live independent Host.
    const uninstall = await scene.runIndependentDaemon('uninstall')
    expect(uninstall.exit).toEqual({ code: 0, signal: null })
    expectCompleteCapture(uninstall, 'uninstall')
    assertNoDirectOnlyPendingWarnings(uninstall, 'uninstall')
    expect(statusFields(uninstall.stdout)).toMatchObject({ unit: 'none' })
    expect(uninstall.scope.service, 'uninstall created a service definition').toBe('absent')
    const afterUninstallStatus = await scene.runIndependentDaemon('status')
    expect(afterUninstallStatus.exit).toEqual({ code: 0, signal: null })
    expectCompleteCapture(afterUninstallStatus, 'status after uninstall')
    assertNoDirectOnlyPendingWarnings(afterUninstallStatus, 'status after uninstall')
    expect(statusFields(afterUninstallStatus.stdout)).toMatchObject({
      host: 'ready',
      pid: String(coldHost.pid),
      instance: String(coldHost.instanceId).slice(0, 8),
    })

    // A real product stop proves the exact old kernel terminal, group, seat and
    // scope material, then a repeated stop is an idempotent success.
    const stop = await scene.runIndependentDaemon('stop')
    expect(stop.exit).toEqual({ code: 0, signal: null })
    expectCompleteCapture(stop, 'stop')
    assertNoDirectOnlyPendingWarnings(stop, 'stop')
    expect(statusFields(stop.stdout)).toMatchObject({ host: 'stopped' })
    expect(stop.host?.reclaimed).toBe(true)
    expect(stop.host?.normalStop).toBe(true)
    expect(stop.scope.registry).toBe('absent')
    expect(stop.scope.launch).toBe('absent')
    expect(stop.scope.liveHosts).toEqual([])
    const repeatedStop = await scene.runIndependentDaemon('stop')
    expect(repeatedStop.exit).toEqual({ code: 0, signal: null })
    expectCompleteCapture(repeatedStop, 'repeated stop')
    assertNoDirectOnlyPendingWarnings(repeatedStop, 'repeated stop')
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
    expectCompleteCapture(historicalLogs, 'historical logs')
    expect(historicalLogs.stdout).not.toContain('OLD-EXCLUDED-MARKER')
    expect(historicalLogs.stdout).toContain('PLAIN-TAIL-MARKER')
    expect(historicalLogs.stdout).toMatch(/authorization=\[redacted\]/iu)
    expect(historicalLogs.stdout).toContain('[redacted-url]')
    expect(historicalLogs.stdout).not.toContain('qualification-secret')
    expect(historicalLogs.stdout).not.toContain('url-secret-token')
    expect(historicalLogs.stdout).not.toContain('\u001b[31m')
    expect(readFileSync(logPath).equals(historicalBytes), 'the log read rewrote the raw source').toBe(true)

    // A real cold start from stopped publishes a NEW generation; then one real
    // restart proves the old exact kernel terminal and the new authenticated
    // identity, with no overlapping live owner.
    const restartedFromStopped = await scene.runIndependentDaemon('start')
    expect(restartedFromStopped.exit).toEqual({ code: 0, signal: null })
    expectCompleteCapture(restartedFromStopped, 'start from stopped')
    assertNoDirectOnlyPendingWarnings(restartedFromStopped, 'start from stopped')
    const generationA = requireHost(restartedFromStopped, 'start from stopped')
    expect(generationA.instanceId).not.toBe(coldHost.instanceId)
    expect(generationA.birth).not.toBe(coldHost.birth)

    const restarted = await scene.runIndependentDaemon('restart')
    expect(restarted.exit).toEqual({ code: 0, signal: null })
    expectCompleteCapture(restarted, 'restart')
    assertNoDirectOnlyPendingWarnings(restarted, 'restart')
    expect(statusFields(restarted.stdout).previous, 'restart previous field').toBe(String(generationA.instanceId).slice(0, 8))
    const generationB = requireHost(restarted, 'restart')
    const previous = restarted.previousHost
    expect(previous, 'restart returned no previous Host').not.toBeNull()
    expect(previous!.instanceId).toBe(generationA.instanceId)
    expect(previous!.reclaimed).toBe(true)
    expect(previous!.normalStop).toBe(true)
    expect(previous!.terminalOutcome).toBe('restart-stopped')
    expect(generationB.instanceId).not.toBe(generationA.instanceId)
    expect(generationB.birth).not.toBe(generationA.birth)
    expect(generationB.published).toBe(true)
    expect(generationB.authenticatedAt).toBeTypeOf('string')
    expect(restarted.scope.liveHosts, 'restart left an overlapping live Host').toEqual([
      { pid: generationB.pid, birth: generationB.birth },
    ])
    expect(statusFields(restarted.stdout)).toMatchObject({
      host: 'ready',
      manager: 'process',
      compatibility: 'compatible',
      pid: String(generationB.pid),
      instance: String(generationB.instanceId).slice(0, 8),
    })

    const finalStop = await scene.runIndependentDaemon('stop')
    expect(finalStop.exit).toEqual({ code: 0, signal: null })
    expectCompleteCapture(finalStop, 'final stop')
    assertNoDirectOnlyPendingWarnings(finalStop, 'final stop')
    expect(statusFields(finalStop.stdout)).toMatchObject({ host: 'stopped' })
    expect(finalStop.scope.liveHosts).toEqual([])
    expect(finalStop.scope.registry).toBe('absent')
    expect(finalStop.scope.launch).toBe('absent')

    const finalLogs = await scene.runIndependentDaemon('logs', { lines: 20 })
    expect(finalLogs.exit).toEqual({ code: 0, signal: null })
    expectCompleteCapture(finalLogs, 'final logs')
    assertNoDirectOnlyPendingWarnings(finalLogs, 'final logs')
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
    expectCompleteCapture(started, 'held-work start')
    assertNoDirectOnlyPendingWarnings(started, 'held-work start')
    const host = requireHost(started, 'held-work start')
    expect(host.authenticatedAt).toBeTypeOf('string')

    const turnStart = await waitForProofEvent(facts.proofPath!, 'turn-start', 'the fixture in-flight turn')
    expect(turnStart.pid, 'the fixture turn did not run inside the authenticated Host').toBe(host.pid)
    const sessionCreated = await waitForProofEvent(facts.proofPath!, 'session-created', 'the fixture Session')
    expect(sessionCreated.pid, 'the fixture Session did not run inside the authenticated Host').toBe(host.pid)
    const turnSubmitted = await waitForProofEvent(facts.proofPath!, 'turn-submitted', 'the fixture submitted turn')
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
    expectCompleteCapture(stopped, 'held-work stop')
    assertNoDirectOnlyPendingWarnings(stopped, 'held-work stop')
    expect(statusFields(stopped.stdout)).toMatchObject({ host: 'stopped' })
    expect(stopped.host?.reclaimed).toBe(true)
    expect(stopped.host?.normalStop).toBe(true)
    expect(stopped.scope.registry).toBe('absent')
    expect(stopped.scope.launch).toBe('absent')
    expect(stopped.scope.liveHosts).toEqual([])

    const turnAborted = await waitForProofEvent(facts.proofPath!, 'turn-aborted', 'the Host-observed turn abort')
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
    expect(successorHost.birth).not.toBe(host.birth)
    expect(successorHost.authenticatedAt).toBeTypeOf('string')

    const successorStatus = await scene.runIndependentDaemon('status')
    expect(successorStatus.exit).toEqual({ code: 0, signal: null })
    expectCompleteCapture(successorStatus, 'successor status')
    assertNoDirectOnlyPendingWarnings(successorStatus, 'successor status')
    expect(statusFields(successorStatus.stdout)).toMatchObject({
      host: 'ready',
      pid: String(successorHost.pid),
      instance: String(successorHost.instanceId).slice(0, 8),
    })

    const finalStop = await scene.runIndependentDaemon('stop')
    expect(finalStop.exit).toEqual({ code: 0, signal: null })
    expectCompleteCapture(finalStop, 'successor final stop')
    assertNoDirectOnlyPendingWarnings(finalStop, 'successor final stop')
    expect(statusFields(finalStop.stdout)).toMatchObject({ host: 'stopped' })
    expect(finalStop.scope.liveHosts).toEqual([])

    // The successor has reached its settled terminal cut. The proof file is
    // complete; every row is validated, and the exact durable Session must show
    // one submission/abort with no replay or fabricated completion.
    const settledProof = proofEvents(facts.proofPath!, 'held-work settled proof')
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
