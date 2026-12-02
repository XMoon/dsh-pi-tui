/**
 * Split-process optional anchor: independent daemon concurrency and Profile
 * isolation.
 *
 * Two real private Profiles (each its own Supervisor/Scene) run the installed
 * public CLI. The Supervisor owns the Profile's real production admin seat for
 * the deterministic BUSY negative, and one Supervisor request runs exactly two
 * real `start` children concurrently so the native race is not serialized by
 * the Worker request queue. No PTY, Browser, manager or second Supervisor is
 * introduced.
 *
 * Evidence level: real installed packed CLI children, the real kernel admin
 * seat, the real authenticated Host identities and the real per-scope
 * registry/launch/definition facts.
 */

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type IndependentDaemonHostFacts,
  type IndependentDaemonResult,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'

const DIRECT_ONLY_SUPERVISOR_IDS = [
  'pi-tui-extension-host', 'pi-tui-builtins', 'pi-tui-performance-host', 'workspace-files', 'tui-app',
  'workspace-controller', 'directory-picker', 'pi-tui-schedule',
  'pi-tui-direct-connection', 'pi-tui-direct-file-upload', 'pi-tui-direct-session-controller',
]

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

function requireHost(result: IndependentDaemonResult, label: string): IndependentDaemonHostFacts {
  expect(result.host, `${label}: no Host identity was returned`).not.toBeNull()
  return result.host!
}

async function stopAndCheck(scene: SplitProcessScene, label: string): Promise<void> {
  const stopped = await scene.runIndependentDaemon('stop')
  expect(stopped.exit, label).toEqual({ code: 0, signal: null })
  expectCompleteCapture(stopped, label)
  assertNoDirectOnlyPendingWarnings(stopped, label)
  expect(statusFields(stopped.stdout), label).toMatchObject({ host: 'stopped' })
  expect(stopped.scope.liveHosts, `${label}: a live Host remains`).toEqual([])
}

async function disposeScenes(scenes: readonly SplitProcessScene[], primary: unknown): Promise<void> {
  const errors: Error[] = []
  for (const scene of [...scenes].reverse()) {
    try {
      await scene.dispose()
    } catch (error) {
      errors.push(error instanceof Error ? error : new Error(String(error)))
    }
  }
  if (errors.length === 0) {
    if (primary !== undefined) throw primary
    return
  }
  if (primary !== undefined) {
    throw new AggregateError([primary, ...errors], 'independent daemon concurrency failed and Scene cleanup also failed')
  }
  throw new AggregateError(errors, 'independent daemon concurrency Scene cleanup failed')
}

