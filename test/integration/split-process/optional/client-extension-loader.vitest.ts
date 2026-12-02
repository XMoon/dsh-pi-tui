/**
 * Client extension loader: the official installed packages' `./tui` entries over
 * two real Split Clients.
 *
 * Every step is a real user gesture (Plugin Manager search/Detail/actions,
 * Settings → Extensions choices, slash commands, SIGUSR2 HMR) over the
 * installed candidate. Fixture packages record their own import/apply/dispose
 * and command facts; the case reads those records plus the painted surface, the
 * official USER patch and the real Host identity.
 *
 * Evidence level: real installed candidate Host, real surface Clients, real
 * packed fixture packages, the official Loader/Fiber and the current process
 * ESM identity.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import { parse as parseYaml } from 'yaml'
import { expect, test } from 'vitest'

import { extensionConfigRowId } from '../../../../src/domain/extension-config/row-id.ts'
import {
  createSplitProcessScene,
  protectedOwnerFingerprint,
  type SplitProcessClient,
  type SplitProcessExtensionFixtureFacts,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { leaveToComposer, submitLine } from '../../../support/split-process-web-ui.ts'

type WorkEvent = Record<string, any>
const fixtureHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  waitForC1WorkEvent(root: string, predicate: (event: WorkEvent) => boolean, label: string, timeoutMs?: number): Promise<WorkEvent>
}

interface SentinelRecord {
  event: string
  package?: string
  pid?: number
  config?: string
  time?: number
  [key: string]: unknown
}

function clientDirectories(scene: SplitProcessScene, label: string): { cwd: string; home: string } {
  const root = join(scene.workDir, 'clients', label)
  const cwd = join(root, 'cwd')
  const home = join(root, 'home')
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { cwd, home }
}

function sentinelRecords(path: string): SentinelRecord[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try {
      return [JSON.parse(line) as SentinelRecord]
    } catch {
      return []
    }
  })
}

async function waitForSentinel(
  path: string,
  predicate: (record: SentinelRecord) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<SentinelRecord> {
  const started = Date.now()
  for (;;) {
    const record = sentinelRecords(path).find(predicate)
    if (record !== undefined) return record
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the fixture sentinel did not record the expected fact: ${JSON.stringify(sentinelRecords(path).slice(-8))}`)
    }
    await sleep(50)
  }
}

function countSentinel(path: string, predicate: (record: SentinelRecord) => boolean): number {
  return sentinelRecords(path).filter(predicate).length
}

async function frameOf(client: SplitProcessClient): Promise<string> {
  return await client.text()
}

async function waitForText(client: SplitProcessClient, text: string, label: string, timeoutMs = 90_000): Promise<string> {
  let last = ''
  const started = Date.now()
  for (;;) {
    last = await frameOf(client)
    if (last.includes(text)) return last
    if (Date.now() - started >= timeoutMs) {
      const diagnostic = last.split('\n').filter(line => /plugin|extension|settings|client|active|error|reload|selected/u.test(line))
      throw new Error(`${label}: ${JSON.stringify({ wanted: text, diagnosticLines: diagnostic.slice(-20) })}`)
    }
    await sleep(50)
  }
}

async function waitForPattern(client: SplitProcessClient, pattern: RegExp, label: string, timeoutMs = 90_000): Promise<string> {
  let last = ''
  const started = Date.now()
  for (;;) {
    last = await frameOf(client)
    if (pattern.test(last)) return last
    if (Date.now() - started >= timeoutMs) {
      const diagnostic = last.split('\n').filter(line => /plugin|extension|settings|client|active|error|reload|selected|saved|not saved/iu.test(line))
      throw new Error(`${label}: ${JSON.stringify({ wanted: String(pattern), diagnosticLines: diagnostic.slice(-20) })}`)
    }
    await sleep(50)
  }
}

async function waitFor(
  label: string,
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 120_000,
): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (await predicate()) return
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: the expected condition was not observed`)
    await sleep(100)
  }
}

function userLabel(profileDir: string, rowId: string): string | undefined {
  return readUserData(profileDir, rowId)?.label as string | undefined
}

async function openExtensionsRows(client: SplitProcessClient, label: string): Promise<void> {
  await submitLine(client, '/settings', `${label} /settings`)
  await waitForText(client, 'Settings · Categories', `${label} Settings categories`)
  await client.press('End')
  await waitForPattern(client, /^\s*> Extensions\b/mu, `${label} Extensions category`)
  await client.press('Enter')
  await waitForText(client, 'Settings · Extensions', `${label} Extensions rows`)
  await waitForPattern(client, /\[Rows\b/u, `${label} extension rows pane`)
}

/** Switch to the plugin group that owns the wanted row (install order is not a UI contract). */
async function ensureExtensionGroup(client: SplitProcessClient, rowLabel: string, label: string): Promise<void> {
  for (let step = 0; step < 4; step += 1) {
    if ((await frameOf(client)).includes(rowLabel)) return
    await client.press('Tab')
    await sleep(250)
  }
  throw new Error(`${label}: the extension group owning ${JSON.stringify(rowLabel)} was never painted`)
}

