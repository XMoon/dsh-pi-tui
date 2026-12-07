/**
 * Shared PiTui interactions for the Web Browser tests: the ONE Settings
 * `Host · Web UI` page (the `/web` deep link), its runtime toggle and its
 * next-start preference. This is a test-support helper, not a second product
 * or lifecycle owner; each case still owns its Scene and business assertions.
 */

import { setTimeout as sleep } from 'node:timers/promises'

import { observeComposer, type SplitProcessClient } from './split-process-fixture.ts'

const WEB_PAGE = 'Settings · Host · Web UI'

export async function waitForFrame(
  client: SplitProcessClient,
  predicate: (frame: string) => boolean,
  label: string,
  timeoutMs = 60_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text()
    if (predicate(frame)) return frame
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: the expected TUI frame was not painted`)
    await sleep(25)
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function selectedRow(frame: string, label: string): boolean {
  return new RegExp(`^.*> ${escapeRegExp(label)}(?:\\s|$)`, 'mu').test(frame)
}

/** Return to the main composer from any Settings page. */
export async function leaveToComposer(client: SplitProcessClient, label: string): Promise<void> {
  for (let step = 0; step < 12; step += 1) {
    const frame = await client.text()
    if (frame.includes('❯') && !frame.includes('Settings ·')) return
    await client.press('Escape')
    await sleep(200)
  }
  throw new Error(`${label}: the composer seat never returned`)
}

/** Submit one known line after the composer is provably ready. The target text
 *  itself is the witness; no blind Ctrl+U or inferred previous draft. */
export async function submitLine(client: SplitProcessClient, line: string, label: string): Promise<void> {
  await leaveToComposer(client, `${label} before submit`)
  await client.type(line)
  await waitForFrame(client, frame => {
    const observation = observeComposer(frame)
    return observation.kind === 'draft' && observation.text === line
  }, `${label} draft`)
  await client.press('Enter')
}

/** Open the real `/web` deep link and wait for its settled page. */
export async function openWebPage(client: SplitProcessClient, label: string): Promise<string> {
  await submitLine(client, '/web', `${label} /web`)
  const frame = await waitForFrame(client,
    current => current.includes(WEB_PAGE) && /Serving\s+(?:Enabled|Disabled|Unavailable)/u.test(current),
    `${label} Web UI page`, 120_000)
  await waitForFrame(client, current => !current.includes('Loading…'), `${label} settled Web read`, 60_000)
  return frame
}

/** Esc ladder: Web page -> Host Rows -> category rail -> composer. */
export async function closeWebPage(client: SplitProcessClient, label: string): Promise<void> {
  for (let step = 0; step < 5; step += 1) {
    if (!(await client.text()).includes('Settings ·')) return
    await client.press('Escape')
    await sleep(250)
  }
  if ((await client.text()).includes('Settings ·')) {
    throw new Error(`${label}: the Settings workspace never closed`)
  }
}

/** Move the page focus to one painted row (Home + Down*). */
export async function selectRow(client: SplitProcessClient, label: string, timeoutMs = 30_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text()
    if (selectedRow(frame, label)) return
    if (Date.now() - started >= timeoutMs) throw new Error(`the Web UI row "${label}" was never selected`)
    await client.press('Down')
    await sleep(120)
  }
}

export async function expectServing(
  client: SplitProcessClient,
  state: 'Enabled' | 'Disabled' | 'Unavailable',
  label: string,
): Promise<void> {
  await waitForFrame(client, frame => new RegExp(`Serving\\s+${state}`, 'u').test(frame), `${label} Serving ${state}`, 120_000)
}

/** Enable the current Host's Web runtime through the page's primary action. */
export async function enableWeb(client: SplitProcessClient, label: string): Promise<void> {
  const frame = await openWebPage(client, label)
  if (/Serving\s+Enabled/u.test(frame)) return
  await expectServing(client, 'Disabled', label)
  await selectRow(client, 'Enable Web')
  await client.press('Enter')
  await expectServing(client, 'Enabled', label)
  await waitForFrame(client, current => /Status\s+Web enabled/u.test(current), `${label} enable settled`, 30_000)
}

/** Disable the current Host's Web runtime through the page's confirmation. */
export async function disableWeb(client: SplitProcessClient, label: string): Promise<void> {
  await openWebPage(client, label)
  await expectServing(client, 'Enabled', label)
  await selectRow(client, 'Open in browser')
  await client.press('Down')
  await waitForFrame(client, frame => selectedRow(frame, 'Copy access link'), `${label} Copy row`, 10_000)
  await client.press('Down')
  await waitForFrame(client, frame => selectedRow(frame, 'Disable Web…'), `${label} Disable row`, 10_000)
  await client.press('Enter')
  await waitForFrame(client, frame => frame.includes('Stop serving the Web UI?'), `${label} disable confirmation`, 30_000)
  await waitForFrame(client, frame => selectedRow(frame, 'Disable Web'), `${label} confirm row`, 10_000)
  await client.press('Enter')
  await expectServing(client, 'Disabled', label)
  await waitForFrame(client, current => /Status\s+Web disabled/u.test(current), `${label} disable settled`, 30_000)
}

/** Read the page's painted next-start preference. */
export async function readAutoStart(
  client: SplitProcessClient,
  label: string,
): Promise<'On' | 'Off' | 'Off (default)' | 'Unavailable'> {
  const frame = await waitForFrame(client, current => /Start automatically\s+/u.test(current), `${label} preference row`, 30_000)
  const match = /Start automatically\s+(On|Off \(default\)|Off|Unavailable)/u.exec(frame)
  if (match === null) throw new Error(`${label}: the next-start preference is not readable`)
  return match[1] as 'On' | 'Off' | 'Off (default)' | 'Unavailable'
}

/**
 * Change the next-start preference through the real page:
 * Start automatically -> Change… -> On/Off -> Confirm save.
 */
export async function chooseAutoStart(
  client: SplitProcessClient,
  on: boolean,
  label: string,
): Promise<void> {
  await openWebPage(client, label)
  await selectRow(client, 'Start automatically')
  await client.press('Enter')
  await waitForFrame(client, frame => frame.includes('Choose the value the next Host start applies:'),
    `${label} autostart choice`, 30_000)
  const candidate = on ? 'On' : 'Off'
  await selectRow(client, candidate)
  await client.press('Enter')
  await waitForFrame(client, frame => frame.includes(`Save the next Host start preference as ${candidate}?`),
    `${label} autostart confirmation`, 30_000)
  await waitForFrame(client, frame => selectedRow(frame, 'Confirm save'), `${label} Confirm save row`, 10_000)
  await client.press('Enter')
  await waitForFrame(client, frame => /Status\s+Saved/u.test(frame), `${label} autostart saved`, 60_000)
  await waitForFrame(client, frame => new RegExp(`Start automatically\\s+${on ? 'On' : 'Off'}(?![\\w])`, 'u').test(frame),
    `${label} autostart readback`, 30_000)
}
