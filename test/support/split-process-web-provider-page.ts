/**
 * The real PiTui `Settings → Tools → Web Search / Fetch` page interactions.
 *
 * This is a test-support page driver, not a second Settings authority: every
 * read/confirm below is a real key gesture against the installed candidate and
 * the returned facts are read back from the painted page or the official
 * settings document. The production page keeps the only write path.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { parse as parseYaml } from 'yaml'

import type { SplitProcessClient } from './split-process-fixture.ts'
import { leaveToComposer } from './split-process-web-ui.ts'

export const WEB_PAGE_TITLE = 'Web Search / Fetch'
export const WEB_PAGE_BREADCRUMB = `Settings · Tools · ${WEB_PAGE_TITLE}`
export const WEB_ROW_LABELS = [
  'Web Search Provider',
  'Web Fetch Provider',
  'Search API Result Count',
  'Share Original Question',
  'Search Billing',
  'Fetch Billing',
  'Search API Override',
  'Fetch API Override',
  'DeepSeek API Key',
] as const
export const ROW = Object.freeze({
  searchProvider: 0,
  fetchProvider: 1,
  count: 2,
  sendOriginalQuestion: 3,
  searchBilling: 4,
  fetchBilling: 5,
  searchAdvanced: 6,
  fetchAdvanced: 7,
  credential: 8,
})
export const BILLING_LABELS = Object.freeze({ auto: 'Automatic', account: 'Account', 'api-key': 'API key' })
export const COUNT_CANDIDATES = ['5', '10', '20', '50']
export const SEARCH_API_PROVIDER_LABEL = 'DeepSeek Search API'
export const FETCH_API_PROVIDER_LABEL = 'DeepSeek Fetch API'
export const MESSAGES_PROVIDER_LABEL = 'DeepSeek server-side search'
export const HTTP_PROVIDER_LABEL = 'HTTP'
export const OVERRIDE_UNSET_FACT = 'Host YAML: not set'
export const CREDENTIAL_REF = 'DEEPSEEK_API_KEY'
export const WEB_NS = 'web'
export const WEB_API_NS = 'web-deepseek-api'
export const OVERRIDE_REQUEST_FILE = 'f3-search-override-request.json'
export const WEB_PROVIDER_REQUEST_FILE = 'f3-web-provider-request.json'

function fail(message: string): never {
  throw new Error(message)
}

async function frameOf(client: SplitProcessClient): Promise<string> {
  return await client.text()
}

async function waitForCondition(
  predicate: () => Promise<boolean>,
  label: string,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return
    if (Date.now() >= deadline) fail(`${label}: the condition was not observed within ${String(timeoutMs)}ms`)
    await sleep(50)
  }
}

export async function waitForScreenText(client: SplitProcessClient, text: string, label: string, timeoutMs = 60_000): Promise<string> {
  let last = ''
  try {
    await waitForCondition(async () => {
      last = await frameOf(client)
      return last.includes(text)
    }, label, timeoutMs)
  } catch {
    const diagnostic = last.split('\n').filter(line => /Web|Search|Fetch|Provider|Current|State|Saved|No changes|Could not|Billing|Override|Question|Settings/u.test(line))
    fail(`${label}: ${JSON.stringify({ wanted: text, diagnosticLines: diagnostic.slice(-18) })}`)
  }
  return last
}

/** The Detail facts as one whitespace-collapsed text, sliced from its own column. */
function pageDetailText(frame: string): string {
  const lines = frame.split('\n')
  const header = lines.find(line => line.includes('Current / Detail'))
  if (header === undefined) return frame.replace(/\s+/gu, ' ').trim()
  const label = header.indexOf('Current / Detail')
  const start = header[label - 1] === '[' ? label - 1 : label
  return lines.map(line => line.slice(start)).join('\n').replace(/\s+/gu, ' ').trim()
}

async function waitForDetailText(client: SplitProcessClient, text: string, label: string, timeoutMs = 60_000): Promise<string> {
  let detail = ''
  try {
    await waitForCondition(async () => {
      detail = pageDetailText(await frameOf(client))
      return detail.includes(text)
    }, label, timeoutMs)
  } catch {
    fail(`${label}: the Detail never stated ${JSON.stringify(text)}: ${JSON.stringify(detail)}`)
  }
  return detail
}

export async function waitForCurrentValue(client: SplitProcessClient, value: string, label: string, timeoutMs = 60_000): Promise<string> {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const pattern = new RegExp(`Current: ${escaped}(?![\\w])`, 'u')
  let detail = ''
  try {
    await waitForCondition(async () => {
      detail = pageDetailText(await frameOf(client))
      return pattern.test(detail)
    }, label, timeoutMs)
  } catch {
    fail(`${label}: the Detail never stated ${JSON.stringify(value)}: ${JSON.stringify(detail)}`)
  }
  return detail
}

function actionBarOf(frame: string): string {
  const lines = frame.split('\n').map(line => line.trim())
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index] !== '') return lines[index]!
  }
  return ''
}