async function backToExtensionRows(client: SplitProcessClient, label: string): Promise<void> {
  for (let step = 0; step < 6; step += 1) {
    const frame = await frameOf(client)
    if (frame.includes('Settings · Extensions') && /\[Rows\b/u.test(frame)) return
    await client.press('Escape')
    await sleep(250)
  }
  throw new Error(`${label}: the extension Rows level was never restored`)
}

async function selectExtensionRow(client: SplitProcessClient, rowLabel: string, label: string): Promise<void> {
  await ensureExtensionGroup(client, rowLabel, label)
  for (let step = 0; step < 4; step += 1) {
    if (/\[Rows\b/u.test(await frameOf(client))) break
    await client.press('Escape')
    await sleep(200)
  }
  if (!/\[Rows\b/u.test(await frameOf(client))) {
    throw new Error(`${label}: the Extensions Rows pane never regained focus`)
  }
  const selected = async (): Promise<boolean> => (await frameOf(client)).split('\n')
    .some(line => new RegExp(`^.*> ${rowLabel}(?:\\s|$)`, 'u').test(line))
  let reached = await selected()
  for (let step = 0; step < 12 && !reached; step += 1) {
    await client.press('Down')
    await sleep(120)
    reached = await selected()
  }
  for (let step = 0; step < 12 && !reached; step += 1) {
    await client.press('Up')
    await sleep(120)
    reached = await selected()
  }
  if (!reached) {
    throw new Error(`${label}: the extension row ${JSON.stringify(rowLabel)} was never selected:\n${await frameOf(client)}`)
  }
  await client.press('Enter')
  if (await waitForChoice(client, 10_000)) return
  // The Rows-level Enter may open the row's Detail first. Only a frame that
  // actually paints the Detail's `Change…` action admits the next Enter.
  const detailFrame = await frameOf(client)
  if (!detailFrame.includes('Change…')) {
    throw new Error(`${label}: the native choice was never opened and no Detail action was painted:\n${detailFrame}`)
  }
  await client.press('Enter')
  if (await waitForChoice(client, 10_000)) return
  throw new Error(`${label}: the native choice was never opened:\n${await frameOf(client)}`)
}

/** Read-only wait for the native Choice view; never sends a gesture. */
async function waitForChoice(client: SplitProcessClient, timeoutMs: number): Promise<boolean> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if ((await frameOf(client)).includes('Choose value')) return true
    await sleep(100)
  }
  return false
}

async function confirmChoice(
  client: SplitProcessClient,
  label: string,
  settled: () => Promise<boolean>,
  timeoutMs = 60_000,
): Promise<void> {
  await client.press('Enter')
  const started = Date.now()
  let confirmed = false
  for (;;) {
    if (await settled()) return
    const frame = await frameOf(client)
    // The Settings editor can interpose its OWN confirmation step for a
    // Config write. That is a distinct gesture, not a repeat of the choice.
    if (!confirmed && /Enter confirm/u.test(actionBarOf(frame))) {
      await client.press('Enter')
      confirmed = true
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the native choice never settled:\n${await frameOf(client)}`)
    }
    await sleep(100)
  }
}

async function chooseOption(client: SplitProcessClient, _index: number, marker: string, label: string): Promise<void> {
  const selected = async (): Promise<boolean> =>
    new RegExp(`>\\s*${marker}`, 'iu').test(await frameOf(client))
  if (await selected()) return
  for (let step = 0; step < 12; step += 1) {
    await client.press('Down')
    await sleep(120)
    if (await selected()) return
  }
  for (let step = 0; step < 12; step += 1) {
    await client.press('Up')
    await sleep(120)
    if (await selected()) return
  }
  throw new Error(`${label}: the native choice never selected ${JSON.stringify(marker)}:\n${await frameOf(client)}`)
}

async function leaveSettings(client: SplitProcessClient, label: string): Promise<void> {
  await leaveToComposer(client, label)
}

function actionBarOf(frame: string): string {
  const lines = frame.split('\n').map(line => line.trim())
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index] !== '') return lines[index]!
  }
  return ''
}

async function openPluginDetail(client: SplitProcessClient, packageName: string, label: string): Promise<void> {
  await submitLine(client, '/plugins', `${label} /plugins`)
  await waitForText(client, 'Settings · Plugins', `${label} Plugin Manager`)
  await client.press('/')
  await client.type(packageName)
  await sleep(200)
  await client.press('Enter')
  await sleep(250)
  // The passive Details column may already paint the selected card; the
  // focused-Detail action bar is the acceptance fact for opening the row.
  if (actionBarOf(await frameOf(client)).includes('Search [/]')) await client.press('Enter')
  await waitForText(client, 'Host package', `${label} plugin detail`)
  await waitForText(client, packageName, `${label} exact plugin identity`)
}

async function scrollDetailTo(client: SplitProcessClient, needle: string, label: string): Promise<void> {
  for (let step = 0; step < 40; step += 1) {
    if ((await frameOf(client)).includes(needle)) return
    await client.press('PageDown')
    await sleep(80)
  }
  throw new Error(`${label}: the Detail never painted ${JSON.stringify(needle)}:\n${await frameOf(client)}`)
}

async function waitForDetailStatus(client: SplitProcessClient, status: string, label: string, timeoutMs = 60_000): Promise<string> {
  const pattern = new RegExp(`This Client \\.\\/tui\\s+${status}`, 'u')
  const started = Date.now()
  for (;;) {
    const frame = await frameOf(client)
    if (pattern.test(frame)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the Detail never showed ${JSON.stringify(status)}:\n${frame}`)
    }
    await sleep(100)
  }
}

