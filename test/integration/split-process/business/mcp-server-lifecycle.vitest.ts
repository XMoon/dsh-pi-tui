/**
 * MCP server lifecycle: the ONE official Host manager over real external
 * transports.
 *
 * ONE installed Split Host and ONE real TUI Client prove the manager's own
 * registration/connection generation, the official stdio and Streamable HTTP
 * protocol paths, Probe/Restart, the disabled/credential/failing/give-up
 * negatives, a non-cooperative transport's honest cleanup failure, the
 * plugin-owned registration lifetime, and the Web toggle reusing the SAME
 * manager fiber.
 *
 * Evidence level: real installed candidate Host, real surface Client, real
 * fixture OS processes and their private protocol logs, the official manager
 * watch/status and the real Settings page.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessMcpFixtureFacts,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import {
  MCP_CREDENTIALS,
  MCP_DISABLED,
  MCP_FAIL,
  MCP_GIVE_UP,
  MCP_HTTP,
  MCP_NONCLOSING,
  MCP_PLUGIN,
  MCP_STDIO,
  leaveMcpPage,
  openMcpPage,
  openServerRow,
  waitForScreenPattern,
  waitForScreenText,
  waitForState,
} from '../../../support/split-process-mcp-ui.ts'

interface FixtureRecord {
  event: string
  mode?: string
  pid?: number
  sessionId?: string | null
  time?: number
  [key: string]: unknown
}

function readRecords(path: string): FixtureRecord[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try {
      return [JSON.parse(line) as FixtureRecord]
    } catch {
      return []
    }
  })
}

async function waitForRecord(
  path: string,
  predicate: (record: FixtureRecord) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<FixtureRecord> {
  const started = Date.now()
  for (;;) {
    const record = readRecords(path).find(predicate)
    if (record !== undefined) return record
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the fixture log did not record the expected fact: ${JSON.stringify(readRecords(path).slice(-8))}`)
    }
    await sleep(50)
  }
}

function clientDirectories(scene: SplitProcessScene, label: string): { cwd: string; home: string } {
  const root = join(scene.workDir, 'clients', label)
  const cwd = join(root, 'cwd')
  const home = join(root, 'home')
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { cwd, home }
}

async function managerRow(scene: SplitProcessScene, host: SplitProcessHostHandle, label: string): Promise<Record<string, any>> {
  const status = await scene.hostStatus(host)
  const rows = (status.entries ?? []).filter((entry: Record<string, any>) => entry.id === 'mcp-manager')
  expect(rows, `${label}: exactly ONE official mcp-manager Host row`).toHaveLength(1)
  expect(rows[0].state, `${label}: the mcp-manager row is active`).toBe('active')
  expect(Number.isInteger(rows[0].fiberUid), `${label}: the mcp-manager row has a live fiber`).toBe(true)
  return rows[0]
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

async function waitForProcessGone(pid: number, label: string, timeoutMs = 60_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (!processAlive(pid)) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: fixture process ${String(pid)} is still live after the Host terminal`)
    }
    await sleep(100)
  }
}

test('the one host MCP manager governs real stdio and streamable HTTP servers through probe restart negatives plugin revoke and web toggles', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  try {
    const fixtures: SplitProcessMcpFixtureFacts = await scene.prepareMcpFixtures('lifecycle')
    host = await scene.startHost({ scenario: 'mcp-server-lifecycle' })
    expect(host.ready.localHost?.scopeId, 'the started Host is this Scene scope').toBe(scene.scope.scopeId)
    const hostPid = host.ready.localHost?.hostPid
    expect(typeof hostPid, 'the Host has no real business PID').toBe('number')
    const manager = await managerRow(scene, host, 'initial')
    await waitForRecord(fixtures.pluginLogPath, record => record.event === 'plugin-start',
      'the plugin-owned MCP fixture started')

    const dirs = clientDirectories(scene, 'mcp-lifecycle')
    client = await scene.startClient({ label: 'mcp-lifecycle-client', ...dirs })
    expect(client.ready.hostPid, 'the Client authenticated the same Host').toBe(hostPid!)
    await openMcpPage(client, 'MCP lifecycle')

    // ── Both real transports are Connected and Configured ────────────────
    await waitForScreenText(client, MCP_STDIO, 'the configured stdio row')
    await waitForScreenText(client, MCP_HTTP, 'the configured HTTP row')
    await waitForScreenText(client, 'State: Connected', 'the stdio Connected status')
    await waitForScreenText(client, 'Source: Configured', 'the stdio configuration source')
    const listFrame = await client.text()
    expect(listFrame, 'the manager roster count lost the negative entries').toContain('MCP servers (8)')
    expect(listFrame, 'the failing server lost its own listed status').toContain('Reconnect disabled')
    expect(listFrame, 'the disabled server was hidden or mislabeled').toContain('Disabled')

    await openServerRow(client, MCP_STDIO, 'stdio')
    await waitForScreenText(client, 'Transport: Not exposed', 'the stdio transport fact')
    await waitForScreenText(client, 'Source: Configured', 'the stdio configuration source')
    await waitForScreenText(client, 'State: Connected', 'the stdio connected state')

    // ── stdio Probe: the real fixture answers initialize/tools/list ─────
    const stdioProbeBefore = readRecords(fixtures.stdio.logPath)
      .filter(record => record.event === 'initialize' || record.event === 'tools/list').length
    await client.press('p')
    await waitForScreenText(client, 'Probe passed', 'the stdio probe result')
    await waitForScreenText(client, '1 tool', 'the stdio probe tool count')
    const stdioStartsBeforeRestart = readRecords(fixtures.stdio.logPath)
      .filter(record => record.event === 'start' && record.mode === 'healthy')
    expect(stdioStartsBeforeRestart.length, 'the stdio fixture never started a real process').toBeGreaterThan(0)
    const stdioProbeDeadline = Date.now() + 30_000
    while (readRecords(fixtures.stdio.logPath)
      .filter(record => record.event === 'initialize' || record.event === 'tools/list').length <= stdioProbeBefore) {
      if (Date.now() >= stdioProbeDeadline) throw new Error('the stdio probe issued no new real request')
      await sleep(100)
    }
    await waitForRecord(fixtures.stdio.logPath,
      record => record.event === 'tools/list', 'the stdio fixture listed its tools')
    await waitForRecord(fixtures.stdio.logPath,
      record => record.event === 'initialize', 'the stdio fixture answered initialize')

    // ── Restart: one settled Host request, a real new connection ─────────
    const pidsBeforeRestart = new Set(stdioStartsBeforeRestart.map(record => record.pid))
    await client.press('x')
    await waitForScreenText(client, `Restart server ${MCP_STDIO}.`, 'the stdio restart confirmation')
    await client.press('y')
    await waitForScreenText(client, 'Restart settled · awaiting connected status', 'the stdio restart settlement')
    await waitForScreenText(client, 'State: Connected', 'the restarted stdio connection')
    const restarted = await waitForRecord(fixtures.stdio.logPath,
      record => record.event === 'start' && record.mode === 'healthy'
        && typeof record.pid === 'number' && !pidsBeforeRestart.has(record.pid),
      'the restarted stdio connection process')
    expect(typeof restarted.pid, 'the restarted stdio fixture has no PID').toBe('number')
    const afterRestartManager = await managerRow(scene, host, 'after stdio restart')
    expect(afterRestartManager.fiberUid, 'the restart replaced the ONE manager fiber').toBe(manager.fiberUid)

    // ── Streamable HTTP Probe and Restart over the real wire ─────────────
    await openServerRow(client, MCP_HTTP, 'http')
    await waitForScreenText(client, 'State: Connected', 'the HTTP connected state')
    const sessionsBefore = new Set(readRecords(fixtures.http.logPath)
      .filter(record => record.event === 'session-open')
      .map(record => record.sessionId))
    expect(sessionsBefore.size, 'the HTTP fixture opened no real session').toBeGreaterThan(0)
    const httpProbeBefore = readRecords(fixtures.http.logPath)
      .filter(record => record.event === 'tools/list').length
    await client.press('p')
    await waitForScreenText(client, 'Probe passed', 'the HTTP probe result')
    const httpProbeDeadline = Date.now() + 30_000
    while (readRecords(fixtures.http.logPath).filter(record => record.event === 'tools/list').length <= httpProbeBefore) {
      if (Date.now() >= httpProbeDeadline) throw new Error('the HTTP probe issued no new real tools/list')
      await sleep(100)
    }
    await waitForRecord(fixtures.http.logPath,
      record => record.event === 'tools/list', 'the HTTP fixture listed its tools')
    await client.press('x')
    await waitForScreenText(client, `Restart server ${MCP_HTTP}.`, 'the HTTP restart confirmation')
    await client.press('y')
    await waitForScreenText(client, 'Restart settled · awaiting connected status', 'the HTTP restart settlement')
    await waitForScreenText(client, 'State: Connected', 'the restarted HTTP connection')
    const newSession = await waitForRecord(fixtures.http.logPath,
      record => record.event === 'session-open'
        && typeof record.sessionId === 'string' && !sessionsBefore.has(record.sessionId),
      'the restarted HTTP session')
    expect(typeof newSession.sessionId, 'the restarted HTTP session identity').toBe('string')
    // The pinned SDK's Streamable HTTP close aborts the transport without a
    // session DELETE, so the fixture-owned terminal observable is the new
    // session serving tools plus the old session receiving no later traffic.
    await waitForRecord(fixtures.http.logPath,
      record => record.event === 'tools/list' && record.sessionId === newSession.sessionId,
      'the restarted HTTP session listing tools')
    const recordsAfterRestart = readRecords(fixtures.http.logPath)
    const oldSessionTraffic = recordsAfterRestart.filter(record => record.event === 'request'
      && typeof record.sessionId === 'string' && sessionsBefore.has(record.sessionId)
      && typeof record.time === 'number' && typeof newSession.time === 'number'
      && record.time > newSession.time)
    expect(oldSessionTraffic, 'the retired HTTP session received traffic after the new session opened').toEqual([])

    // ── Disabled entry: still probeable, but the steady state stays Disabled
    await openServerRow(client, MCP_DISABLED, 'disabled')
    await waitForState(client, 'Disabled', 'disabled entry')
    await client.press('p')
    await waitForScreenText(client, 'Probe passed', 'the disabled entry probe result')
    await waitForState(client, 'Disabled', 'disabled entry after probe')

    // ── Missing credential: a real Host refusal, never a leaked secret ──
    await openServerRow(client, MCP_CREDENTIALS, 'credentials')
    await waitForState(client, 'Waiting credentials', 'credential entry')
    await client.press('p')
    const credentialFrame = await waitForScreenPattern(client,
      /Probe (refused|unavailable|failed)/u, 'the credential probe refusal')
    expect(credentialFrame, 'the missing credential was not reported as missing').toContain('is not configured')
    expect(credentialFrame, 'the credential refusal leaked a resolved secret')
      .not.toMatch(/(?:sk-[A-Za-z0-9]|Bearer\s|authorization:\s)/iu)
    expect(credentialFrame, 'a credential refusal must not be reported as a pass').not.toContain('Probe passed')

    // ── Failing entry: its own state, never hidden and never successful ──
    await openServerRow(client, MCP_FAIL, 'fail')
    await waitForScreenPattern(client, /State: (Failed|Reconnect disabled)/u, 'the failing entry state')
    await waitForRecord(fixtures.stdio.logPath,
      record => record.event === 'exit' && record.mode === 'fail' && record.code === 1,
      'the failing fixture process exit')
    await client.press('p')
    await waitForScreenPattern(client, /Probe failed at/u, 'the failing entry probe result')

    // ── Reconnect budget: one bounded attempt, then a real give-up ───────
    await openServerRow(client, MCP_GIVE_UP, 'give-up')
    await waitForScreenPattern(client, /State: Failed \(gave up\)/u, 'the give-up state')
    const giveUpStarts = readRecords(fixtures.stdio.logPath)
      .filter(record => record.event === 'start' && record.mode === 'give-up')
    expect(giveUpStarts.length, 'the give-up fixture never ran a real bounded reconnect').toBeGreaterThan(0)
    // The manager opens one connection lifecycle at Host start and one for the
    // Settings watch; each shares a maxAttempts=1 outage budget (initial + one
    // retry), so the fixed upper bound is 2 lifecycles x 2 attempts.
    expect(giveUpStarts.length, 'the give-up fixture exceeded its configured reconnect budget').toBeLessThanOrEqual(4)

    // ── Non-closing transport: the official manager must not claim success
    await openServerRow(client, MCP_NONCLOSING, 'nonclosing')
    await waitForState(client, 'Connected', 'the non-closing transport baseline')
    const nonclosingStart = await waitForRecord(fixtures.stdio.logPath,
      record => record.event === 'start' && record.mode === 'nonclosing',
      'the non-closing fixture process')
    expect(typeof nonclosingStart.pid, 'the non-closing fixture has no PID').toBe('number')
    await client.press('p')
    const nonclosingFrame = await waitForScreenPattern(client,
      /State: Failed \(unclosed generation\)|cleanup not confirmed|Probe outcome unconfirmed/u,
      'the non-closing cleanup failure')
    expect(nonclosingFrame, 'a non-closing probe was reported as a pass').not.toContain('Probe passed')
    const nonclosingPid = nonclosingStart.pid!
    expect(typeof nonclosingPid, 'the non-closing fixture has no real process identity').toBe('number')
    expect(nonclosingPid, 'the non-closing fixture shares the Host PID').not.toBe(hostPid)

    // ── Plugin-owned registration: no configuration action, real revoke ──
    await openServerRow(client, MCP_PLUGIN, 'plugin')
    await waitForScreenText(client, 'Source: Plugin-owned', 'the plugin-owned source')
    await waitForState(client, 'Connected', 'the plugin-owned server')
    await waitForRecord(fixtures.pluginLogPath, record => record.event === 'plugin-initialize',
      'the plugin-owned server initialize')
    const pluginFrame = await client.text()
    for (const action of ['Edit [E]', 'Delete [D]', 'Reset [U]']) {
      expect(pluginFrame, `a plugin-owned server exposes ${action}`).not.toContain(action)
    }
    const userPatch = join(scene.installation.profileDir, 'cordis.patch.yml')
    const userPatchBefore = existsSync(userPatch) ? readFileSync(userPatch, 'utf8') : undefined
    expect((await client.text()).includes('Saved configuration: User-added'),
      'a plugin registration has no configuration provenance').toBe(false)
    for (const key of ['e', 't', 'd', 'u']) {
      await client.press(key)
      await sleep(200)
    }
    const userPatchAfter = existsSync(userPatch) ? readFileSync(userPatch, 'utf8') : undefined
    expect(userPatchAfter, 'a plugin-owned server must never trigger a configuration write').toBe(userPatchBefore)
    expect((await client.text()).includes('Saving configuration'),
      'a plugin-owned server must never start a configuration write').toBe(false)

    writeFileSync(fixtures.unregisterPath!, '1\n', { mode: 0o600 })
    await waitForRecord(fixtures.pluginLogPath, record => record.event === 'plugin-exit',
      'the plugin-owned connection terminal')
    let pluginGone = false
    const pluginDeadline = Date.now() + 60_000
    while (Date.now() < pluginDeadline) {
      if (!(await client.text()).includes(MCP_PLUGIN)) {
        pluginGone = true
        break
      }
      await sleep(100)
    }
    expect(pluginGone, 'the revoked plugin-owned row was never removed from the manager roster').toBe(true)

    // ── Healthy entry survives the revoke and the Web toggle ────────────
    await openServerRow(client, MCP_STDIO, 'stdio after revoke')
    await waitForState(client, 'Connected', 'the healthy server after revoke')
    await client.press('p')
    await waitForScreenText(client, 'Probe passed', 'the healthy probe after revoke')
    await leaveMcpPage(client, 'MCP lifecycle')
    const beforeWeb = await managerRow(scene, host, 'before web')
    const enabled = await scene.webCli('enable')
    expect(enabled.exit, 'the Web enable exit').toEqual({ code: 0, signal: null })
    expect(enabled.stdout, 'the Web enable output').toBe('web=enabled\n')
    const duringWeb = await scene.hostStatus(host)
    expect(duringWeb.localHost?.hostPid, 'the Web enable replaced the Host PID').toBe(hostPid)
    expect((await managerRow(scene, host, 'during web')).fiberUid,
      'enabling Web re-mounted the shared mcp-manager row').toBe(beforeWeb.fiberUid)
    const disabledWeb = await scene.webCli('disable')
    expect(disabledWeb.exit, 'the Web disable exit').toEqual({ code: 0, signal: null })
    expect(disabledWeb.stdout, 'the Web disable output').toBe('web=disabled\n')
    expect((await managerRow(scene, host, 'after web')).fiberUid,
      'disabling Web replaced the shared mcp-manager fiber').toBe(beforeWeb.fiberUid)
    await openServerRow(client, MCP_STDIO, 'stdio after web toggle')
    await waitForState(client, 'Connected', 'the healthy server after the Web toggle')
    await leaveMcpPage(client, 'MCP lifecycle after web toggle')

    // ── Normal client exit, Host shutdown and every owned child terminal ─
    const stoppedHttp = await scene.stopMcpFixtures()
    expect(stoppedHttp.http?.closed, 'the HTTP fixture closed through its real close path').toBe(true)
    expect(stoppedHttp.http?.exit, 'the HTTP fixture exit').toEqual({ code: 0, signal: null })
    // The restart may retry once; bind the Host-stop terminal to the process
    // that is ACTUALLY live immediately before the stop, never a transient.
    const liveHealthy = readRecords(fixtures.stdio.logPath)
      .filter(record => record.event === 'start' && record.mode === 'healthy'
        && typeof record.pid === 'number' && processAlive(record.pid))
      .at(-1)
    expect(liveHealthy, 'no live healthy stdio process before Host stop').toBeTruthy()
    const liveHealthyPid = liveHealthy!.pid as number
    await client.exitGracefully()
    client = undefined
    const stopStartedAt = Date.now()
    await scene.stopHost(host)
    host = undefined
    await waitForProcessGone(nonclosingPid, 'the non-cooperative MCP fixture')
    await waitForRecord(fixtures.stdio.logPath,
      record => record.pid === liveHealthyPid
        && (record.event === 'sigterm' || record.event === 'eof')
        && typeof record.time === 'number' && record.time >= stopStartedAt,
      'the exact live stdio process terminal close')
  } finally {
    if (client !== undefined) {
      await leaveMcpPage(client, 'MCP lifecycle failure teardown').catch(() => undefined)
    }
    await scene.dispose()
  }
})