test('serializes concurrent daemon controls while keeping independent profiles isolated', async () => {
  let sceneA: SplitProcessScene | undefined
  let sceneB: SplitProcessScene | undefined
  let primary: unknown
  try {
    sceneA = await createSplitProcessScene({ independentDaemon: 'plain' })
    sceneB = await createSplitProcessScene({ independentDaemon: 'plain' })
    const a = sceneA
    const b = sceneB
    expect(await a.sessionIds(), 'A owns no baseline Session').toEqual([])
    expect(await b.sessionIds(), 'B owns no baseline Session').toEqual([])
    expect(a.scope.scopeId).not.toBe(b.scope.scopeId)

    // The real production admin seat is held by the A Supervisor. A mutating
    // child gets the stable BUSY refusal with no Host/Client/service side
    // effect; a read-only status is not blocked by the mutating seat.
    const hold = await a.holdIndependentAdminSeat()
    expect(hold.held).toBe(true)
    expect(hold.platform).toBe(process.platform === 'darwin' ? 'darwin' : 'linux')
    expect(hold.kind).toBe(process.platform === 'darwin' ? 'darwin-file' : 'linux-abstract')
    const busyStop = await a.runIndependentDaemon('stop')
    expect(busyStop.exit, 'a held admin seat must yield exit 5').toEqual({ code: 5, signal: null })
    expectCompleteCapture(busyStop, 'BUSY stop')
    expect(busyStop.stderr).toContain('DAEMON_CONTROL_BUSY')
    expect(busyStop.scope.liveHosts, 'a BUSY stop started or stopped a Host').toEqual([])
    expect(busyStop.scope.service, 'a BUSY stop installed a definition').toBe('absent')
    expect(busyStop.scope.hostSeatHeld, 'a BUSY stop claimed the Host seat').toBe(false)
    expect(busyStop.scope.clientSeatHeld, 'a BUSY stop claimed a Client seat').toBe(false)
    expect(await a.sessionIds(), 'a BUSY stop created a Session').toEqual([])
    const readWhileHeld = await a.runIndependentDaemon('status')
    expect(readWhileHeld.exit, 'status must not wait for the mutating seat').toEqual({ code: 0, signal: null })
    expectCompleteCapture(readWhileHeld, 'status while held')
    assertNoDirectOnlyPendingWarnings(readWhileHeld, 'status while held')
    expect(statusFields(readWhileHeld.stdout)).toMatchObject({ host: 'stopped' })
    expect(readWhileHeld.scope.liveHosts, 'status while held started a Host').toEqual([])
    expect(readWhileHeld.scope.hostSeatHeld, 'status while held claimed the Host seat').toBe(false)
    expect(readWhileHeld.scope.clientSeatHeld, 'status while held claimed a Client seat').toBe(false)

    // B's real mutation takes its own profile seat and is never blocked by A.
    const bStarted = await b.runIndependentDaemon('start')
    expect(bStarted.exit).toEqual({ code: 0, signal: null })
    expectCompleteCapture(bStarted, 'B start')
    assertNoDirectOnlyPendingWarnings(bStarted, 'B start')
    const bHost = requireHost(bStarted, 'B start')
    expect(bHost.published).toBe(true)
    expect(bHost.authenticatedAt).toBeTypeOf('string')

    await a.releaseIndependentAdminSeat()
    const aStarted = await a.runIndependentDaemon('start')
    expect(aStarted.exit).toEqual({ code: 0, signal: null })
    expectCompleteCapture(aStarted, 'A start after seat release')
    assertNoDirectOnlyPendingWarnings(aStarted, 'A start after seat release')
    const aHost = requireHost(aStarted, 'A start after seat release')
    expect(aHost.published).toBe(true)
    expect(aHost.authenticatedAt).toBeTypeOf('string')
    expect(aHost.instanceId).not.toBe(bHost.instanceId)
    expect(aStarted.scope.liveHosts).toEqual([{ pid: aHost.pid, birth: aHost.birth }])
    expect(bStarted.scope.liveHosts).toEqual([{ pid: bHost.pid, birth: bHost.birth }])

    // The two real starts race from a cold A Scene. The Supervisor request
    // spawns both children before awaiting either; the platform-specific
    // legacy outcome remains strict (Darwin: one winner + one BUSY loser;
    // Linux: one winner, the loser may only be a real BUSY or an exact warm
    // reuse of the same Host).
    await stopAndCheck(a, 'A stopped before the race')
    const race = await a.raceIndependentDaemonStarts()
    expect(race.producers).toHaveLength(2)
    for (const producer of race.producers) expectCompleteCapture(producer, `race ${producer.label}`)
    const winners = race.producers.filter(producer => producer.exit.code === 0)
    const busy = race.producers.filter(producer => producer.exit.code === 5
      && producer.stderr.includes('DAEMON_CONTROL_BUSY'))
    expect(winners.length, 'the race must have at least one real winning start').toBeGreaterThanOrEqual(1)
    if (process.platform === 'darwin') {
      expect(winners, 'Darwin requires exactly one winner').toHaveLength(1)
      expect(busy, 'Darwin requires exactly one real DAEMON_CONTROL_BUSY loser').toHaveLength(1)
    } else {
      for (const producer of race.producers) {
        if (producer.exit.code === 0) continue
        expect(producer.exit.code, `unexpected race exit ${String(producer.exit.code)}`).toBe(5)
        expect(producer.stderr).toContain('DAEMON_CONTROL_BUSY')
      }
      expect(busy.length + (winners.length - 1)).toBe(1)
    }
    for (const producer of winners) {
      const fields = statusFields(producer.stdout)
      expect(fields.host).toBe('ready')
      expect(fields.pid, 'a successful race response named another Host').toBe(String(race.host.pid))
      expect(fields.instance).toBe(String(race.host.instanceId).slice(0, 8))
    }
    // The two CLI lifetimes must naturally overlap; two resolved promises
    // alone do not prove contention. The receipt owns the real intervals.
    const receipt = await a.readSupervisorReceipt()
    const raceRows = (receipt.independentDaemon?.producers ?? [])
      .filter(producer => producer.label === 'race-left' || producer.label === 'race-right')
    expect(raceRows, 'the race producers are not in the receipt').toHaveLength(2)
    for (const producer of raceRows) {
      expect(producer.helper?.pid, `${String(producer.label)} helper pid`).toBeTypeOf('number')
      expect(producer.helper?.birth, `${String(producer.label)} helper birth`).toBeTypeOf('string')
      expect(producer.helper?.startedAt, `${String(producer.label)} helper start`).toBeTypeOf('string')
      expect(producer.helper?.closedAt, `${String(producer.label)} helper close`).toBeTypeOf('string')
    }
    const [leftRow, rightRow] = raceRows
    expect(leftRow!.helper!.pid).not.toBe(rightRow!.helper!.pid)
    // Linux starttime ticks are not unique for processes started in the same
    // tick; the exact kernel identity is the PID+birth pair, which must differ.
    expect(`${String(leftRow!.helper!.pid)}:${String(leftRow!.helper!.birth)}`)
      .not.toBe(`${String(rightRow!.helper!.pid)}:${String(rightRow!.helper!.birth)}`)
    const leftStart = Date.parse(leftRow!.helper!.startedAt!)
    const leftEnd = Date.parse(leftRow!.helper!.closedAt!)
    const rightStart = Date.parse(rightRow!.helper!.startedAt!)
    const rightEnd = Date.parse(rightRow!.helper!.closedAt!)
    expect(leftStart).toBeLessThan(rightEnd)
    expect(rightStart).toBeLessThan(leftEnd)
    expect(race.host.published).toBe(true)
    expect(race.host.authenticatedAt).toBeTypeOf('string')
    expect(race.scope.liveHosts, 'the race left more than one live Host').toEqual([
      { pid: race.host.pid, birth: race.host.birth },
    ])

    // Cut B's full authenticated identity, then run A's real control lifecycle.
    const bIdentity = { pid: bHost.pid, birth: bHost.birth, instanceId: bHost.instanceId }
    const bReadyBefore = await b.runIndependentDaemon('status')
    expect(bReadyBefore.exit).toEqual({ code: 0, signal: null })
    expectCompleteCapture(bReadyBefore, 'B ready before A controls')
    assertNoDirectOnlyPendingWarnings(bReadyBefore, 'B ready before A controls')
    expect(statusFields(bReadyBefore.stdout)).toMatchObject({
      host: 'ready',
      pid: String(bIdentity.pid),
      instance: String(bIdentity.instanceId).slice(0, 8),
    })

    const restarted = await a.runIndependentDaemon('restart')
    expect(restarted.exit).toEqual({ code: 0, signal: null })
    expectCompleteCapture(restarted, 'A restart')
    assertNoDirectOnlyPendingWarnings(restarted, 'A restart')
    expect(statusFields(restarted.stdout).previous, 'A restart previous field')
      .toBe(String(race.host.instanceId).slice(0, 8))
    const restartedHost = requireHost(restarted, 'A restart')
    expect(restartedHost.instanceId).not.toBe(race.host.instanceId)
    expect(restartedHost.birth).not.toBe(race.host.birth)
    expect(restartedHost.published).toBe(true)
    expect(restartedHost.authenticatedAt).toBeTypeOf('string')
    expect(restarted.previousHost?.instanceId).toBe(race.host.instanceId)
    expect(restarted.previousHost?.reclaimed).toBe(true)
    expect(restarted.scope.liveHosts).toEqual([{ pid: restartedHost.pid, birth: restartedHost.birth }])

    await stopAndCheck(a, 'A stopped after restart')
    await stopAndCheck(a, 'A repeated stop')
    const uninstall = await a.runIndependentDaemon('uninstall')
    expect(uninstall.exit).toEqual({ code: 0, signal: null })
    expectCompleteCapture(uninstall, 'A uninstall')
    assertNoDirectOnlyPendingWarnings(uninstall, 'A uninstall')
    expect(statusFields(uninstall.stdout)).toMatchObject({ unit: 'none' })
    expect(uninstall.scope.service, 'A uninstall installed a definition').toBe('absent')

    // B is untouched by every A control operation, observed through the
    // authoritative status route rather than a cached start result.
    const bReadyAfter = await b.runIndependentDaemon('status')
    expect(bReadyAfter.exit).toEqual({ code: 0, signal: null })
    expectCompleteCapture(bReadyAfter, 'B ready after A controls')
    assertNoDirectOnlyPendingWarnings(bReadyAfter, 'B ready after A controls')
    expect(statusFields(bReadyAfter.stdout)).toMatchObject({
      host: 'ready',
      pid: String(bIdentity.pid),
      instance: String(bIdentity.instanceId).slice(0, 8),
    })
    expect(bReadyAfter.scope.liveHosts).toEqual([{ pid: bIdentity.pid, birth: bIdentity.birth }])
    expect(bReadyAfter.scope.service, 'A management touched B definition').toBe('absent')

    // A cold restart recovers its own Profile after the uninstall, then both
    // Profiles are normally stopped and finalized.
    const aRecovered = await a.runIndependentDaemon('start')
    expect(aRecovered.exit).toEqual({ code: 0, signal: null })
    expectCompleteCapture(aRecovered, 'A cold recovery')
    assertNoDirectOnlyPendingWarnings(aRecovered, 'A cold recovery')
    const aRecoveredHost = requireHost(aRecovered, 'A cold recovery')
    expect(aRecoveredHost.instanceId).not.toBe(restartedHost.instanceId)
    expect(aRecoveredHost.authenticatedAt).toBeTypeOf('string')
    await stopAndCheck(a, 'A final stop')
    await stopAndCheck(b, 'B final stop')
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScenes([sceneA, sceneB].filter((scene): scene is SplitProcessScene => scene !== undefined), primary)
  }
})