function regionOf(frame: string): 'list' | 'detail' | 'other' {
  const bar = actionBarOf(frame)
  if (bar.includes('Open in Models') || bar.includes('Confirm [Enter]')) return 'detail'
  if (bar.includes('Open [Enter]')) return 'list'
  if (bar.includes('Refresh [R]')) return 'detail'
  return 'other'
}

async function returnToWebList(client: SplitProcessClient, label: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const frame = await frameOf(client)
    const region = regionOf(frame)
    if (region === 'list') return
    if (region === 'other') {
      await sleep(150)
      continue
    }
    await client.press('Escape')
    await sleep(250)
  }
  const frame = await frameOf(client)
  if (regionOf(frame) !== 'list') fail(`${label}: never returned to the list; bar=${JSON.stringify(actionBarOf(frame))}`)
}

function listColumnStart(frame: string): number {
  const header = frame.split('\n').find(line => line.includes(WEB_PAGE_TITLE)
    && !line.includes('Settings ·'))
  if (header === undefined) return 0
  const label = header.indexOf(WEB_PAGE_TITLE)
  return label > 0 && header[label - 1] === '[' ? label - 1 : label
}

function selectedPageRowIndex(frame: string): number | undefined {
  const start = listColumnStart(frame)
  for (const line of frame.split('\n')) {
    if (line.slice(start, start + 2) !== '> ') continue
    const tail = line.slice(start + 2).trim()
    for (let index = 0; index < WEB_ROW_LABELS.length; index += 1) {
      if (tail.startsWith(WEB_ROW_LABELS[index]!)) return index
    }
    for (let index = 0; index < WEB_ROW_LABELS.length; index += 1) {
      if (tail.startsWith(WEB_ROW_LABELS[index]!.slice(0, 8))) return index
    }
  }
  return undefined
}

export async function selectListRow(client: SplitProcessClient, index: number, label: string): Promise<void> {
  await returnToWebList(client, label)
  let frame = await frameOf(client)
  if (regionOf(frame) !== 'list') fail(`${label}: the list region was lost`)
  let current = selectedPageRowIndex(frame)
  if (current === undefined) {
    await client.press('Up')
    await sleep(160)
    frame = await frameOf(client)
    current = selectedPageRowIndex(frame)
  }
  if (current === undefined) fail(`${label}: the page list cursor is not readable`)
  const delta = Math.abs(index - current)
  for (let step = 0; step < delta; step += 1) {
    await client.press(index > current ? 'Down' : 'Up')
    await sleep(160)
    if (regionOf(await frameOf(client)) !== 'list') fail(`${label}: the list region was lost after ${index > current ? 'Down' : 'Up'} ${String(step + 1)}`)
  }
  frame = await frameOf(client)
  const owned = selectedPageRowIndex(frame)
  if (owned !== index) fail(`${label}: row ${String(index)} (${WEB_ROW_LABELS[index]}) never owned the list cursor; owned=${String(owned)}; frame=${JSON.stringify(frame.slice(-1600))}`)
}

export async function openWebRow(
  client: SplitProcessClient,
  index: number,
  label: string,
  needle = 'Current: ',
): Promise<void> {
  await selectListRow(client, index, label)
  await client.press('Enter')
  await waitForScreenText(client, needle, `${label} ${WEB_ROW_LABELS[index]} detail`, 30_000)
  const deadline = Date.now() + 15_000
  let lastBar = ''
  while (Date.now() < deadline) {
    const frame = await frameOf(client)
    lastBar = actionBarOf(frame)
    if (regionOf(frame) === 'detail') return
    await sleep(150)
  }
  fail(`${label} ${WEB_ROW_LABELS[index]} Detail region timeout; bar=${JSON.stringify(lastBar)}`)
}

/**
 * Select the ONE real deployment-default restore row in the open Detail. The
 * row is identified by the product's own restore note, never by an index or a
 * guessed candidate label.
 */
export async function selectDeploymentDefault(client: SplitProcessClient, label: string): Promise<void> {
  await client.press('Home')
  await sleep(140)
  for (let step = 0; step < 8; step += 1) {
    const frame = await frameOf(client)
    const line = frame.split('\n').find(entry => entry.includes('› ')
      && (entry.includes('deployment default') || entry.includes('the Host selects per request')))
    if (line !== undefined) return
    await client.press('Down')
    await sleep(140)
  }
  fail(`${label}: the Detail offered no deployment-default restore row`)
}

export async function selectCandidate(
  client: SplitProcessClient,
  index: number,
  label: string,
  candidateLabel: string,
): Promise<void> {
  await client.press('Home')
  await sleep(140)
  for (let step = 0; step < index; step += 1) {
    await client.press('Down')
    await sleep(140)
  }
  const frame = await frameOf(client)
  const line = frame.split('\n').find(entry => entry.includes('› ') && entry.includes(candidateLabel))
  if (line === undefined) fail(`${label}: the Detail cursor never reached ${JSON.stringify(candidateLabel)}`)
}

async function waitForDetailVerdict(client: SplitProcessClient, expected: string, label: string, timeoutMs = 20_000): Promise<void> {
  let detail = ''
  try {
    await waitForCondition(async () => {
      detail = pageDetailText(await frameOf(client))
      return detail.includes(expected)
    }, label, timeoutMs)
  } catch {
    fail(`${label}: the selected Detail never stated ${expected}: ${JSON.stringify(detail)}`)
  }
}

