/**
 * The real PiTui `Settings → Tools → MCP servers` page interactions shared by
 * the two MCP business cases.
 *
 * This is a test-support page driver, not a second Settings authority: every
 * read/confirm is a real key gesture against the installed candidate and every
 * business fact is read back from the painted page or the official USER patch.
 * The production controller keeps the only write path.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { parse as parseYaml } from 'yaml'

import type { SplitProcessClient } from './split-process-fixture.ts'
import { leaveToComposer, waitForFrame } from './split-process-web-ui.ts'

export const MCP_PAGE = 'Settings · Tools · MCP servers'
export const MCP_STDIO = 'fixture-stdio'
export const MCP_HTTP = 'fixture-http'
export const MCP_DISABLED = 'fixture-disabled'
export const MCP_CREDENTIALS = 'fixture-credentials'
export const MCP_FAIL = 'fixture-fail'
export const MCP_GIVE_UP = 'fixture-give-up'
export const MCP_NONCLOSING = 'fixture-nonclosing'
export const MCP_PLUGIN = 'plugin-fixture'

const TOOLS_ROWS = ['Visual tools', 'Shell execution', 'Web Search / Fetch', 'MCP servers', 'Computer Use']

async function frameOf(client: SplitProcessClient): Promise<string> {
  return await client.text()
}

export async function waitForScreenText(
  client: SplitProcessClient,
  text: string,
  label: string,
  timeoutMs = 90_000,
): Promise<string> {
  let last = ''
  const deadline = Date.now() + timeoutMs
  for (;;) {
    last = await frameOf(client)
    if (last.includes(text)) return last
    if (Date.now() >= deadline) {
      const diagnostic = last.split('\n')
        .filter(line => /server|mcp|state|source|probe|restart|saved|disabled|connected/iu.test(line))
      throw new Error(`${label}: ${JSON.stringify({ wanted: text, diagnosticLines: diagnostic.slice(-18) })}`)
    }
    await sleep(50)
  }
}

export async function waitForScreenPattern(
  client: SplitProcessClient,
  pattern: RegExp,
  label: string,
  timeoutMs = 90_000,
): Promise<string> {
  let last = ''
  const deadline = Date.now() + timeoutMs
  for (;;) {
    last = await frameOf(client)
    if (pattern.test(last)) return last
    if (Date.now() >= deadline) {
      const diagnostic = last.split('\n')
        .filter(line => /server|mcp|state|source|probe|restart|saved|disabled|connected|not saved/iu.test(line))
      throw new Error(`${label}: ${JSON.stringify({ wanted: String(pattern), diagnosticLines: diagnostic.slice(-18) })}`)
    }
    await sleep(50)
  }
}

function actionBarOf(frame: string): string {
  const lines = frame.split('\n').map(line => line.trim())
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index] !== '') return lines[index]!
  }
  return ''
}

function regionOf(frame: string): 'list' | 'detail' | 'form' | 'other' {
  const bar = actionBarOf(frame)
  if (/Save \[S\]/u.test(bar)) return 'form'
  if (/Probe \[P\]|Edit \[E\]/u.test(bar)) return 'detail'
  if (/Add \[A\]|Open \[Enter\]/u.test(bar)) return 'list'
  return 'other'
}

/** The current USER patch path of the active profile (the official sink). */
export function settingsDocumentPath(profileDir: string): string {
  return join(profileDir, 'cordis.patch.yml')
}

/** The last USER `mcp-manager` config object, or undefined when absent. */
export function userMcpConfig(profileDir: string): Record<string, any> | undefined {
  const path = settingsDocumentPath(profileDir)
  if (!existsSync(path)) return undefined
  const document = parseYaml(readFileSync(path, 'utf8'))
  if (!Array.isArray(document)) return undefined
  for (let index = document.length - 1; index >= 0; index -= 1) {
    const row = document[index]
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
    if (row.id !== 'mcp-manager' || row.insert !== undefined) continue
    if (row.config === null || typeof row.config !== 'object' || Array.isArray(row.config)) return undefined
    return row.config as Record<string, any>
  }
  return undefined
}

/** The USER `mcp-manager.servers` keys of the active profile. */
export function userMcpServerNames(profileDir: string): string[] {
  const config = userMcpConfig(profileDir)
  const servers = config?.servers
  return servers !== null && typeof servers === 'object' && !Array.isArray(servers)
    ? Object.keys(servers)
    : []
}