/** The official Plugin Manager List refresh (never the Diagnostics read). */
/** Dispatch the ONE selected Detail action after its cursor is really painted. */
async function activateDetailAction(client: SplitProcessClient, actionLabel: string, expectedLabel: string, label: string): Promise<void> {
  // The List row Enter opens the Details preview; only a focused Details view
  // paints the action cursor and admits an action from the keyboard. One
  // proven stage transition at most: `Enter details` -> `Enter action`.
  const initialBar = actionBarOf(await frameOf(client))
  if (!/Enter action/u.test(initialBar)) {
    if (!/Enter details/u.test(initialBar)) {
      throw new Error(`${label}: no Details stage was painted:\n${await frameOf(client)}`)
    }
    await client.press('Enter')
    const started = Date.now()
    while (!/Enter action/u.test(actionBarOf(await frameOf(client)))) {
      if (Date.now() - started >= 10_000) {
        throw new Error(`${label}: the Details view never received focus:\n${await frameOf(client)}`)
      }
      await sleep(100)
    }
  }
  await scrollDetailTo(client, actionLabel, `${label} action`)
  const pattern = new RegExp(`^\\s*> ${actionLabel.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`, 'mu')
  const selectDeadline = Date.now() + 30_000
  while (!pattern.test(await frameOf(client))) {
    if (Date.now() >= selectDeadline) throw new Error(`${label}: the action cursor was never painted on ${JSON.stringify(actionLabel)}:\n${await frameOf(client)}`)
    await sleep(100)
  }
  await client.press('Enter')
  const started = Date.now()
  while (Date.now() - started < 30_000) {
    if ((await frameOf(client)).includes(expectedLabel)) return
    await sleep(100)
  }
  throw new Error(`${label}: the selected Detail action never dispatched; frame=${JSON.stringify((await frameOf(client)).slice(-2500))}`)
}

async function refreshPluginList(client: SplitProcessClient, label: string): Promise<void> {
  await submitLine(client, '/plugins', `${label} list refresh`)
  await waitForText(client, 'Settings · Plugins', `${label} Plugin Manager list`)
  await client.press('r')
  await sleep(400)
  await waitForText(client, 'Settings · Plugins', `${label} refreshed list`)
}

function expectedApplyCount(path: string, packageName: string, pid: number): number {
  return countSentinel(path, record => record.event === 'tui-apply'
    && record.package === packageName && record.pid === pid)
}

function expectedDisposeCount(path: string, packageName: string, pid: number): number {
  return countSentinel(path, record => record.event === 'tui-dispose'
    && record.package === packageName && record.pid === pid)
}

