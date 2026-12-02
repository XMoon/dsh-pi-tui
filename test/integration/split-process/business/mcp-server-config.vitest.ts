/**
 * MCP server configuration: the official Settings CRUD loop over ONE real Host.
 *
 * The inherited server lives in a private LOW-layer bundle installed below the
 * USER patch; every later write is a real Settings page gesture persisted by
 * the official revision-checked mutation. Two real Clients prove the stale
 * winner/loser fence, and the parsed USER patch is read as the durable sink
 * (never a second configuration API).
 *
 * Evidence level: real installed candidate Host, two real surface Clients, the
 * real Settings page, the official ConfigEditor/USER patch and the manager's
 * own watch.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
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
  MCP_PLUGIN,
  backToMcpList,
  expectNoServer,
  focusFormRow,
  leaveMcpPage,
  openConfigurationForm,
  openMcpPage,
  openServerRow,
  settingsDocumentPath,
  userMcpConfig,
  userMcpServerNames,
  waitForSaved,
  waitForScreenPattern,
  waitForScreenText,
  waitForState,
} from '../../../support/split-process-mcp-ui.ts'

const INHERITED = 'inherited-fixture'
const USER_STDIO = 'user-stdio'
const USER_HTTP = 'user-http'

function clientDirectories(scene: SplitProcessScene, label: string): { cwd: string; home: string } {
  const root = join(scene.workDir, 'clients', label)
  const cwd = join(root, 'cwd')
  const home = join(root, 'home')
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { cwd, home }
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

/** Read the Supervisor-owned fixture JSONL log (one record per line). */
function readRecords(logPath: string): Array<Record<string, any>> {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, 'utf8').split('\n').filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as Record<string, any>)
}

async function waitForRecord(
  logPath: string,
  predicate: (record: Record<string, any>) => boolean,
  label: string,
  timeoutMs = 60_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const found = readRecords(logPath).find(predicate)
    if (found !== undefined) return found
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: the expected fixture record was not observed`)
    await sleep(100)
  }
}

async function waitForSliceRecord(
  logPath: string,
  cut: number,
  predicate: (record: Record<string, any>) => boolean,
  label: string,
  timeoutMs = 60_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const found = readRecords(logPath).slice(cut).find(predicate)
    if (found !== undefined) return found
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no post-cut fixture record: ${JSON.stringify(readRecords(logPath).slice(cut).slice(-6))}`)
    }
    await sleep(100)
  }
}