export async function confirmCandidate(
  client: SplitProcessClient,
  expectedCurrent: string,
  label: string,
  expectedVerdict = 'Saved',
): Promise<void> {
  await client.press('Enter')
  await waitForCurrentValue(client, expectedCurrent, `${label} authoritative read-back`)
  await waitForDetailVerdict(client, expectedVerdict, `${label} ${expectedVerdict} verdict`)
}

/** Wait for a row's painted LIST value without opening the Detail (the list
 *  cell is the cached projection; the Detail is the Host read-back). */
export async function waitForListRowValue(
  client: SplitProcessClient,
  index: number,
  value: string,
  label: string,
  timeoutMs = 30_000,
): Promise<void> {
  const rowLabel = WEB_ROW_LABELS[index]!
  await waitForCondition(async () => {
    const frame = await frameOf(client)
    return frame.split('\n').some(line => line.includes(rowLabel) && line.includes(value))
  }, label, timeoutMs)
}

export async function openWebSettingsPage(client: SplitProcessClient, label: string): Promise<void> {
  await leaveToComposer(client, `${label} composer`)
  await client.press('Ctrl+U')
  await client.type('/settings')
  await client.press('Enter')
  await waitForScreenText(client, 'Settings ·', `${label} Settings workspace`)
  await navigateToWebLauncher(client, label)
}

async function navigateToWebLauncher(client: SplitProcessClient, label: string): Promise<void> {
  await waitForScreenText(client, 'Settings · Categories', `${label} Settings categories`)
  const categories = ['About', 'Models', 'Account', 'Agent', 'Appearance', 'Conversation', 'Input & Terminal', 'Tools', 'Plugins']
  const railFocused = async (): Promise<boolean> => {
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
  if (!/^\s*> Tools\b/mu.test(await frameOf(client))) fail(`${label}: the Tools category was never selected`)
  await client.press('Enter')
  await waitForScreenText(client, 'Settings · Tools', `${label} Tools rows`)
  await waitForCondition(async () => {
    const frame = await frameOf(client)
    return frame.includes('Settings · Tools') && !frame.includes('Settings · Categories') && !frame.includes(WEB_PAGE_BREADCRUMB)
  }, `${label} Tools rows level`)
  const toolsRows = ['Visual tools', 'Shell execution', 'Web Search / Fetch', 'MCP servers', 'Computer Use']
  const selectedToolsRow = (frame: string): number | undefined => {
    for (const line of frame.split('\n')) {
      const marker = line.indexOf('> ')
      if (marker < 0) continue
      const tail = line.slice(marker + 2)
      const index = toolsRows.findIndex(label => tail.startsWith(label))
      if (index >= 0) return index
    }
    return undefined
  }
  let current = selectedToolsRow(await frameOf(client))
  for (let step = 0; step < 8 && current !== 2; step += 1) {
    const down = current === undefined || current < 2
    await client.press(down ? 'Down' : 'Up')
    await sleep(160)
    current = selectedToolsRow(await frameOf(client))
  }
  const launcherFrame = await frameOf(client)
  if (!/^> Web Search \/ Fetch(?:\s|$)/mu.test(await frameOf(client)) && selectedToolsRow(launcherFrame) !== 2) {
    fail(`${label}: the Web launcher row was never selected; frame=${JSON.stringify(launcherFrame.slice(-1800))}`)
  }
  await client.press('Enter')
  await waitForScreenText(client, WEB_PAGE_BREADCRUMB, `${label} Web page`)
  await waitForScreenText(client, WEB_ROW_LABELS[0], `${label} Web rows`)
  await waitForCondition(async () => !(await frameOf(client)).includes('Loading…'), `${label} settled Host read`)
  const frame = await frameOf(client)
  if (!frame.includes('Current / Detail')) fail(`${label}: the Web page did not paint its two-region layout`)
  if (frame.includes('Search / Fetch API Endpoint')) fail(`${label}: the retired rc.1 endpoint row is still painted`)
}

export async function leaveWebPage(client: SplitProcessClient, label: string): Promise<void> {
  await leaveToComposer(client, label)
}

export function settingsDocumentPath(profileDir: string): string {
  return join(profileDir, 'cordis.patch.yml')
}

export function namespaceConfig(path: string, ns: string): Record<string, any> | undefined {
  if (!existsSync(path)) return undefined
  const document = parseYaml(readFileSync(path, 'utf8'))
  if (!Array.isArray(document)) return undefined
  for (let index = document.length - 1; index >= 0; index -= 1) {
    const row = document[index]
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
    if (row.id !== ns || row.insert !== undefined) continue
    if (row.config === null || typeof row.config !== 'object' || Array.isArray(row.config)) return undefined
    return row.config as Record<string, any>
  }
  return undefined
}

export function snapshot(config: Record<string, any> | undefined): string {
  return config === undefined ? 'undefined' : JSON.stringify(config)
}