export async function openMcpPage(client: SplitProcessClient, label: string): Promise<void> {
  await openMcpPageOnce(client, label)
  // Read-only settle: the page must STAY mounted. Never re-send navigation
  // after an ambiguous transition.
  const started = Date.now()
  while (!(await frameOf(client)).includes(MCP_PAGE)) {
    if (Date.now() - started >= 2_000) {
      throw new Error(`${label}: the MCP page did not stay mounted:\n${await frameOf(client)}`)
    }
    await sleep(100)
  }
}

async function openMcpPageOnce(client: SplitProcessClient, label: string): Promise<void> {
  await leaveToComposer(client, `${label} composer`)
  // Let a queued Escape from the previous lease land on the composer before
  // starting the next submission.
  await sleep(150)
  if (!(await frameOf(client)).includes('❯') || (await frameOf(client)).includes('Settings ·')) {
    throw new Error(`${label}: the composer was not stable before /settings`)
  }
  await client.press('Ctrl+U')
  await client.type('/settings')
  await client.press('Enter')
  await waitForScreenText(client, 'Settings · Categories', `${label} Settings categories`, 120_000)
  const railFocused = async (): Promise<boolean> => {
    const categories = ['About', 'Host', 'Models', 'Account', 'Agent', 'Appearance', 'Conversation', 'Input & Terminal', 'Tools', 'Plugins']
    const frame = await frameOf(client)
    return frame.split('\n').some(line => new RegExp(`^\\s*(?:│\\s*)?> (?:${categories.join('|')})\\b`, 'u').test(line))
  }
  if (!(await railFocused())) {
    await client.press('Tab')
    await sleep(200)
  }
  for (let step = 0; step < 16; step += 1) {
    if (/^\s*> Tools\b/mu.test(await frameOf(client))) break
    await client.press('Down')
    await sleep(160)
  }
  if (!/^\s*> Tools\b/mu.test(await frameOf(client))) throw new Error(`${label}: the Tools category was never selected`)
  await client.press('Enter')
  await waitForScreenText(client, 'Settings · Tools', `${label} Tools rows`, 60_000)
  const selectedToolsRow = (frame: string): number | undefined => {
    for (const line of frame.split('\n')) {
      const marker = line.indexOf('> ')
      if (marker < 0) continue
      const tail = line.slice(marker + 2)
      const index = TOOLS_ROWS.findIndex(row => tail.startsWith(row))
      if (index >= 0) return index
    }
    return undefined
  }
  const target = TOOLS_ROWS.indexOf('MCP servers')
  let current = selectedToolsRow(await frameOf(client))
  for (let step = 0; step < 8 && current !== target; step += 1) {
    const down = current === undefined || current < target
    await client.press(down ? 'Down' : 'Up')
    await sleep(160)
    current = selectedToolsRow(await frameOf(client))
  }
  if (!/^.*> MCP servers(?:\s|$)/mu.test(await frameOf(client))) {
    throw new Error(`${label}: the MCP servers row was never selected:\n${await frameOf(client)}`)
  }
  await client.press('Enter')
  await waitForScreenText(client, MCP_PAGE, `${label} MCP page`, 120_000)
}

/** Leave the MCP page and the whole Settings lease back to the composer. */
export async function leaveMcpPage(client: SplitProcessClient, label: string): Promise<void> {
  await leaveToComposer(client, label)
}

async function discardIfDirty(client: SplitProcessClient): Promise<void> {
  const frame = await frameOf(client)
  if (!frame.includes('Discard changes?')) return
  await client.press('d')
  await sleep(300)
}

/** Return to the MCP List (the page's action bar is the view authority). */
export async function backToMcpList(client: SplitProcessClient, label: string): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await discardIfDirty(client)
    const frame = await frameOf(client)
    if (regionOf(frame) === 'list') {
      // A previous name filter narrows the painted roster count; clear it so
      // callers can assert the real manager roster, not a search result.
      if (frame.includes('search: /')) {
        await client.press('Ctrl+U')
        await client.press('Enter')
        await sleep(250)
      }
      return
    }
    if (regionOf(frame) === 'other' && !frame.includes('Settings ·')) {
      throw new Error(`${label}: the MCP page lost the Settings lease`)
    }
    await client.press('Escape')
    await sleep(320)
  }
  throw new Error(`${label}: the page never returned to its list:\n${await frameOf(client)}`)
}

