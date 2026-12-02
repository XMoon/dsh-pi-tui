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

function proofEvents(path: string): Array<Record<string, any>> {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(line => line !== '')
    .flatMap(line => {
      try {
        return [JSON.parse(line) as Record<string, any>]
      } catch {
        return []
      }
    })
}

async function waitForProofEvent(
  path: string,
  kind: string,
  label: string,
  timeoutMs = 120_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const event = proofEvents(path).find(candidate => candidate.kind === kind)
    if (event !== undefined) return event
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no ${kind} proof event appeared within ${String(timeoutMs)}ms (${JSON.stringify(proofEvents(path).map(candidate => candidate.kind))})`)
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
      expect(statusFields(status.stdout), `status with backend=${backend}`).toMatchObject(STATUS_STOPPED)
      expect(status.scope.service, `status with backend=${backend}: no service definition`).toBe('absent')
      expect(status.scope.liveHosts, `status with backend=${backend}: read started no Host`).toEqual([])
      expect(existsSync(scene.scopeDir), `status with backend=${backend} created a run scope`).toBe(false)
    }
    expect(await scene.sessionIds(), 'read-only status created a Session').toEqual([])

    const emptyLogs = await scene.runIndependentDaemon('logs', { lines: 20 })
    expect(emptyLogs.exit).toEqual({ code: 4, signal: null })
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
    const restoredStatus = await scene.runIndependentDaemon('status')
    expect(restoredStatus.exit).toEqual({ code: 0, signal: null })
    expect(statusFields(restoredStatus.stdout)).toMatchObject(STATUS_STOPPED)

    // Cold start through the real CLI; its direct detached Host child is
    // captured and authenticated during this same producer transaction.
    const cold = await scene.runIndependentDaemon('start')
    expect(cold.exit).toEqual({ code: 0, signal: null })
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
    const readyFields = statusFields(ready.stdout)
    expect(readyFields).toMatchObject({ host: 'ready', manager: 'process', compatibility: 'compatible' })
    expect(readyFields.pid).toBe(String(coldHost.pid))
    expect(readyFields.instance).toBe(String(coldHost.instanceId).slice(0, 8))

    // A warm start reuses the same authenticated instance and prints exactly the
    // five newline-terminated Host-only lines; it starts no new Host.
    const warm = await scene.runIndependentDaemon('start')
    expect(warm.exit).toEqual({ code: 0, signal: null })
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
    expect(logs.stdout).toContain('[dsh-pi-tui daemon: host.log]')
    expect(logs.stdout).toContain('dsh-pi-tui host: ready')
    expect(logs.stdout).not.toMatch(/"m4a0"|ownerEntries|profile-booted|services/u)
    expect(logs.stdout).not.toMatch(/connectUrl=\S|token=\S/iu)

    // A no-definition uninstall is an idempotent success and never replaces or
    // stops the live independent Host.
    const uninstall = await scene.runIndependentDaemon('uninstall')
    expect(uninstall.exit).toEqual({ code: 0, signal: null })
    expect(statusFields(uninstall.stdout)).toMatchObject({ unit: 'none' })
    expect(uninstall.scope.service, 'uninstall created a service definition').toBe('absent')
    const afterUninstallStatus = await scene.runIndependentDaemon('status')
    expect(afterUninstallStatus.exit).toEqual({ code: 0, signal: null })
    expect(statusFields(afterUninstallStatus.stdout)).toMatchObject({
      host: 'ready',
      pid: String(coldHost.pid),
      instance: String(coldHost.instanceId).slice(0, 8),
    })

    // A real product stop proves the exact old kernel terminal, group, seat and
    // scope material, then a repeated stop is an idempotent success.
    const stop = await scene.runIndependentDaemon('stop')
    expect(stop.exit).toEqual({ code: 0, signal: null })
    expect(statusFields(stop.stdout)).toMatchObject({ host: 'stopped' })
    expect(stop.host?.reclaimed).toBe(true)
    expect(stop.host?.normalStop).toBe(true)
    expect(stop.scope.registry).toBe('absent')
    expect(stop.scope.launch).toBe('absent')
    expect(stop.scope.liveHosts).toEqual([])
    const repeatedStop = await scene.runIndependentDaemon('stop')
    expect(repeatedStop.exit).toEqual({ code: 0, signal: null })
    expect(statusFields(repeatedStop.stdout)).toMatchObject({ host: 'stopped' })

    // Historical diagnostic content: only synthetic text is added. The real
    // logs command must tail it, strip terminal controls, redact credential and
    // URL-token material, and never rewrite the raw source bytes.
    const synthetic = [
      'historical sentinel SENTINEL-LINE',
      'Authorization: Bearer qualification-secret',
      'plain tail marker PLAIN-TAIL-MARKER',
      'https://example.test/path?token=url-secret-token',
      '\u001b[31mterminal-control-marker\u001b[0m',
      '',
    ].join('\n')
    appendFileSync(logPath, `\n${synthetic}`, { mode: 0o600 })
    const historicalBytes = readFileSync(logPath)
    const historicalLogs = await scene.runIndependentDaemon('logs', { lines: 20 })
    expect(historicalLogs.exit).toEqual({ code: 0, signal: null })
    expect(historicalLogs.stdout).toContain('SENTINEL-LINE')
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
    const generationA = requireHost(restartedFromStopped, 'start from stopped')
    expect(generationA.instanceId).not.toBe(coldHost.instanceId)
    expect(generationA.pid).not.toBe(coldHost.pid)

    const restarted = await scene.runIndependentDaemon('restart')
    expect(restarted.exit).toEqual({ code: 0, signal: null })
    expect(restarted.stdout).toMatch(/^previous=/mu)
    const generationB = requireHost(restarted, 'restart')
    const previous = restarted.previousHost
    expect(previous, 'restart returned no previous Host').not.toBeNull()
    expect(previous!.instanceId).toBe(generationA.instanceId)
    expect(previous!.reclaimed).toBe(true)
    expect(previous!.normalStop).toBe(true)
    expect(previous!.terminalOutcome).toBe('restart-stopped')
    expect(generationB.instanceId).not.toBe(generationA.instanceId)
    expect(generationB.pid).not.toBe(generationA.pid)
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
    expect(statusFields(finalStop.stdout)).toMatchObject({ host: 'stopped' })
    expect(finalStop.scope.liveHosts).toEqual([])
    expect(finalStop.scope.registry).toBe('absent')
    expect(finalStop.scope.launch).toBe('absent')

    const finalLogs = await scene.runIndependentDaemon('logs', { lines: 20 })
    expect(finalLogs.exit).toEqual({ code: 0, signal: null })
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
  const facts = requireHeldWorkFacts(scene)
  let primary: unknown
  try {
    const started = await scene.runIndependentDaemon('start')
    expect(started.exit).toEqual({ code: 0, signal: null })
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
    expect(successorHost.pid).not.toBe(host.pid)
    expect(successorHost.authenticatedAt).toBeTypeOf('string')

    const successorStatus = await scene.runIndependentDaemon('status')
    expect(successorStatus.exit).toEqual({ code: 0, signal: null })
    expect(statusFields(successorStatus.stdout)).toMatchObject({
      host: 'ready',
      pid: String(successorHost.pid),
      instance: String(successorHost.instanceId).slice(0, 8),
    })

    // The fixture's marker branch returns synchronously during profile
    // activation, before Ready; a replay would therefore be issued immediately
    // after this successor's activation. A short bounded read-only window is
    // the decisive negative, not a blind wait for future work.
    await sleep(1_000)
    expect(proofEvents(facts.proofPath!).filter(event => event.kind === 'turn-start'),
      'the successor Host replayed the interrupted turn').toHaveLength(1)
    const eventsAfterSuccessor = scene.sessionEvents(sessionId) ?? []
    expect(eventsAfterSuccessor.filter(event => event.type === 'user/message'
      && (event.data as Record<string, any>)?.source?.kind === 'user'),
    'the successor Host submitted a duplicate user message').toHaveLength(1)
    expect(eventsAfterSuccessor.some(event => event.type === 'assistant/message'),
      'the successor Host fabricated a successful completion').toBe(false)

    const finalStop = await scene.runIndependentDaemon('stop')
    expect(finalStop.exit).toEqual({ code: 0, signal: null })
    expect(statusFields(finalStop.stdout)).toMatchObject({ host: 'stopped' })
    expect(finalStop.scope.liveHosts).toEqual([])
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary)
  }
})
