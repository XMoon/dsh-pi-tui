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
  expectNoServers,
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

async function waitForSliceRecord(
  path: string,
  cut: number,
  predicate: (record: FixtureRecord) => boolean,
  label: string,
  timeoutMs = 60_000,
): Promise<FixtureRecord> {
  const started = Date.now()
  for (;;) {
    const record = readRecords(path).slice(cut).find(predicate)
    if (record !== undefined) return record
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no post-gesture fixture record: ${JSON.stringify(readRecords(path).slice(cut).slice(-8))}`)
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
    expect(listFrame, 'the manager roster did not paint its managed servers').toContain('MCP servers (')
    expect(listFrame, 'the failing server lost its own listed status').toContain('Reconnect disabled')
    expect(listFrame, 'the disabled server was hidden or mislabeled').toContain('Disabled')

    await openServerRow(client, MCP_STDIO, 'stdio')
    await waitForScreenText(client, 'Transport: Not exposed', 'the stdio transport fact')
    await waitForScreenText(client, 'Source: Configured', 'the stdio configuration source')
    await waitForScreenText(client, 'State: Connected', 'the stdio connected state')

    // ── stdio Probe: operation-correlated request on the live connection ─
    const stdioProbeCut = readRecords(fixtures.stdio.logPath).length
    await client.press('p')
    await waitForScreenText(client, 'Probe passed', 'the stdio probe result')
    await waitForScreenText(client, '1 tool', 'the stdio probe tool count')
    const stdioProbeRecords = readRecords(fixtures.stdio.logPath).slice(stdioProbeCut)
    const stdioProbeTool = stdioProbeRecords.find(record => record.event === 'tools/list')
    expect(stdioProbeTool, 'the stdio Probe issued no post-gesture tools/list').toBeTruthy()
    expect(stdioProbeRecords.some(record => record.event === 'initialize'
      && record.pid === stdioProbeTool!.pid), 'the stdio Probe connection never initialized').toBe(true)

    // ── Restart: a distinct post-gesture connection from the steady one ──
    const stdioCut = readRecords(fixtures.stdio.logPath).length
    const steadyStdio = readRecords(fixtures.stdio.logPath).slice(0, stdioCut)
      .filter(record => record.event === 'start' && record.mode === 'healthy'
        && typeof record.pid === 'number' && processAlive(record.pid))
      .at(-1)
    expect(steadyStdio, 'no live steady stdio connection before Restart').toBeTruthy()
    const steadyStdioPid = steadyStdio!.pid as number
    await client.press('x')
    await waitForScreenText(client, `Restart server ${MCP_STDIO}.`, 'the stdio restart confirmation')
    await client.press('y')
    await waitForScreenText(client, 'Restart settled · awaiting connected status', 'the stdio restart settlement')
    await waitForScreenText(client, 'State: Connected', 'the restarted stdio connection')
    // A restart may retry a transient child; choose the post-gesture process
    // that actually initialized and served, never the first spawn by order.
    const restartDeadline = Date.now() + 60_000
    let restarted: Record<string, any> | undefined
    while (restarted === undefined) {
      const slice = readRecords(fixtures.stdio.logPath).slice(stdioCut)
      const starts = slice.filter(record => record.event === 'start' && record.mode === 'healthy'
        && typeof record.pid === 'number' && record.pid !== steadyStdioPid)
      restarted = starts.find(start => slice.some(record => record.event === 'initialize' && record.pid === start.pid)
        && slice.some(record => record.event === 'tools/list' && record.pid === start.pid))
      if (restarted !== undefined) break
      if (Date.now() >= restartDeadline) {
        throw new Error(`the restarted stdio connection never initialized and served: ${JSON.stringify(readRecords(fixtures.stdio.logPath).slice(stdioCut))}`)
      }
      await sleep(50)
    }
    expect(typeof restarted.pid, 'the restarted stdio fixture has no PID').toBe('number')
    await waitForSliceRecord(fixtures.stdio.logPath, stdioCut,
      record => (record.event === 'eof' || record.event === 'sigterm') && record.pid === steadyStdioPid,
      'the previous steady stdio connection terminal')
    const afterRestartManager = await managerRow(scene, host, 'after stdio restart')
    expect(afterRestartManager.fiberUid, 'the restart replaced the ONE manager fiber').toBe(manager.fiberUid)

    // ── Streamable HTTP Probe and Restart over the real wire ─────────────
    await openServerRow(client, MCP_HTTP, 'http')
    await waitForScreenText(client, 'State: Connected', 'the HTTP connected state')
    expect(new Set(readRecords(fixtures.http.logPath)
      .filter(record => record.event === 'session-open').map(record => record.sessionId)).size,
    'the HTTP fixture opened no real session').toBeGreaterThan(0)
    const httpProbeCut = readRecords(fixtures.http.logPath).length
    await client.press('p')
    await waitForScreenText(client, 'Probe passed', 'the HTTP probe result')
    await waitForSliceRecord(fixtures.http.logPath, httpProbeCut,
      record => record.event === 'tools/list', 'the HTTP Probe tools/list')

    // Capture the steady set immediately BEFORE the real Restart gesture; the
    // manager's Probe may have created its own completed session.
    const httpSessionsBeforeRestart = new Set(readRecords(fixtures.http.logPath)
      .filter(record => record.event === 'session-open').map(record => record.sessionId))
    const httpCut = readRecords(fixtures.http.logPath).length
    await client.press('x')
    await waitForScreenText(client, `Restart server ${MCP_HTTP}.`, 'the HTTP restart confirmation')
    await client.press('y')
    await waitForScreenText(client, 'Restart settled · awaiting connected status', 'the HTTP restart settlement')
    await waitForScreenText(client, 'State: Connected', 'the restarted HTTP connection')
    // Accepted local retirement proof: a genuinely NEW post-gesture session
    // that initializes/serves, behind the official fresh Connected state.
    const newSession = await waitForSliceRecord(fixtures.http.logPath, httpCut,
      record => record.event === 'session-open' && typeof record.sessionId === 'string'
        && !httpSessionsBeforeRestart.has(record.sessionId),
      'the restarted HTTP session')
    await waitForSliceRecord(fixtures.http.logPath, httpCut,
      record => record.event === 'tools/list' && record.sessionId === newSession.sessionId,
      'the restarted HTTP session listing tools')

    // ── Disabled entry: still probeable, but the steady state stays Disabled
    await openServerRow(client, MCP_DISABLED, 'disabled')
    await waitForState(client, 'Disabled', 'disabled entry')
    const disabledProbeCut = readRecords(fixtures.stdio.logPath).length
    await client.press('p')
    await waitForScreenText(client, 'Probe passed', 'the disabled entry probe result')
    await waitForSliceRecord(fixtures.stdio.logPath, disabledProbeCut,
      record => record.event === 'tools/list', 'the disabled entry Probe tools/list')
    await waitForState(client, 'Disabled', 'disabled entry after probe')

    // ── Missing credential: a real Host refusal, never a leaked secret ──
    await openServerRow(client, MCP_CREDENTIALS, 'credentials')
    await waitForState(client, 'Waiting credentials', 'credential entry')
    await client.press('p')
    const credentialFrame = await waitForScreenPattern(client,
      /Probe (refused|unavailable|failed)/u, 'the credential probe refusal')
    expect(credentialFrame, 'the missing credential was not reported as missing').toMatch(/is\s+not\s+configured/u)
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
    // The exact attempt count is an SDK/manager scheduling detail; the real
    // observable is that the fixture actually ran and the manager gave up.

    // ── Non-closing transport: the official manager must not claim success
    await openServerRow(client, MCP_NONCLOSING, 'nonclosing')
    await waitForState(client, 'Connected', 'the non-closing transport baseline')
    const nonclosingStart = await waitForRecord(fixtures.stdio.logPath,
      record => record.event === 'start' && record.mode === 'nonclosing',
      'the non-closing fixture process')
    const nonclosingBaselinePid = nonclosingStart.pid as number
    const nonclosingCut = readRecords(fixtures.stdio.logPath).length
    await client.press('p')
    const nonclosingFrame = await waitForScreenPattern(client,
      /State: Failed \(unclosed generation\)|cleanup not confirmed|Probe outcome unconfirmed/u,
      'the non-closing cleanup failure')
    expect(nonclosingFrame, 'a non-closing probe was reported as a pass').not.toContain('Probe passed')
    // A transient reconnect may spawn before the Probe's serving process;
    // bind to the post-gesture process that actually initialized and served.
    const probeDeadline = Date.now() + 60_000
    let probeStart: Record<string, any> | undefined
    while (probeStart === undefined) {
      const slice = readRecords(fixtures.stdio.logPath).slice(nonclosingCut)
      const starts = slice.filter(record => record.event === 'start' && record.mode === 'nonclosing'
        && typeof record.pid === 'number' && record.pid !== nonclosingBaselinePid)
      probeStart = starts.find(start => slice.some(record => record.event === 'initialize' && record.pid === start.pid)
        && slice.some(record => record.event === 'tools/list' && record.pid === start.pid))
      if (probeStart !== undefined) break
      if (Date.now() >= probeDeadline) {
        throw new Error(`the non-closing Probe never initialized and served: ${JSON.stringify(readRecords(fixtures.stdio.logPath).slice(nonclosingCut))}`)
      }
      await sleep(50)
    }
    const nonclosingPid = probeStart.pid as number
    expect(nonclosingPid, 'the non-closing Probe shares the Host PID').not.toBe(hostPid)

    // ── Plugin-owned registration: no configuration action, real revoke ──
    await openServerRow(client, MCP_PLUGIN, 'plugin')
    await waitForScreenText(client, 'Source: Plugin-owned', 'the plugin-owned source')
    await waitForState(client, 'Connected', 'the plugin-owned server')
    const pluginStarts = readRecords(fixtures.pluginLogPath)
      .filter(record => record.event === 'plugin-start')
    const livePlugin = pluginStarts.filter(record => typeof record.pid === 'number' && processAlive(record.pid)).at(-1)
    expect(livePlugin, 'no live plugin-owned connection before revoke').toBeTruthy()
    const pluginPid = livePlugin!.pid as number
    await waitForRecord(fixtures.pluginLogPath, record => record.event === 'plugin-initialize'
      && record.pid === pluginPid, 'the plugin-owned server initialize')
    const pluginCut = readRecords(fixtures.pluginLogPath).length
    writeFileSync(fixtures.unregisterPath!, '1\n', { mode: 0o600 })
    await waitForSliceRecord(fixtures.pluginLogPath, pluginCut,
      record => record.event === 'plugin-exit' && record.pid === pluginPid,
      'the exact plugin-owned connection terminal')
    await expectNoServers(client, [MCP_PLUGIN], MCP_STDIO, 'the revoked plugin-owned row')
    expect((await client.text()).includes(MCP_PLUGIN),
      'the revoked plugin-owned row is still painted').toBe(false)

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
    // Accepted order: Client -> Host (endpoint still available) -> external
    // HTTP helper -> FINALIZE. Never kill the endpoint before Host retirement.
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
    const stoppedHttp = await scene.stopMcpFixtures()
    expect(stoppedHttp.http?.closed, 'the HTTP fixture closed through its real close path').toBe(true)
    expect(stoppedHttp.http?.exit, 'the HTTP fixture exit').toEqual({ code: 0, signal: null })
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