async function waitForCondition(label: string, predicate: () => Promise<boolean>, timeoutMs = 120_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (await predicate()) return
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: the expected condition was not observed`)
    await sleep(100)
  }
}

function focusedLabel(frame: string): string | undefined {
  const match = /> ([^:\n]+):/u.exec(frame)
  return match === null ? undefined : (match[1] ?? '').trim()
}

async function focusFormRowUp(client: SplitProcessClient, label: string, where: string): Promise<void> {
  for (let step = 0; step < 24; step += 1) {
    const current = focusedLabel(await client.text())
    if (current !== undefined && current.startsWith(label)) return
    await client.press('Up')
    await sleep(120)
  }
  throw new Error(`${where}: the form row ${JSON.stringify(label)} was never focused upward:\n${await client.text()}`)
}

function expectedUserServers(profileDir: string): Record<string, any> {
  const config = userMcpConfig(profileDir)
  const servers = config?.servers
  expect(servers, 'the USER patch must hold an mcp-manager.servers object for this assertion').toBeTruthy()
  return servers as Record<string, any>
}

/** Type one field value: activate the input, clear it, type and commit. */
async function enterFieldValue(client: SplitProcessClient, value: string, label: string): Promise<void> {
  await client.press('Enter')
  await sleep(150)
  await client.press('Ctrl+U')
  await sleep(60)
  if (value !== '') await client.type(value)
  await sleep(80)
  await client.press('Enter')
  await sleep(150)
  void label
}

/** Fill the required stdio Add form for the healthy fixture. */
async function fillStdioIdentity(client: SplitProcessClient, fixtures: SplitProcessMcpFixtureFacts, name: string): Promise<void> {
  await enterFieldValue(client, name, 'stdio name')
  await focusFormRow(client, 'Command', 'stdio command')
  await enterFieldValue(client, fixtures.stdio.command, 'stdio command value')
  for (let index = 0; index < fixtures.stdio.args.healthy.length; index += 1) {
    if (index === 0) {
      await focusFormRow(client, 'Arguments', 'stdio arguments row')
    } else {
      await focusFormRowUp(client, 'Arguments', 'stdio arguments row')
    }
    await client.press('Enter')
    await sleep(250)
    await focusFormRow(client, `Arg ${String(index + 1)}`, `stdio argument ${String(index + 1)}`)
    await enterFieldValue(client, fixtures.stdio.args.healthy[index]!, `stdio argument ${String(index + 1)} value`)
  }
}

/** Save the current form through the external-command disclosure. */
async function saveStdioForm(client: SplitProcessClient, expectedName: string, label: string): Promise<void> {
  await client.press('s')
  await waitForScreenPattern(client, /can execute an external command/u, `${label} external-command disclosure`)
  await waitForScreenPattern(client, new RegExp(`Save server ${expectedName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\.`, 'u'),
    `${label} exact-server confirmation`)
  await client.press('y')
  await waitForSaved(client, label)
}

test('the settings page persists inherited and user MCP servers and refuses a stale two-client save', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let clientA: SplitProcessClient | undefined
  let clientB: SplitProcessClient | undefined
  try {
    const fixtures: SplitProcessMcpFixtureFacts = await scene.prepareMcpFixtures('configuration')
    const inherited = fixtures.inherited
    expect(inherited, 'the configuration fixture set has no inherited bundle facts').toBeTruthy()
    expect(inherited!.userKeysBefore, 'the USER layer originally held the inherited target').not.toContain(inherited!.serverName)
    expect(inherited!.defaultKeys, 'the default composition did not include the inherited fixture').toContain(inherited!.serverName)
    expect(inherited!.effectiveKeys, 'the effective composition did not include the inherited fixture').toContain(inherited!.serverName)
    const profileDir = realpathSync(scene.installation.profileDir)
    expect(settingsDocumentPath(profileDir), 'the USER patch is not the active profile document')
      .toBe(inherited!.userPatchPath)

    host = await scene.startHost({ scenario: 'mcp-server-config' })
    const hostPid = host.ready.localHost?.hostPid
    expect(typeof hostPid, 'the Host has no real business PID').toBe('number')
    const managerFiber = (await scene.hostStatus(host)).entries
      .find((entry: Record<string, any>) => entry.id === 'mcp-manager')?.fiberUid
    expect(Number.isInteger(managerFiber), 'the Host has no live mcp-manager fiber').toBe(true)

    const dirsA = clientDirectories(scene, 'mcp-config-a')
    const dirsB = clientDirectories(scene, 'mcp-config-b')
    clientA = await scene.startClient({ label: 'mcp-config-client-a', ...dirsA })
    clientB = await scene.startClient({ label: 'mcp-config-client-b', ...dirsB })
    expect(clientA.ready.hostPid, 'Client A authenticated a different Host').toBe(hostPid!)
    expect(clientB.ready.hostPid, 'Client B authenticated a different Host').toBe(hostPid!)

    // ── 1. Inherited, plugin-owned and their real action boundaries ──────
    await openMcpPage(clientA, 'config A')
    await waitForScreenText(clientA, 'MCP servers (', 'the manager roster')
    await openServerRow(clientA, INHERITED, 'inherited')
    await waitForScreenText(clientA, INHERITED, 'the inherited identity')
    await waitForScreenText(clientA, 'Source: Configured', 'the inherited configuration source')
    await waitForState(clientA, 'Connected', 'the inherited server')
    const inheritedFrame = await clientA.text()
    expect(inheritedFrame, 'the inherited entry lost its inherited provenance').toContain('Saved configuration: Inherited')
    expect(inheritedFrame, 'the inherited entry lost its saved transport').toContain('Saved transport: stdio')
    const userBefore = userMcpConfig(profileDir)
    const inheritedTargetKeys = userMcpConfig(profileDir)?.servers?.[INHERITED]
    expect(inheritedTargetKeys, 'the inherited entry must not be materialized in the USER layer before any write')
      .toBeUndefined()
    await clientA.press('d')
    await sleep(400)
    expect((await clientA.text()).includes(`Permanently delete server ${INHERITED}`),
      'an inherited server must offer no Delete confirmation').toBe(false)
    expect(userMcpConfig(profileDir), 'a refused inherited Delete wrote the USER patch').toEqual(userBefore)

    await openServerRow(clientA, MCP_PLUGIN, 'plugin')
    await waitForScreenText(clientA, 'Source: Plugin-owned', 'the plugin-owned source')
    await waitForState(clientA, 'Connected', 'the plugin-owned server')
    await waitForRecord(fixtures.pluginLogPath, record => record.event === 'plugin-initialize',
      'the plugin-owned server initialize')
    const pluginFrame = await clientA.text()
    for (const action of ['Edit [E]', 'Delete [D]', 'Reset [U]']) {
      expect(pluginFrame, `a plugin-owned server exposes ${action}`).not.toContain(action)
    }
    expect(pluginFrame.includes('Saved configuration: User-added'),
      'a plugin registration has no configuration provenance').toBe(false)
    const patchPath = settingsDocumentPath(profileDir)
    const userBeforePluginKeys = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : undefined
    for (const key of ['e', 't', 'd', 'u']) {
      await clientA.press(key)
      await sleep(200)
    }
    expect(existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : undefined,
      'a plugin-owned server triggered any configuration write').toBe(userBeforePluginKeys)
    expect((await clientA.text()).includes('Saving configuration'),
      'a plugin-owned server started a configuration write').toBe(false)

    // ── 2a. Add the user stdio server through the real form ─────────────
    await backToMcpList(clientA, 'add stdio')
    const healthyPidsBeforeAdd = new Set(readRecords(fixtures.stdio.logPath)
      .filter(record => record.event === 'start' && record.mode === 'healthy')
      .map(record => record.pid))
    await openConfigurationForm(clientA, 'a', 'add stdio')
    await fillStdioIdentity(clientA, fixtures, USER_STDIO)
    await saveStdioForm(clientA, USER_STDIO, 'add stdio')
    expect(userMcpServerNames(profileDir), 'the added stdio server is missing from the USER patch').toContain(USER_STDIO)
    await openServerRow(clientA, USER_STDIO, 'added stdio')
    await waitForState(clientA, 'Connected', 'the added stdio server')
    const addedStdioPids = new Set(readRecords(fixtures.stdio.logPath)
      .filter(record => record.event === 'start' && record.mode === 'healthy'
        && typeof record.pid === 'number' && !healthyPidsBeforeAdd.has(record.pid))
      .map(record => record.pid))
    expect(addedStdioPids.size, 'the added stdio server never started a real process').toBeGreaterThan(0)
    expect(readRecords(fixtures.stdio.logPath).some(record => record.event === 'initialize'
      && addedStdioPids.has(record.pid)), 'the added stdio server never initialized').toBe(true)
    const stdioEntry = expectedUserServers(profileDir)[USER_STDIO]
    expect(stdioEntry?.transport, 'the added stdio transport').toBe('stdio')
    expect(stdioEntry?.command, 'the added stdio command').toBe(fixtures.stdio.command)
    expect(stdioEntry?.args, 'the added stdio arguments').toEqual(fixtures.stdio.args.healthy)

    // ── 2b. Add the user streamable HTTP server ─────────────────────────
    await backToMcpList(clientA, 'add http')
    await openConfigurationForm(clientA, 'a', 'add http')
    await enterFieldValue(clientA, USER_HTTP, 'http name')
    await focusFormRow(clientA, 'Transport', 'http transport')
    await clientA.press('Enter')
    await sleep(300)
    await waitForScreenPattern(clientA, /Transport: streamable-http/u, 'the selected HTTP transport')
    await focusFormRow(clientA, 'URL', 'http url')
    await enterFieldValue(clientA, fixtures.http.url, 'http url value')
    await clientA.press('s')
    await waitForScreenPattern(clientA, new RegExp(`Save server ${USER_HTTP}\\.`, 'u'), 'the HTTP save confirmation')
    const disclosure = await clientA.text()
    expect(disclosure, 'the HTTP confirmation must state the external-data capability')
      .toContain('can send data to an external service')
    expect(disclosure, 'the HTTP confirmation must name its target').toContain('Target:')
    expect(disclosure, 'the HTTP confirmation must name the loopback host').toContain('127.0.0.1')
    expect(disclosure, 'the HTTP confirmation leaked a credential').not.toMatch(/credential/iu)
    await clientA.press('y')
    await waitForSaved(clientA, 'add http')
    expect(expectedUserServers(profileDir)[USER_HTTP]?.url, 'the added HTTP URL').toBe(fixtures.http.url)
    expect(readRecords(fixtures.http.logPath).some(record => record.event === 'session-open'),
      'the added HTTP server never opened a real session').toBe(true)
    await openServerRow(clientA, USER_HTTP, 'added http')
    await waitForState(clientA, 'Connected', 'the added HTTP server')

    // ── 3. Edit ONE stdio argument, then Disable/Enable ─────────────────
    await openServerRow(clientA, USER_STDIO, 'edit stdio')
    const beforeEdit = expectedUserServers(profileDir)[USER_STDIO]
    await openConfigurationForm(clientA, 'e', 'edit stdio')
    await focusFormRow(clientA, 'Arguments', 'edit arguments')
    await clientA.press('Enter')
    await sleep(250)
    // The form APPENDS a new argument row; the existing arguments are never
    // rewritten by an edit.
    await focusFormRow(clientA, `Arg ${String(beforeEdit.args.length + 1)}`, 'edit appended argument')
    await enterFieldValue(clientA, '--fixture-edited', 'edit appended argument value')
    const startsBeforeEdit = readRecords(fixtures.stdio.logPath)
      .filter(record => record.event === 'start' && record.mode === 'healthy').length
    await saveStdioForm(clientA, USER_STDIO, 'edit stdio')
    await openServerRow(clientA, USER_STDIO, 'edit connected')
    await waitForState(clientA, 'Connected', 'the edited stdio server')
    const editedStartDeadline = Date.now() + 30_000
    let editedStart: Record<string, any> | undefined
    while (Date.now() < editedStartDeadline) {
      editedStart = readRecords(fixtures.stdio.logPath)
        .filter(record => record.event === 'start' && record.mode === 'healthy'
          && Array.isArray(record.argv) && record.argv.includes('--fixture-edited')).at(-1)
      if (editedStart !== undefined
        && readRecords(fixtures.stdio.logPath).filter(record => record.event === 'start' && record.mode === 'healthy').length > startsBeforeEdit) break
      await sleep(100)
    }
    expect(editedStart, 'the edited stdio args never opened a NEW real connection').toBeTruthy()
    const afterEdit = expectedUserServers(profileDir)[USER_STDIO]
    expect(afterEdit.args, 'the edited argument did not reach the USER patch')
      .toEqual([...beforeEdit.args, '--fixture-edited'])
    expect(afterEdit.command, 'the untouched command changed').toBe(beforeEdit.command)
    expect(JSON.stringify(afterEdit), 'the edit introduced a deferred budget field').not.toMatch(/startupTimeoutMs/u)

    await openServerRow(clientA, USER_STDIO, 'toggle stdio')
    await clientA.press('t')
    await waitForScreenPattern(clientA, new RegExp(`(Disable|Enable) server ${USER_STDIO}\\.`, 'u'), 'the stdio disable confirmation')
    await clientA.press('y')
    await waitForScreenText(clientA, 'Configuration saved · the server will stop', 'the stdio disabled receipt')
    await waitForState(clientA, 'Disabled', 'the stdio disabled state')
    expect(expectedUserServers(profileDir)[USER_STDIO]?.enabled, 'the USER patch did not disable the server').toBe(false)
    await clientA.press('t')
    await waitForScreenPattern(clientA, new RegExp(`(Disable|Enable) server ${USER_STDIO}\\.`, 'u'), 'the stdio enable confirmation')
    await clientA.press('y')
    await waitForScreenText(clientA, 'Configuration saved · the server will start', 'the stdio enabled receipt')
    await waitForState(clientA, 'Connected', 'the stdio re-enabled state')
    expect(expectedUserServers(profileDir)[USER_STDIO]?.enabled, 'the USER patch did not re-enable the server').toBe(true)
    expect((await scene.hostStatus(host)).entries
      .find((entry: Record<string, any>) => entry.id === 'mcp-manager')?.fiberUid,
    'the configuration toggle replaced the ONE manager fiber').toBe(managerFiber)

    // ── 4. Inherited Disable creates a USER override; Reset restores ────
    await openServerRow(clientA, INHERITED, 'override inherited')
    await clientA.press('t')
    await waitForScreenPattern(clientA, new RegExp(`(Disable|Enable) server ${INHERITED}\\.`, 'u'), 'the inherited override confirmation')
    await clientA.press('y')
    await waitForScreenText(clientA, 'Configuration saved · the server will stop', 'the inherited override receipt')
    await waitForState(clientA, 'Disabled', 'the inherited overridden state')
    await waitForScreenText(clientA, 'Saved configuration: Overridden (user)', 'the inherited override provenance')
    expect(expectedUserServers(profileDir)[INHERITED]?.enabled, 'the inherited disable did not materialize a USER override')
      .toBe(false)
    await clientA.press('u')
    await waitForScreenPattern(clientA, new RegExp(`Reset server ${INHERITED}\\b`, 'u'), 'the inherited reset confirmation')
    await clientA.press('y')
    await waitForScreenText(clientA, 'Inherited configuration restored', 'the inherited reset receipt')
    await waitForScreenText(clientA, 'Saved configuration: Inherited', 'the restored inherited provenance')
    await waitForState(clientA, 'Connected', 'the restored inherited connection')

    // ── 5. Dirty discard: a real draft is dropped with zero writes ──────
    await openServerRow(clientA, USER_STDIO, 'dirty stdio')
    const beforeDiscard = readFileSync(settingsDocumentPath(profileDir), 'utf8')
    await openConfigurationForm(clientA, 'e', 'dirty edit')
    await focusFormRow(clientA, 'Command', 'dirty command')
    await clientA.press('Enter')
    await sleep(150)
    await clientA.type('z')
    await sleep(150)
    await clientA.press('Enter')
    await sleep(200)
    await clientA.press('Escape')
    await waitForScreenText(clientA, 'Discard changes?', 'the dirty discard confirmation')
    await clientA.press('d')
    await sleep(500)
    expect(readFileSync(settingsDocumentPath(profileDir), 'utf8'),
      'a discarded draft wrote the USER patch').toBe(beforeDiscard)
    expect((await clientA.text()).includes('Discard changes?'), 'the discarded form stayed open').toBe(false)

    // ── 6. Two Clients: A's stale URL save loses to B's real write ──────
    await openMcpPage(clientB, 'B stale subject')
    await openServerRow(clientB, USER_HTTP, 'B stale subject')
    await waitForState(clientB, 'Connected', 'B HTTP baseline')
    await openServerRow(clientA, USER_HTTP, 'A stale editor')
    await openConfigurationForm(clientA, 'e', 'A stale form')
    await focusFormRow(clientA, 'URL', 'A stale URL')
    const staleUrl = new URL('/stale-loser', fixtures.http.url).href
    await enterFieldValue(clientA, staleUrl, 'A stale URL value')
    await waitForScreenPattern(clientA, /Unsaved changes/u, 'A dirty stale draft')

    await clientB.press('t')
    await waitForScreenPattern(clientB, new RegExp(`(Disable|Enable) server ${USER_HTTP}\\.`, 'u'), 'B HTTP toggle confirmation')
    await clientB.press('y')
    await waitForScreenText(clientB, 'Configuration saved · the server will stop', 'B HTTP disable receipt')
    await waitForState(clientB, 'Disabled', 'B HTTP disabled state')
    expect(expectedUserServers(profileDir)[USER_HTTP]?.enabled, 'B winner did not reach the USER patch').toBe(false)
    const winnerUrl = expectedUserServers(profileDir)[USER_HTTP]?.url
    expect(winnerUrl, 'B changed or removed the URL').toBe(fixtures.http.url)

    await clientA.press('s')
    await waitForScreenPattern(clientA, new RegExp(`Save server ${USER_HTTP}\\.`, 'u'), 'A stale save disclosure')
    await clientA.press('y')
    await waitForScreenPattern(clientA, /Not saved · (configuration changed|the Host authority changed)/u,
      'A stale save refusal')
    const staleFrame = await clientA.text()
    expect(staleFrame, 'A stale save was reported as saved').not.toContain('Saved · waiting for Host reconcile')
    expect(staleFrame, 'A draft did not survive the refusal').toContain('Save [S]')
    expect(expectedUserServers(profileDir)[USER_HTTP]?.url, 'A stale loser overwrote the winner URL').toBe(winnerUrl)
    expect(expectedUserServers(profileDir)[USER_HTTP]?.enabled, 'A stale loser changed the winner enabled state').toBe(false)
    expect(userMcpConfig(profileDir)?.servers?.[USER_HTTP]?.url, 'the stale draft reached the USER patch').not.toBe(staleUrl)

    // A explicit discard + real refresh restores operability.
    await clientA.press('Escape')
    await waitForScreenText(clientA, 'Discard changes?', 'A stale draft discard')
    await clientA.press('d')
    await sleep(400)
    await openServerRow(clientA, USER_HTTP, 'A recovered')
    await clientA.press('r')
    await waitForScreenText(clientA, 'Config Ready', 'A explicit refresh settled')
    // The refused write's stale Config presentation is cleared by a real
    // close/reopen read; only then is Edit operable again.
    await openServerRow(clientA, USER_HTTP, 'A recovered reopen')
    await waitForState(clientA, 'Disabled', 'A recovered winner state')
    await clientA.press('e')
    await waitForScreenText(clientA, 'Identity', 'A recovered form')
    await clientA.press('Escape')
    await sleep(300)
    if ((await clientA.text()).includes('Discard changes?')) {
      await clientA.press('d')
      await sleep(300)
    }

    await openServerRow(clientA, USER_HTTP, 'A recovered discard health')
    await waitForState(clientA, 'Disabled', 'A recovered discard state')
    await clientA.press('p')
    await waitForScreenText(clientA, 'Probe passed', 'A recovered discard probe')
    await waitForState(clientA, 'Disabled', 'A recovered discard state after probe')
    // Re-enable the HTTP server so its own Delete has a fresh, post-gesture
    // connection. Capture the log cut immediately before the real Enable.
    const httpEnableCut = readRecords(fixtures.http.logPath).length
    await clientA.press('t')
    await waitForScreenPattern(clientA, /Enable server user-http\./u, 'enable before delete')
    await clientA.press('y')
    await waitForScreenText(clientA, 'Configuration saved · the server will start', 'HTTP enable before delete')
    await waitForState(clientA, 'Connected', 'the HTTP live baseline before delete')
    const enabledSession = await waitForSliceRecord(fixtures.http.logPath, httpEnableCut,
      record => record.event === 'session-open', 'the re-enabled HTTP session')
    await waitForSliceRecord(fixtures.http.logPath, httpEnableCut,
      record => record.event === 'tools/list' && record.sessionId === enabledSession.sessionId,
      'the re-enabled HTTP session tools/list')
    // ── 7. Delete both user servers; inherited and plugin stay valid ────
    for (const name of [USER_STDIO, USER_HTTP]) {
      // A Delete confirmation can yield the whole Settings lease. Start each
      // target from a deliberate fresh lease; this is navigation, not a retry
      // of an ambiguous mutation.
      await leaveMcpPage(clientA, `delete ${name} fresh lease`)
      await openMcpPage(clientA, `delete ${name} fresh lease`)
      await openServerRow(clientA, name, `delete ${name}`)
      // Bind the terminal to the connection LIVE immediately before THIS
      // target's own Delete, never an earlier connection.
      const deleteLiveStdio = name === USER_STDIO
        ? readRecords(fixtures.stdio.logPath)
          .filter(record => record.event === 'start' && record.mode === 'healthy'
            && Array.isArray(record.argv) && record.argv.includes('--fixture-edited')
            && typeof record.pid === 'number' && processAlive(record.pid))
          .at(-1)
        : undefined
      if (name === USER_STDIO) {
        expect(deleteLiveStdio, 'no LIVE edited stdio process before its Delete').toBeTruthy()
      } else {
        await waitForState(clientA, 'Connected', 'the HTTP target before its Delete')
      }
      const deleteStartedAt = Date.now()
      const liveStdioPid = deleteLiveStdio?.pid as number | undefined
      await clientA.press('d')
      await waitForScreenPattern(clientA, new RegExp(`Permanently delete server ${name}\\b`, 'u'), `the ${name} delete confirmation`)
      await clientA.press('y')
      await waitForCondition(`the ${name} row and USER key are gone`, async () => {
        const frame = await clientA!.text()
        return !frame.includes(`Server: ${name}`) && !userMcpServerNames(profileDir).includes(name)
      })
      if (name === USER_STDIO) {
        await waitForRecord(fixtures.stdio.logPath,
          record => record.pid === liveStdioPid
            && (record.event === 'eof' || record.event === 'sigterm')
            && typeof record.time === 'number' && record.time >= deleteStartedAt,
          'the exact deleted stdio process terminal')
        await waitForCondition('the deleted stdio process is gone', () => Promise.resolve(!processAlive(liveStdioPid!)))
      }
      // HTTP: pinned SDK close is a LOCAL manager retirement (no DELETE, the
      // keep-alive socket remains). The fresh-lease roster absence below is the
      // accepted authority; silence/socket close is not invented as terminal.
    }
    expect(userMcpServerNames(profileDir), 'a deleted user server remains in the USER patch')
      .not.toContain(USER_STDIO)
    expect(userMcpServerNames(profileDir), 'a deleted user server remains in the USER patch')
      .not.toContain(USER_HTTP)
    for (const name of [USER_STDIO, USER_HTTP]) {
      await expectNoServer(clientA, name, INHERITED, `the deleted ${name}`)
    }
    expect(readFileSync(settingsDocumentPath(profileDir), 'utf8'), 'the delete did not converge the USER patch')
      .not.toContain(USER_STDIO)
    expect(readFileSync(settingsDocumentPath(profileDir), 'utf8'), 'the delete did not converge the USER patch')
      .not.toContain(USER_HTTP)
    await openServerRow(clientA, INHERITED, 'inherited survives')
    await waitForState(clientA, 'Connected', 'the inherited server after user deletes')
    await openServerRow(clientA, MCP_PLUGIN, 'plugin survives')
    await waitForScreenText(clientA, 'Source: Plugin-owned', 'the plugin row after user deletes')

    // ── 8. Normal exit, Host stop and helper terminal ───────────────────
    await leaveMcpPage(clientA, 'config A')
    await leaveMcpPage(clientB, 'config B')
    await clientA.exitGracefully()
    clientA = undefined
    await clientB.exitGracefully()
    clientB = undefined
    await scene.stopHost(host)
    host = undefined
    const stoppedHttp = await scene.stopMcpFixtures()
    expect(stoppedHttp.http?.closed, 'the HTTP fixture closed through its real close path').toBe(true)
    expect(stoppedHttp.http?.exit, 'the HTTP fixture exit').toEqual({ code: 0, signal: null })
  } finally {
    for (const client of [clientA, clientB]) {
      if (client !== undefined) await leaveMcpPage(client, 'config failure teardown').catch(() => undefined)
    }
    await scene.dispose()
  }
})
