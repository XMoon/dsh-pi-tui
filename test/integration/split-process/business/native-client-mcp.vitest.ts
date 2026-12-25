/**
 * Installed-package Split-process proof for the Native Client Host MCP manager
 * surface.
 *
 * REAL: the packed `@xmoon76/dsh-pi-tui/native-client` entry, a real Host over
 * local/3, the official generated `mcpManager` namespace and the real MCP
 * manager lifecycle fixtures (stdio, Streamable HTTP, disabled, plugin-owned,
 * non-closing). ABSENT: a physical terminal.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import {
  createSplitProcessScene,
  type SplitProcessHostHandle,
  type SplitProcessMcpFixtureFacts,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import {
  MCP_DISABLED,
  MCP_HTTP,
  MCP_NONCLOSING,
  MCP_PLUGIN,
  MCP_STDIO,
} from '../../../support/split-process-mcp-ui.ts'
import type {
  NativeAttachOptions,
  NativeClient,
  NativeMcpServerView,
} from '../../../../src/app/remote-process/native-client.ts'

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

async function waitForSliceRecord(
  path: string,
  cut: number,
  predicate: (record: FixtureRecord) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<FixtureRecord> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const record = readRecords(path).slice(cut).find(predicate)
    if (record !== undefined) return record
    if (Date.now() >= deadline) {
      throw new Error(`${label}: no matching fixture record: ${JSON.stringify(readRecords(path).slice(cut).slice(-8))}`)
    }
    await sleep(50)
  }
}

function preserveNativeEnvironment(): () => void {
  const saved = {
    HOME: process.env.HOME,
    DSH_HOME: process.env.DSH_HOME,
    SPLIT_PROCESS_DSH_ANCHOR: process.env.SPLIT_PROCESS_DSH_ANCHOR,
  }
  return () => {
    if (saved.HOME === undefined) delete process.env.HOME
    else process.env.HOME = saved.HOME
    if (saved.DSH_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved.DSH_HOME
    if (saved.SPLIT_PROCESS_DSH_ANCHOR === undefined) delete process.env.SPLIT_PROCESS_DSH_ANCHOR
    else process.env.SPLIT_PROCESS_DSH_ANCHOR = saved.SPLIT_PROCESS_DSH_ANCHOR
  }
}

function installEnv(scene: SplitProcessScene): void {
  process.env.HOME = scene.installation.base.env.HOME
  process.env.DSH_HOME = scene.installation.dshHome
  process.env.SPLIT_PROCESS_DSH_ANCHOR = scene.installation.anchor
}

async function loadInstalledNative(scene: SplitProcessScene): Promise<
  (options: NativeAttachOptions) => Promise<NativeClient>
> {
  installEnv(scene)
  const entry = join(scene.installation.profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui', 'dist', 'native-client.mjs')
  expect(existsSync(entry), `installed Native entry is absent: ${entry}`).toBe(true)
  const module = await import(pathToFileURL(entry).href) as {
    attachNativeClient: (options: NativeAttachOptions) => Promise<NativeClient>
  }
  return module.attachNativeClient
}

function rowOf(roster: readonly NativeMcpServerView[], name: string): NativeMcpServerView | undefined {
  return roster.find(row => row.name === name)
}

function summarize(value: unknown): string {
  return JSON.stringify(value)
}

async function waitForRoster(
  client: NativeClient,
  predicate: (roster: readonly NativeMcpServerView[]) => boolean,
  label: string,
  timeoutMs = 180_000,
): Promise<readonly NativeMcpServerView[]> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  for (;;) {
    const result = await client.listMcpServers()
    last = result
    if (result.kind === 'ok' && predicate(result.value)) return result.value
    if (Date.now() >= deadline) throw new Error(`${label}: last roster read ${summarize(last)}`)
    await sleep(50)
  }
}

test('installed Native Client manages the real Host MCP manager roster, probe and restart', { timeout: 1_200_000 }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let client: NativeClient | undefined
  try {
    const fixtures: SplitProcessMcpFixtureFacts = await scene.prepareMcpFixtures('lifecycle')
    const attachNativeClient = await loadInstalledNative(scene)
    host = await scene.startHost({ scenario: 'mcp-server-lifecycle' })
    installEnv(scene)
    client = await attachNativeClient({
      dshAnchor: scene.installation.anchor,
      profile: 'pi-tui',
      expectedScopeId: scene.scope.scopeId,
      expectedInstanceId: host.ready.localHost.instanceId,
    })

    const initialRoster = await waitForRoster(client, roster =>
      rowOf(roster, MCP_STDIO)?.status.state === 'connected'
      && rowOf(roster, MCP_HTTP)?.status.state === 'connected'
      && rowOf(roster, MCP_DISABLED)?.status.state === 'disabled'
      && rowOf(roster, MCP_PLUGIN)?.status.state === 'connected', 'initial managed roster')

    const stdio = rowOf(initialRoster, MCP_STDIO)
    const http = rowOf(initialRoster, MCP_HTTP)
    const disabled = rowOf(initialRoster, MCP_DISABLED)
    const plugin = rowOf(initialRoster, MCP_PLUGIN)
    assert.ok(stdio !== undefined && http !== undefined && disabled !== undefined && plugin !== undefined)
    expect(stdio.configured).toBe(true)
    expect(http.configured).toBe(true)
    expect(disabled.configured).toBe(true)
    expect(plugin.configured, 'a plugin-registered entry is an effective configured entry').toBe(true)
    expect(stdio.status.state).toBe('connected')
    if (stdio.status.state === 'connected') expect(stdio.status.toolCount).toBeGreaterThan(0)
    expect(disabled.status).toEqual({ state: 'disabled' })
    expect(plugin.status.state).toBe('connected')

    // The public DTO carries no OAuth attempt, configuration source or secrets.
    for (const row of initialRoster) {
      expect(Object.keys(row).sort()).toEqual(['configured', 'name', 'status'])
      expect('authorization' in row).toBe(false)
    }
    expect(JSON.stringify(initialRoster)).not.toContain(fixtures.stdio.command)
    expect(JSON.stringify(initialRoster)).not.toContain('authorizationUrl')

    // Real independent Host probes: stdio and Streamable HTTP both list tools.
    for (const name of [MCP_STDIO, MCP_HTTP] as const) {
      const result = await client.probeMcpServer(name)
      expect(result.kind, `${name}: ${summarize(result)}`).toBe('ok')
      if (result.kind !== 'ok') continue
      expect(result.value.ok, `${name}: ${summarize(result.value)}`).toBe(true)
      expect(result.value.closeConfirmed).toBe(true)
      if (result.value.ok) {
        expect(result.value.toolNames).toContain('echo')
        expect(result.value.toolNames.length).toBeGreaterThan(0)
      }
    }

    // The non-closing transport reports an honest independent cleanup failure.
    const nonclosing = await client.probeMcpServer(MCP_NONCLOSING)
    expect(nonclosing.kind, summarize(nonclosing)).toBe('ok')
    if (nonclosing.kind === 'ok') {
      expect(nonclosing.value.closeConfirmed).toBe(false)
      expect(nonclosing.value.cleanupError).toBeTruthy()
    }

    // The Host judges the name directly: no pre-read roster gate.
    const unknownProbe = await client.probeMcpServer('x6-unknown-server')
    expect(unknownProbe.kind, summarize(unknownProbe)).not.toBe('ok')
    if (unknownProbe.kind !== 'ok') {
      expect(['rejected', 'unavailable']).toContain(unknownProbe.kind)
      expect(unknownProbe.code.length).toBeGreaterThan(0)
      expect(unknownProbe.message.length).toBeLessThanOrEqual(300)
    }

    // One Host restart intent, then observe the real replacement connection.
    const stdioCut = readRecords(fixtures.stdio.logPath).length
    const previousPids = new Set(readRecords(fixtures.stdio.logPath)
      .filter(record => record.event === 'start' && record.mode === 'healthy')
      .map(record => record.pid))
    const restart = await client.restartMcpServer(MCP_STDIO)
    expect(restart, summarize(restart)).toEqual({ kind: 'accepted', value: undefined })
    const restarted = await waitForSliceRecord(
      fixtures.stdio.logPath,
      stdioCut,
      record => record.event === 'start' && record.mode === 'healthy'
        && typeof record.pid === 'number' && !previousPids.has(record.pid),
      'the restarted stdio connection',
    )
    expect(typeof restarted.pid).toBe('number')
    const afterRestart = await waitForRoster(client, roster =>
      rowOf(roster, MCP_STDIO)?.status.state === 'connected', 'stdio connected after restart')
    expect(rowOf(afterRestart, MCP_STDIO)?.status.state).toBe('connected')

    const unknownRestart = await client.restartMcpServer('x6-unknown-server')
    expect(unknownRestart.kind, summarize(unknownRestart)).not.toBe('accepted')
    if (unknownRestart.kind !== 'accepted') expect(unknownRestart.code.length).toBeGreaterThan(0)

    // A pre-aborted signal never dispatches any of the three operations.
    const preAborted = new AbortController()
    preAborted.abort(new Error('x6 pre-aborted MCP signal'))
    expect((await client.listMcpServers({ signal: preAborted.signal })).kind).toBe('not-dispatched')
    expect((await client.probeMcpServer(MCP_STDIO, { signal: preAborted.signal })).kind).toBe('not-dispatched')
    expect((await client.restartMcpServer(MCP_STDIO, { signal: preAborted.signal })).kind).toBe('not-dispatched')

    // Closed root: all three operations return closed without touching the Host.
    const closing = client
    client = undefined
    await closing.close()
    expect((await closing.listMcpServers()).kind).toBe('closed')
    expect((await closing.probeMcpServer(MCP_STDIO)).kind).toBe('closed')
    expect((await closing.restartMcpServer(MCP_STDIO)).kind).toBe('closed')
  } finally {
    try {
      await client?.close()
    } catch {
      // Primary failure keeps priority over an already-closed cleanup.
    }
    restoreEnv()
    await scene.dispose()
  }
})