test('installed extension packages apply and dispose through the official loader across plugin manager settings stale bytes hmr fresh pid and peer continuity', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let clientA: SplitProcessClient | undefined
  let clientB: SplitProcessClient | undefined
  let faultImport: SplitProcessClient | undefined
  let faultApply: SplitProcessClient | undefined
  let freshClient: SplitProcessClient | undefined
  try {
    const fixtures: SplitProcessExtensionFixtureFacts = await scene.installExtensionFixtures('loader')
    const pkgA = fixtures.packages.a!
    const pkgB = fixtures.packages.b!
    const pkgDual = fixtures.packages.dual!
    const pkgPlain = fixtures.packages.plain!
    for (const pkg of [pkgA, pkgB, pkgDual, pkgPlain]) {
      const manifest = JSON.parse(readFileSync(join(pkg.dir, 'package.json'), 'utf8')) as Record<string, any>
      expect(manifest.name, 'the installed extension fixture identity').toBe(pkg.name)
      expect(manifest.peerDependencies?.['@xmoon76/dsh-pi-tui'], 'the fixture peer version')
        .toBe(`^${scene.candidate.version}`)
    }
    expect(pkgA.tuiEntry, 'fixture A has no resolved ./tui entry').toBeTruthy()
    expect(pkgA.tuiEntry!.startsWith(realpathSync(scene.installation.profileDir)),
      'fixture A ./tui resolves outside the installed profile').toBe(true)
    expect(pkgA.tuiEntry!.startsWith(realpathSync(scene.installation.profilePackage)),
      'fixture A ./tui resolves inside the candidate package').toBe(false)

    host = await scene.startHost({ scenario: 'long-turn', extensionFixtures: true })
    const hostPid = host.ready.localHost?.hostPid
    const hostInstance = host.ready.localHost?.instanceId
    expect(typeof hostPid, 'the Host has no real business PID').toBe('number')
    const protectedBefore = protectedOwnerFingerprint(await scene.hostStatus(host))

    const dirsA = clientDirectories(scene, 'loader-a')
    const dirsB = clientDirectories(scene, 'loader-b')
    clientA = await scene.startClient({ label: 'loader-client-a', ...dirsA, extensionFixture: 'loader', hmr: 'replace' })
    clientB = await scene.startClient({ label: 'loader-client-b', ...dirsB, extensionFixture: 'loader', hmr: 'replace' })
    const pidA = clientA.ready.businessPid
    const pidB = clientB.ready.businessPid
    expect(pidA, 'Client A has no business PID').not.toBe(pidB)
    const clientPids = new Set<number>([pidA, pidB])

    // ── 1. Real contributions, distinct Footer and one-shot commands ─────
    for (const [client, label] of [[clientA, 'A'], [clientB, 'B']] as const) {
      await waitForText(client, 'R8-A-LIVE', `${label} fixture A footer`)
      await waitForText(client, 'R8-B-LIVE', `${label} fixture B footer`)
      await waitForText(client, 'R8-DUAL-LIVE', `${label} Dual footer`)
    }
    for (const [pkg, config] of [
      [pkgA, JSON.stringify({ label: 'alpha', limit: 3 })],
      [pkgB, JSON.stringify({ label: 'bravo', limit: 7 })],
      [pkgDual, JSON.stringify({ label: 'delta', limit: 11 })],
    ] as const) {
      for (const [pid, label] of [[pidA, 'A'], [pidB, 'B']] as const) {
        const apply = await waitForSentinel(fixtures.sentinelPath,
          record => record.event === 'tui-apply' && record.package === pkg.name && record.pid === pid,
          `${label} applies ${pkg.name}`)
        expect(apply.config, `${label} applied the wrong effective config for ${pkg.name}`).toBe(config)
      }
    }
    expect(sentinelRecords(fixtures.sentinelPath).some(record => record.event === 'tui-apply'
      && record.pid === hostPid), 'the Host applied a Client-local ./tui entry').toBe(false)
    expect(sentinelRecords(fixtures.sentinelPath).some(record => record.event === 'tui-import'
      && record.pid === hostPid), 'the Host imported a Client-local ./tui entry').toBe(false)
    expect(sentinelRecords(fixtures.sentinelPath).some(record => record.event === 'tui-apply'
      && record.package === pkgPlain.name), 'the non-opted-in plain package was applied by PiTui').toBe(false)
    await waitForSentinel(fixtures.sentinelPath,
      record => record.event === 'host-apply' && record.package === pkgDual.name && record.pid === hostPid,
      'the Dual native Host row')
    await waitForSentinel(fixtures.sentinelPath,
      record => record.event === 'host-apply' && record.package === pkgPlain.name && record.pid === hostPid,
      'the plain native Host row')
    await waitForSentinel(fixtures.sentinelPath,
      record => record.event === 'plain-tui-import' && record.pid === hostPid,
      'the plain Host row importing its own ./tui')

    const sessionLogBefore = scene.hostSessionLogCount()
    for (const [client, pid, pkg, command] of [
      [clientA, pidA, pkgA, 'r8-a'],
      [clientB, pidB, pkgB, 'r8-b'],
      [clientA, pidA, pkgDual, 'r8-dual'],
    ] as const) {
      const before = countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
        && record.package === pkg.name && record.pid === pid)
      await client.submit(`/${command}`)
      const after = await waitForSentinel(fixtures.sentinelPath,
        record => record.event === 'command-call' && record.package === pkg.name && record.pid === pid
          && (record.time ?? 0) >= 0,
        `${command} handler`)
      void after
      await waitFor(`the ${command} handler ran exactly once`, () =>
        Promise.resolve(countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
          && record.package === pkg.name && record.pid === pid) === before + 1), 30_000)
      await sleep(200)
      expect(countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
        && record.package === pkg.name && record.pid === pid),
      `the ${command} handler duplicated its call`).toBe(before + 1)
    }
    expect(scene.hostSessionLogCount(), 'a sessionless extension command created a Host Session').toBe(sessionLogBefore)

    // The official PM selection and the local ACTIVE entry are separate facts.
    await openPluginDetail(clientA, pkgA.name, 'A plugin detail')
    await scrollDetailTo(clientA, 'This Client ./tui', 'A plugin detail')
    const pmDetail = await frameOf(clientA)
    expect(pmDetail, 'the Detail must state the official profile selection').toMatch(/Host profile\s+Selected/u)
    expect(pmDetail, 'the Detail must state this Client ./tui ACTIVE').toMatch(/This Client \.\/tui\s+Active/u)
    await leaveSettings(clientA, 'A after plugin detail')

    // ── 2. Two-Client Settings stale: B loses to A's real winner ────────
    await openExtensionsRows(clientB, 'B extensions')
    await selectExtensionRow(clientB, 'R8 A label', 'B stages sigma')
    await waitForText(clientB, 'Host profile · effective: alpha', 'B A-label baseline alpha')
    await chooseOption(clientB, 2, 'sigma', 'B staged sigma')
    await openExtensionsRows(clientA, 'A extensions')
    await selectExtensionRow(clientA, 'R8 A label', 'A commits omega')
    await chooseOption(clientA, 1, 'omega', 'A chose omega')
    await confirmChoice(clientA, 'A settings write', () =>
      Promise.resolve(userLabel(scene.installation.profileDir, extensionConfigRowId(pkgA.name)) === 'omega'))
    await waitForText(clientA, 'Host profile · effective: omega', 'A effective omega read-back')
    // B's still-open sigma Confirm is the real stale gesture.
    await confirmChoice(clientB, 'B stale settings write', async () => (await frameOf(clientB!)).includes('Not saved'))
    const staleFrame = await frameOf(clientB)
    expect(staleFrame, 'B stale refusal lost its Host authority reason')
      .toMatch(/(Host Config changed|Host authority changed|Host Config is not current)/u)
    expect(userLabel(scene.installation.profileDir, extensionConfigRowId(pkgA.name)), 'B sigma overwrote the A winner').toBe('omega')
    // B refreshes through the real action, then edits its own independent field.
    await backToExtensionRows(clientB, 'B back to extension rows')
    await clientB.press('r')
    await waitForText(clientB, 'Config Ready', 'B refreshed extension config')
    await ensureExtensionGroup(clientB, 'R8 B limit', 'B own extension group')
    await selectExtensionRow(clientB, 'R8 B limit', 'B edits its limit')
    await chooseOption(clientB, 1, 'eleven', 'B chose limit 11')
    await confirmChoice(clientB, 'B limit write', () =>
      Promise.resolve(readUserData(scene.installation.profileDir, extensionConfigRowId(pkgB.name))?.limit === 11))
    expect(userLabel(scene.installation.profileDir, extensionConfigRowId(pkgA.name)), 'B independent write changed A').toBe('omega')
    await waitForText(clientB, 'Host profile · effective: 11', 'B effective limit read-back')
    await selectExtensionRow(clientB, 'R8 B limit', 'B resets to inherited')
    await chooseOption(clientB, 2, 'inherit', 'B chose inherited')
    await confirmChoice(clientB, 'B inherited reset', () =>
      Promise.resolve(readUserData(scene.installation.profileDir, extensionConfigRowId(pkgB.name))?.limit !== 11))
    await waitForText(clientB, 'Host profile · effective: 7', 'B restored inherited limit read-back')
    await leaveSettings(clientB, 'B after extensions')
    // A resets its own label back to the inherited alpha.
    await backToExtensionRows(clientA, 'A reset rows')
    await selectExtensionRow(clientA, 'R8 A label', 'A resets alpha')
    await chooseOption(clientA, 0, 'alpha', 'A chose alpha')
    await confirmChoice(clientA, 'A alpha reset', () => {
      const value = readUserData(scene.installation.profileDir, extensionConfigRowId(pkgA.name))?.label
      return Promise.resolve(value === undefined || value === 'alpha')
    })
    await waitForText(clientA, 'Host profile · effective: alpha', 'A restored inherited label read-back')
    await leaveSettings(clientA, 'A after extensions')

    // ── 3. Official PM disable/re-enable with independent peer reads ───
    const disposesBeforeDisable = expectedDisposeCount(fixtures.sentinelPath, pkgA.name, pidA)
    await openPluginDetail(clientA, pkgA.name, 'A disable')
    await scrollDetailTo(clientA, 'Disable…', 'A disable action')
    await activateDetailAction(clientA, 'Disable…', 'Enable…', 'A disable')
    await leaveSettings(clientA, 'A after disable')
    try {
      await waitFor(`A disposed its entry after PM disable`, () =>
        Promise.resolve(expectedDisposeCount(fixtures.sentinelPath, pkgA.name, pidA) > disposesBeforeDisable), 60_000)
    } catch (error) {
      throw new Error(`${String(error)}\nA frame after disable: ${JSON.stringify((await frameOf(clientA)).slice(-2500))}\nA sentinel: ${JSON.stringify(sentinelRecords(fixtures.sentinelPath).filter(record => record.package === pkgA.name).slice(-8))}`)
    }
    await waitForText(clientA, 'R8-B-LIVE', 'B footer after A disable')
    const liveA = clientA
    await waitFor(`A footer contribution is removed`, async () => !(await frameOf(liveA)).includes('R8-A-LIVE'))
    expect((await frameOf(clientA)).includes('R8-DUAL-LIVE'), 'the Dual footer disappeared with A').toBe(true)
    // The peer observes the DISABLED Host profile through its OWN real refresh.
    const disposeBeforePeerRefresh = expectedDisposeCount(fixtures.sentinelPath, pkgA.name, pidB)
    await refreshPluginList(clientB, 'B peer disable refresh')
    await waitFor(`B disposed its stale A entry`, () =>
      Promise.resolve(expectedDisposeCount(fixtures.sentinelPath, pkgA.name, pidB) > disposeBeforePeerRefresh))
    await leaveSettings(clientB, 'B after peer disable refresh')
    // A re-enables the SAME installed bytes; its own Client re-applies.
    const appliesBeforeEnable = expectedApplyCount(fixtures.sentinelPath, pkgA.name, pidA)
    await openPluginDetail(clientA, pkgA.name, 'A re-enable')
    await scrollDetailTo(clientA, 'Enable…', 'A enable action')
    await activateDetailAction(clientA, 'Enable…', 'Disable…', 'A re-enable')
    await leaveSettings(clientA, 'A after re-enable')
    await waitFor(`A created a NEW fiber after re-enable`, () =>
      Promise.resolve(expectedApplyCount(fixtures.sentinelPath, pkgA.name, pidA) > appliesBeforeEnable))
    await waitForText(clientA, 'R8-A-LIVE', 'A footer after re-enable')
    const reenabledCmdBefore = countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
      && record.package === pkgA.name && record.pid === pidA)
    await clientA.submit('/r8-a')
    await waitFor(`A re-enabled command runs through its ONE new handler`, () =>
      Promise.resolve(countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
        && record.package === pkgA.name && record.pid === pidA) === reenabledCmdBefore + 1))
    await sleep(200)
    expect(countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
      && record.package === pkgA.name && record.pid === pidA),
    'the re-enabled entry registered a duplicate command handler').toBe(reenabledCmdBefore + 1)
    expect((await scene.hostStatus(host)).localHost?.instanceId, 'the PM lifecycle replaced the Host').toBe(hostInstance)
    expect(protectedOwnerFingerprint(await scene.hostStatus(host)), 'the PM lifecycle re-mounted a protected Host owner')
      .toBe(protectedBefore)
    const appliesBeforePeerEnable = expectedApplyCount(fixtures.sentinelPath, pkgA.name, pidB)
    await refreshPluginList(clientB, 'B peer re-enable refresh')
    await waitFor(`B re-applies the re-enabled A package`, () =>
      Promise.resolve(expectedApplyCount(fixtures.sentinelPath, pkgA.name, pidB) > appliesBeforePeerEnable), 60_000)
    await leaveSettings(clientB, 'B after peer re-enable')
    await waitForText(clientB, 'R8-A-LIVE', 'B peer re-enabled A footer')

    // ── 4. Real import/apply failures stay local to that Client ─────────
    const dirsFault = clientDirectories(scene, 'loader-faults')
    const importFaultClient = await scene.startClient({
      label: 'loader-import-fault', ...dirsFault, extensionFixture: 'import-fault',
    })
    faultImport = importFaultClient
    clientPids.add(importFaultClient.ready.businessPid)
    const importFaultPid = importFaultClient.ready.businessPid
    await waitForText(importFaultClient, 'R8-B-LIVE', 'import-fault Client B footer')
    expect((await frameOf(importFaultClient)).includes('R8-A-LIVE'), 'the import-fault Client still painted A').toBe(false)
    expect(countSentinel(fixtures.sentinelPath, record => record.package === pkgA.name
      && record.pid === importFaultPid && record.event === 'tui-import'),
    'the import fault produced a successful import record').toBe(0)
    expect(countSentinel(fixtures.sentinelPath, record => record.package === pkgA.name
      && record.pid === importFaultPid && record.event === 'tui-apply'),
    'the import fault produced a successful apply record').toBe(0)
    await openPluginDetail(importFaultClient, pkgA.name, 'import-fault detail')
    await scrollDetailTo(importFaultClient, 'This Client ./tui', 'import-fault detail')
    expect(await frameOf(importFaultClient), 'the import failure lost its real Error classification')
      .toMatch(/This Client \.\/tui\s+Error/u)
    await leaveSettings(importFaultClient, 'import-fault after detail')
    const faultCmdBefore = countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
      && record.package === pkgB.name && record.pid === importFaultPid)
    await importFaultClient.submit('/r8-b')
    await waitFor(`the import-fault Client still runs its B handler`, () =>
      Promise.resolve(countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
        && record.package === pkgB.name && record.pid === importFaultPid) === faultCmdBefore + 1))
    await sleep(200)
    expect(countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
      && record.package === pkgB.name && record.pid === importFaultPid),
    'the import-fault B handler ran more than once').toBe(faultCmdBefore + 1)
    const dirsFaultApply = clientDirectories(scene, 'loader-faults-apply')
    const applyFaultClient = await scene.startClient({
      label: 'loader-apply-fault', ...dirsFaultApply, extensionFixture: 'apply-fault',
    })
    faultApply = applyFaultClient
    clientPids.add(applyFaultClient.ready.businessPid)
    const applyFaultPid = applyFaultClient.ready.businessPid
    await waitForText(applyFaultClient, 'R8-B-LIVE', 'apply-fault Client B footer')
    expect((await frameOf(applyFaultClient)).includes('R8-A-LIVE'), 'the apply-fault Client still painted A').toBe(false)
    await waitForSentinel(fixtures.sentinelPath,
      record => record.package === pkgA.name && record.pid === applyFaultPid && record.event === 'tui-import',
      'the apply-fault import record')
    expect(countSentinel(fixtures.sentinelPath, record => record.package === pkgA.name
      && record.pid === applyFaultPid && record.event === 'tui-apply'),
    'the apply fault produced a successful apply record').toBe(0)
    await openPluginDetail(applyFaultClient, pkgA.name, 'apply-fault detail')
    await scrollDetailTo(applyFaultClient, 'This Client ./tui', 'apply-fault detail')
    expect(await frameOf(applyFaultClient), 'the apply failure lost its real Error classification')
      .toMatch(/This Client \.\/tui\s+Error/u)
    await leaveSettings(applyFaultClient, 'apply-fault after detail')
    const applyCmdBefore = countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
      && record.package === pkgB.name && record.pid === applyFaultPid)
    await applyFaultClient.submit('/r8-b')
    await waitFor(`the apply-fault Client still runs its B handler`, () =>
      Promise.resolve(countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
        && record.package === pkgB.name && record.pid === applyFaultPid) === applyCmdBefore + 1))
    await sleep(200)
    expect(countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
      && record.package === pkgB.name && record.pid === applyFaultPid),
    'the apply-fault B handler ran more than once').toBe(applyCmdBefore + 1)
    await importFaultClient.exitGracefully()
    faultImport = undefined
    await applyFaultClient.exitGracefully()
    faultApply = undefined

    // ── 5. Same-PID HMR with unchanged bytes ────────────────────────────
    // The Supervisor's SIGUSR2 replacement probe is ONE per Client, so the
    // peer Client performs this unchanged-bytes revision; the changed-bytes
    // revision in step 6 uses A. Both are the same real mechanism and PID.
    const appliesBeforeHmr = expectedApplyCount(fixtures.sentinelPath, pkgA.name, pidB)
    const disposesBeforeHmr = expectedDisposeCount(fixtures.sentinelPath, pkgA.name, pidB)
    const importsBeforeHmr = countSentinel(fixtures.sentinelPath, record =>
      record.event === 'tui-import' && record.package === pkgA.name && record.pid === pidB)
    const revisionBefore = clientB.readRecords()
      .filter(record => record.op === 'startup-stage' && record.stage === 'surface-ready')
      .at(-1)?.revision
    await clientB.signal('SIGUSR2')
    const hmr = await clientB.waitForRecord(record => record.m4b2s === 'qualification'
      && record.op === 'hmr-revision-ready', 'the same-PID HMR revision', 180_000)
    expect(hmr.revision, 'the HMR report carries no new revision').toBeDefined()
    expect(hmr.revision, 'the HMR report reused the previous revision').not.toBe(revisionBefore)
    await waitForText(clientB, 'R8-A-LIVE', 'B footer after same-bytes HMR')
    await waitFor(`HMR disposed and re-applied fixture A in the SAME PID`, () =>
      Promise.resolve(expectedApplyCount(fixtures.sentinelPath, pkgA.name, pidB) > appliesBeforeHmr
        && expectedDisposeCount(fixtures.sentinelPath, pkgA.name, pidB) > disposesBeforeHmr))
    expect((await clientB.state()).businessPids, 'the HMR replaced the Client business PID').toContain(pidB)
    expect(countSentinel(fixtures.sentinelPath, record =>
      record.event === 'tui-import' && record.package === pkgA.name && record.pid === pidB),
    'the same-bytes HMR imported ./tui again').toBe(importsBeforeHmr)
    const hmrEvents = sentinelRecords(fixtures.sentinelPath)
      .filter(record => record.package === pkgA.name && record.pid === pidB)
    const lastDisposeIndex = hmrEvents.findLastIndex(record => record.event === 'tui-dispose')
    const lastApplyIndex = hmrEvents.findLastIndex(record => record.event === 'tui-apply')
    expect(lastApplyIndex, 'the HMR applied A before disposing the old Fiber').toBeGreaterThan(lastDisposeIndex)
    const hmrCommandBefore = countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
      && record.package === pkgA.name && record.pid === pidB)
    await clientB.submit('/r8-a')
    await waitFor(`the HMR revision command runs exactly once`, () =>
      Promise.resolve(countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
        && record.package === pkgA.name && record.pid === pidB) === hmrCommandBefore + 1))
    await sleep(200)
    expect(countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
      && record.package === pkgA.name && record.pid === pidB),
    'the HMR revision registered a duplicate command handler').toBe(hmrCommandBefore + 1)

    // ── 6. Changed bytes while the current Fiber is live ────────────────
    const importsBeforeChanged = countSentinel(fixtures.sentinelPath, record =>
      record.event === 'tui-import' && record.package === pkgA.name && record.pid === pidA)
    const changed = await scene.setExtensionFixtureBytes('changed')
    expect(changed.changed, 'the installed fixture bytes were not replaced').toBe(true)
    expect(changed.path.startsWith(realpathSync(scene.installation.profileDir)),
      'the changed fixture path escaped the installed profile').toBe(true)
    await refreshPluginList(clientA, 'A changed bytes refresh')
    await openPluginDetail(clientA, pkgA.name, 'A changed bytes')
    await scrollDetailTo(clientA, 'This Client ./tui', 'A changed bytes detail')
    await waitForDetailStatus(clientA, 'Reload required', 'A changed bytes')
    await leaveSettings(clientA, 'A after reload-required')
    expect((await frameOf(clientA)).includes('R8-A-LIVE'), 'the live old bytes were replaced in the same process').toBe(true)
    await waitForText(clientA, 'R8-B-LIVE', 'A B contribution while old bytes are live')
    await waitForText(clientA, 'R8-DUAL-LIVE', 'A Dual contribution while old bytes are live')
    const oldACommandBefore = countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
      && record.package === pkgA.name && record.pid === pidA)
    await clientA.submit('/r8-a')
    await waitFor(`the old A command still executes with its exact PID`, () =>
      Promise.resolve(countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
        && record.package === pkgA.name && record.pid === pidA) === oldACommandBefore + 1))
    await sleep(200)
    expect(countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
      && record.package === pkgA.name && record.pid === pidA),
    'the old A command handler ran more than once').toBe(oldACommandBefore + 1)
    await waitForText(clientB, 'R8-B-LIVE', 'B peer footer while A reload-required')
    const appliesBeforeRestore = expectedApplyCount(fixtures.sentinelPath, pkgA.name, pidA)
    const restored = await scene.setExtensionFixtureBytes('original')
    expect(restored.changed, 'the original fixture bytes were not restored').toBe(false)
    await refreshPluginList(clientA, 'A restored bytes refresh')
    await openPluginDetail(clientA, pkgA.name, 'A restored bytes')
    await scrollDetailTo(clientA, 'This Client ./tui', 'A restored bytes detail')
    await waitForDetailStatus(clientA, 'Active', 'A restored bytes')
    expect(expectedApplyCount(fixtures.sentinelPath, pkgA.name, pidA),
      'restoring disk bytes falsely re-imported the entry').toBe(appliesBeforeRestore)
    const changedAgain = await scene.setExtensionFixtureBytes('changed')
    expect(changedAgain.changed, 'the second changed-bytes replacement failed').toBe(true)
    await refreshPluginList(clientA, 'A second changed refresh')
    await openPluginDetail(clientA, pkgA.name, 'A second changed bytes')
    await scrollDetailTo(clientA, 'This Client ./tui', 'A second changed detail')
    await waitForDetailStatus(clientA, 'Reload required', 'A second changed bytes')
    const revisionBeforeChangedHmr = clientA.readRecords()
      .filter(record => record.op === 'startup-stage' && record.stage === 'surface-ready')
      .at(-1)?.revision
    const appliesBeforeChangedHmr = expectedApplyCount(fixtures.sentinelPath, pkgA.name, pidA)
    const disposesBeforeChangedHmr = expectedDisposeCount(fixtures.sentinelPath, pkgA.name, pidA)
    await clientA.signal('SIGUSR2')
    const changedHmr = await clientA.waitForRecord(record => record.m4b2s === 'qualification'
      && record.op === 'hmr-revision-ready', 'the changed-bytes HMR revision', 180_000)
    expect(changedHmr.revision, 'the changed-bytes HMR reused A\'s previous revision').not.toBe(revisionBeforeChangedHmr)
    await waitFor(`the changed-bytes HMR disposed the old Fiber`, () =>
      Promise.resolve(expectedDisposeCount(fixtures.sentinelPath, pkgA.name, pidA) > disposesBeforeChangedHmr))
    expect(expectedApplyCount(fixtures.sentinelPath, pkgA.name, pidA),
      'the changed bytes were applied into the SAME PID revision').toBe(appliesBeforeChangedHmr)
    expect(countSentinel(fixtures.sentinelPath, record =>
      record.event === 'tui-import' && record.package === pkgA.name && record.pid === pidA),
    'the changed bytes were imported into the SAME PID revision').toBe(importsBeforeChanged)
    await waitForText(clientA, 'R8-B-LIVE', 'B footer in the new revision')
    await waitForText(clientA, 'R8-DUAL-LIVE', 'Dual footer in the new revision')
    const revisionA = clientA
    await waitFor(`A contribution is absent in the new revision`, async () => !(await frameOf(revisionA)).includes('R8-A-LIVE'))
    expect((await clientA.state()).businessPids, 'the changed-bytes HMR replaced the Client business PID').toContain(pidA)
    expect((await scene.hostStatus(host)).localHost?.buildId, 'the changed-bytes HMR changed the Host build identity')
      .toBe(host.ready.localHost?.buildId)

    // ── 7. A fresh process adopts the changed bytes ─────────────────────
    const pidOld = pidA
    await clientA.exitGracefully()
    clientA = undefined
    const dirsFresh = clientDirectories(scene, 'loader-fresh')
    freshClient = await scene.startClient({ label: 'loader-fresh-client', ...dirsFresh, extensionFixture: 'loader' })
    const pidFresh = freshClient.ready.businessPid
    clientPids.add(pidFresh)
    expect(pidFresh, 'the fresh Client reused the old business PID').not.toBe(pidOld)
    await waitForText(freshClient, 'R8-A-NEW', 'the fresh PID loading the changed fixture bytes')
    await waitForText(freshClient, 'R8-B-LIVE', 'the fresh PID B footer')
    await waitForText(freshClient, 'R8-DUAL-LIVE', 'the fresh PID Dual footer')
    await waitForSentinel(fixtures.sentinelPath,
      record => record.event === 'tui-apply' && record.package === pkgA.name && record.pid === pidFresh,
      'the fresh PID applying the changed bytes')
    expect(countSentinel(fixtures.sentinelPath, record => record.event === 'tui-apply'
      && record.package === pkgA.name && record.pid === pidOld), 'the old PID applied the changed bytes')
      .toBe(appliesBeforeChangedHmr)
    expect(countSentinel(fixtures.sentinelPath, record => record.event === 'tui-import'
      && record.package === pkgA.name && record.pid === pidOld), 'the old PID imported the changed bytes')
      .toBe(importsBeforeChanged)
    const freshCmdBefore = countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
      && record.package === pkgA.name && record.pid === pidFresh)
    await freshClient.submit('/r8-a')
    await waitFor(`the fresh Client runs the changed A handler exactly once`, () =>
      Promise.resolve(countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
        && record.package === pkgA.name && record.pid === pidFresh) === freshCmdBefore + 1))
    expect((await scene.hostStatus(host)).localHost?.instanceId, 'the fresh launch replaced the Host').toBe(hostInstance)

    // ── 8. Peer continuity: B's held Host Turn survives A's exit ────────
    expect(host.holdReleasePath, 'the long-turn Host has no hold release path').toBeTruthy()
    const sessionsBefore = new Set(await scene.sessionIds())
    await clientB.submit('extension peer continuity prompt')
    const sessionId = await scene.waitForNewSessionId(sessionsBefore, 'B held Host Session', 180_000)
    await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'long-turn-held' && event.sessionId === sessionId,
      'B held Host Turn', 180_000)
    const heldTurn = [...(scene.sessionEvents(sessionId) ?? [])].reverse()
      .find(event => event.type === 'turn/start')?.data?.turn
    expect(heldTurn, 'the held Host Turn has no durable turn identity').toBeDefined()
    const freshPid = freshClient.ready.businessPid
    await freshClient.exitGracefully()
    freshClient = undefined
    await waitForSentinel(fixtures.sentinelPath,
      record => record.event === 'tui-dispose' && record.package === pkgA.name && record.pid === freshPid,
      'the fresh Client extension disposal')
    writeFileSync(host.holdReleasePath!, 'release\n', { mode: 0o600, flag: 'wx' })
    await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'turn/end' && event.data?.turn === heldTurn
        && event.data?.reason?.kind === 'completed', 'B held Host Turn end')
    await waitForText(clientB, 'long-turn answer', 'B held Turn answer')
    await waitForText(clientB, 'R8-A-LIVE', 'B live extension footer after the held Turn')
    const peerCmdBefore = countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
      && record.package === pkgA.name && record.pid === pidB)
    await clientB.submit('/r8-a')
    await waitFor(`B current-bytes extension command after the held Turn`, () =>
      Promise.resolve(countSentinel(fixtures.sentinelPath, record => record.event === 'command-call'
        && record.package === pkgA.name && record.pid === pidB) === peerCmdBefore + 1))
    const hostAfter = await scene.hostStatus(host)
    expect(hostAfter.localHost?.hostPid, 'A/fresh exit replaced the Host PID').toBe(hostPid)
    expect(hostAfter.localHost?.instanceId, 'A/fresh exit replaced the Host instance').toBe(hostInstance)

    const allImports = sentinelRecords(fixtures.sentinelPath)
      .filter(record => record.event === 'tui-import' && typeof record.pid === 'number')
    expect(allImports.filter(record => !clientPids.has(record.pid as number)),
      'a non-Client process imported a Client-local ./tui entry').toEqual([])
    expect(allImports.some(record => record.pid === hostPid),
      'the Host imported a Client-local ./tui entry').toBe(false)
    await clientB.exitGracefully()
    clientB = undefined
    await scene.stopHost(host)
    host = undefined
  } finally {
    for (const client of [clientA, clientB, faultImport, faultApply, freshClient]) {
      if (client === undefined) continue
      await leaveSettings(client, 'loader failure teardown').catch(() => undefined)
    }
    await scene.dispose()
  }
})

function readUserData(profileDir: string, rowId: string): Record<string, any> | undefined {
  const path = join(profileDir, 'cordis.patch.yml')
  if (!existsSync(path)) return undefined
  const rows = parseYaml(readFileSync(path, 'utf8'))
  if (!Array.isArray(rows)) return undefined
  const row = [...rows].reverse().find(candidate => candidate?.id === rowId)
  return row?.config?.data as Record<string, any> | undefined
}