async function filterServerName(client: SplitProcessClient, name: string, label: string): Promise<void> {
  await client.press('/')
  await waitForFrame(client, frame => actionBarOf(frame).includes('Done [Enter]'), `${label} search input`)
  await client.press('Ctrl+U')
  await client.type(name)
  await waitForScreenText(client, `search: / ${name}`, `${label} painted query`)
  await client.press('Enter')
  await waitForFrame(client, frame => actionBarOf(frame).includes('Search [/]'), `${label} committed query`)
}

/**
 * Fresh-lease proof that exact server names are absent from a CURRENT roster.
 * The SAME lease must first observe a surviving positive server's ready Detail
 * (Connected, no loading/unavailable/read-error); an empty/error first snapshot
 * cannot substitute for retirement. Each exact filter must retain Add
 * admission (the manager and configuration authority are current).
 */
export async function expectNoServers(
  client: SplitProcessClient,
  names: readonly string[],
  positiveName: string,
  label: string,
): Promise<void> {
  await openMcpPage(client, label)
  await openServerRow(client, positiveName, `${label} positive roster`)
  await waitForState(client, 'Connected', `${label} positive roster`)
  const positiveFrame = await frameOf(client)
  for (const phaseText of ['UNAVAILABLE', 'READ ERROR', 'Loading MCP servers']) {
    if (positiveFrame.includes(phaseText)) {
      throw new Error(`${label}: the fresh roster observation is ${phaseText}, not a ready roster`)
    }
  }
  await backToMcpList(client, `${label} positive list`)
  for (const name of names) {
    await filterServerName(client, name, label)
    await waitForFrame(client, frame => frame.includes('No managed MCP servers match')
      && actionBarOf(frame).includes('Add [A]'), `${label}: ${name} is absent from the ready roster`)
  }
}

/** Open ONE exact server through the real filter and complete Detail identity. */
export async function openServerRow(client: SplitProcessClient, name: string, label: string): Promise<void> {
  // A form/detail Escape may already have yielded the whole Settings lease
  // (or returned to another Settings surface). Re-enter through the real
  // command rather than assuming this MCP page survived.
  if (!(await frameOf(client)).includes(MCP_PAGE)) {
    await discardIfDirty(client)
    await openMcpPage(client, label)
  }
  await backToMcpList(client, label)
  await filterServerName(client, name, label)
  await waitForFrame(client, frame => actionBarOf(frame).includes('Open [Enter]'), `${label} filtered result`)
  await client.press('Enter')
  await waitForScreenText(client, `Server: ${name}`, `${label} detail`, 60_000)
}

function focusedRowLabel(frame: string): string | undefined {
  const match = /> ([^:\n]+):/u.exec(frame)
  return match === null ? undefined : (match[1] ?? '').trim()
}

/** Move the form focus to the exact field, observing each painted move. */
export async function focusFormRow(client: SplitProcessClient, label: string, where: string, direction: 'Up' | 'Down' = 'Down'): Promise<void> {
  let current = focusedRowLabel(await waitForScreenPattern(client, /^> [^:\n]+:/mu, `${where} focused field`))
  for (let step = 0; step < 24; step += 1) {
    if (current === label) return
    const previous = current
    await client.press(direction)
    const deadline = Date.now() + 15_000
    do {
      current = focusedRowLabel(await frameOf(client))
      if (current !== undefined && current !== previous) break
      if (Date.now() >= deadline) throw new Error(`${where}: the form cursor did not move from ${previous}`)
      await sleep(50)
    } while (true)
  }
  throw new Error(`${where}: the form row ${JSON.stringify(label)} was never focused:\n${await frameOf(client)}`)
}

/** Open the configuration form of the selected row through `key`. */
export async function openConfigurationForm(client: SplitProcessClient, key: 'e' | 'a', label: string): Promise<void> {
  // Add exists only on the List; Edit exists only on a Detail.
  if (key === 'a') await backToMcpList(client, `${label} add origin`)
  await client.press(key)
  await waitForScreenText(client, 'Identity', `${label} form painted`, 60_000)
}

/** Assert the official saved receipt and that it is not a connection claim. */
export async function waitForSaved(client: SplitProcessClient, label: string): Promise<void> {
  await waitForScreenText(client, 'Saved · waiting for Host reconcile', `${label} saved status`, 90_000)
  const frame = await frameOf(client)
  if (/Saved · waiting for Host reconcile · Connected/u.test(frame)) {
    throw new Error(`${label}: a saved configuration must never be painted as a connection`)
  }
}

export async function waitForState(
  client: SplitProcessClient,
  state: string,
  label: string,
  timeoutMs = 120_000,
): Promise<void> {
  await waitForScreenText(client, `State: ${state}`, `${label} state ${state}`, timeoutMs)
}
