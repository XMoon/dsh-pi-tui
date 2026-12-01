/**
 * Split-process business anchor: independent Host preferences (non-ACP Web UI
 * runtime vs next-start, Session log upload false/Reset, Agent loop single
 * value/Reset) and grouped Shell execution caps with two-Client CAS and Reset.
 *
 * Backend startup preference is owned by `public-daemon-entry.vitest.ts` and
 * ACP access is deferred to its dedicated suite; neither is duplicated here.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'
import { parse as parseYaml } from 'yaml'

import {
  createSplitProcessScene,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'

const WEB_PREFERENCE_NS = 'pi-tui-web-preferences'
const SESSION_LOG_NS = 'session-log-deepseek'
const AGENT_LOOP_NS = 'agent-loop'
const SHELL_NS = 'bash-sandbox'

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function clientDirectories(scene: SplitProcessScene, label: string): { cwd: string; home: string } {
  const cwd = join(scene.workDir, 'host-settings-workspace')
  const home = join(scene.workDir, `${label}-home`)
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { cwd, home }
}

function profileUserConfig(profileDir: string, namespace: string): Record<string, any> | undefined {
  const patchPath = join(profileDir, 'cordis.patch.yml')
  if (!existsSync(patchPath)) return undefined
  const rows = parseYaml(readFileSync(patchPath, 'utf8'))
  if (!Array.isArray(rows)) return undefined
  return rows.filter(row => row?.id === namespace && row.config !== undefined).at(-1)?.config as Record<string, any> | undefined
}

function detailColumnText(frame: string): string {
  const lines = frame.split('\n')
  const header = lines.find(line => line.includes('Details'))
  if (header === undefined) return frame.replace(/\s+/gu, ' ').trim()
  const at = header.indexOf('Details')
  const start = header[at - 1] === '[' ? at - 1 : at
  return lines.map(line => line.slice(start)).join(' ').replace(/\s+/gu, ' ').trim()
}

function selectedRow(frame: string, label: string): boolean {
  return new RegExp(`^.*> ${escapeRegExp(label)}(?:\\s|$)`, 'mu').test(frame)
}

async function waitForFrame(
  client: SplitProcessClient,
  predicate: (frame: string) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text()
    if (predicate(frame)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: timed out; tail=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(50)
  }
}

async function waitForDetail(
  client: SplitProcessClient,
  pattern: RegExp,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  return await waitForFrame(client, frame => pattern.test(detailColumnText(frame)), label, timeoutMs)
}

async function selectDownUntil(
  client: SplitProcessClient,
  predicate: (frame: string) => boolean,
  label: string,
  limit = 24,
): Promise<string> {
  for (let step = 0; step < limit; step += 1) {
    const frame = await client.text()
    if (predicate(frame)) return frame
    await client.press('Down')
    await waitForFrame(client, next => next !== frame || predicate(next), `${label} step ${String(step)}`, 2_000)
      .catch(() => {})
  }
  const finalFrame = await client.text()
  if (predicate(finalFrame)) return finalFrame
  throw new Error(`${label}: target never selected; tail=${JSON.stringify(finalFrame.slice(-2000))}`)
}

async function typeExactValue(client: SplitProcessClient, value: string, label: string): Promise<void> {
  await client.press('Ctrl+U')
  await waitForFrame(client, frame => /Value:\s*(?:number|\s*$)/mu.test(frame), `${label} cleared`, 5_000)
    .catch(() => {})
  let prefix = ''
  for (const ch of value) {
    prefix += ch
    await client.type(ch)
    await waitForFrame(client, frame => frame.includes(`Value: ${prefix}`), `${label} typed ${prefix}`, 15_000)
  }
}

async function openCategory(client: SplitProcessClient, category: string, label: string): Promise<void> {
  await waitForFrame(client, frame => frame.includes('❯'), `${label} composer seat`, 60_000)
  await client.press('Ctrl+U')
  await client.submit('/settings')
  await waitForFrame(client, frame => frame.includes('Settings · Categories'), `${label} Settings root`)
  await selectDownUntil(client, frame => new RegExp(`^\\s*> ${escapeRegExp(category)}(?:\\s|$)`, 'mu').test(frame), `${label} ${category}`)
  await client.press('Enter')
  await waitForFrame(client, frame => frame.includes(`Settings · ${category} · Rows`), `${label} ${category} rows`)
}

function assertShellCaps(
  profileDir: string,
  expected: { timeoutMs?: number; maxOutputBytes?: number },
  label: string,
): void {
  const config = profileUserConfig(profileDir, SHELL_NS) ?? {}
  expect(
    { timeoutMs: config.timeoutMs, maxOutputBytes: config.maxOutputBytes },
    `${label}: Shell USER caps mismatch`,
  ).toEqual(expected)
}

async function leaveDirtyShellGroup(client: SplitProcessClient, label: string): Promise<void> {
  await client.press('Escape')
  const question = await waitForFrame(
    client,
    frame => /Save keeps you here\.|Save is unavailable until you refresh and review\.|Host may have applied this change\./u.test(frame),
    `${label} leave question`,
  )
  expect(question).toMatch(/Discard (?:and leave )?\[D\]|Leave anyway/u)
  if (/Save keeps you here\./u.test(question)) {
    expect(question).toMatch(/Save \[S\]/u)
  }
  await client.type('d')
  await waitForFrame(client, frame => /Settings · Tools · Rows/u.test(frame), `${label} retired to Tools rows`)
  await client.press('Escape')
  await waitForFrame(client, frame => frame.includes('Settings · Categories'), `${label} Settings root`)
  await client.press('Escape')
  await waitForFrame(client, frame => !/Settings · /u.test(frame), `${label} Settings closed`)
}

async function dismissSettings(client: SplitProcessClient, label: string): Promise<void> {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const frame = await client.text()
    if (!/Settings ·/u.test(frame)) return
    if (/Save keeps you here\.|Save is unavailable until you refresh and review\.|Host may have applied this change\.|Discard unsaved changes\?/u.test(frame)) {
      if (/Discard(?: and leave)? \[D\]|Leave anyway \[D\]/u.test(frame)) {
        await client.type('d')
        await waitForFrame(client, next => next !== frame, `${label} after discard`, 3_000).catch(() => {})
        continue
      }
    }
    await client.press('Escape')
    await waitForFrame(client, next => next !== frame || !/Settings ·/u.test(next), `${label} Esc ${String(attempt)}`, 3_000).catch(() => {})
  }
  if (/Settings ·/u.test(await client.text())) {
    throw new Error(`${label}: Settings workspace did not close`)
  }
}

async function exitClientNormally(client: SplitProcessClient, label: string): Promise<void> {
  if (client.closed) return
  await dismissSettings(client, `${label} before exit`)
  await waitForFrame(client, frame => frame.includes('❯'), `${label} composer before exit`, 60_000)
  await client.press('Ctrl+U')
  await client.submit('/exit')
  expect(await client.close()).toEqual({ code: 0, signal: null })
}

async function assertSameHost(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  before: Record<string, any> | undefined,
  label: string,
): Promise<void> {
  const current = (await scene.hostStatus(host)).localHost
  expect(current?.instanceId, `${label}: Host instanceId changed`).toBe(before?.instanceId)
  expect(current?.hostPid, `${label}: Host PID changed`).toBe(before?.hostPid)
  if (process.platform === 'darwin') {
    expect(current?.hostKernelIdentity?.uniqueId, `${label}: Host kernel uniqueId changed`)
      .toBe(before?.hostKernelIdentity?.uniqueId)
  } else {
    expect(current?.hostStarttime, `${label}: Host kernel starttime changed`).toBe(before?.hostStarttime)
  }
}

test('settles independent Host preferences and grouped shell caps without stale overwrites', async () => {
  const scene = await createSplitProcessScene()
  let testError: unknown
  const uiClients: SplitProcessClient[] = []
  try {
    // Preboot: seed only `pi-tui-web-preferences.autoStart=true` on the
    // isolated profile USER patch (preserving existing rows, mode 0600).
    const profilePatch = join(scene.installation.profileDir, 'cordis.patch.yml')
    const existingRows = existsSync(profilePatch) ? (parseYaml(readFileSync(profilePatch, 'utf8')) ?? []) : []
    expect(Array.isArray(existingRows)).toBe(true)
    const rows = existingRows as Array<Record<string, any>>
    expect(rows.some(row => row?.id === WEB_PREFERENCE_NS)).toBe(false)
    writeFileSync(profilePatch, `${JSON.stringify([
      ...rows,
      { id: WEB_PREFERENCE_NS, config: { autoStart: true } },
    ])}\n`, { mode: 0o600 })
    chmodSync(profilePatch, 0o600)

    const idsBefore = new Set(await scene.sessionIds())
    const logCountBefore = scene.hostSessionLogCount()

    const host = await scene.startHost()
    const hostFacts = (await scene.hostStatus(host)).localHost

    const clientA = await scene.startClient({
      label: 'host-settings-a',
      ...clientDirectories(scene, 'host-settings-a'),
    })
    uiClients.push(clientA)
    const clientB = await scene.startClient({
      label: 'host-settings-b',
      ...clientDirectories(scene, 'host-settings-b'),
    })
    uiClients.push(clientB)
    expect(clientA.ready.sessionOpen).toBe(false)
    expect(clientB.ready.sessionOpen).toBe(false)
    expect(clientA.ready.businessPid).not.toBe(clientB.ready.businessPid)

    // ── A. Non-ACP Web UI dual authority (runtime vs next-start) ────────────
    await openCategory(clientA, 'Host', 'host-settings Web')
    await selectDownUntil(clientA, frame => selectedRow(frame, 'Web UI'), 'Web UI row')
    await clientA.press('Enter')
    await waitForFrame(clientA, frame => /Settings · Host · Web UI/u.test(frame), 'Web UI page')
    const webBoot = await waitForFrame(clientA, frame => /Serving\s+(?:Enabled|Disabled|Unavailable)/u.test(frame), 'Web runtime fact')
    expect(webBoot).toMatch(/Serving\s+Enabled/u)
    expect(profileUserConfig(scene.installation.profileDir, WEB_PREFERENCE_NS)?.autoStart).toBe(true)

    // Disable Web -> Enable Web round trip; next-start USER preference stays true.
    await selectDownUntil(clientA, frame => selectedRow(frame, 'Disable Web…'), 'Disable Web row')
    await clientA.press('Enter')
    const disableRisk = await waitForFrame(clientA, frame => frame.includes('Stop serving the Web UI?'), 'Web disable confirm')
    expect(detailColumnText(disableRisk)).toMatch(/Stop serving the Web UI\? Existing browser credentials and sessions are not revoked\./u)
    await clientA.press('Enter')
    await waitForFrame(clientA, frame => /Serving\s+Disabled/u.test(frame) && /Status\s+Web disabled/u.test(frame), 'Web disabled settled')
    expect(profileUserConfig(scene.installation.profileDir, WEB_PREFERENCE_NS)?.autoStart).toBe(true)

    await clientA.press('Enter') // first focus on disabled page is Enable Web
    await waitForFrame(clientA, frame => /Serving\s+Enabled/u.test(frame) && /Status\s+Web enabled/u.test(frame), 'Web re-enabled settled')
    expect(profileUserConfig(scene.installation.profileDir, WEB_PREFERENCE_NS)?.autoStart).toBe(true)

    // Change Next Host Start -> Off; runtime remains Serving Enabled.
    await selectDownUntil(clientA, frame => selectedRow(frame, 'Start automatically'), 'Web start row')
    expect(await clientA.text()).toMatch(/Start automatically[^\n]*\bOn\b/u)
    await clientA.press('Enter')
    await waitForFrame(clientA, frame => frame.includes('Choose the value the next Host start applies:'), 'Web start choice')
    await selectDownUntil(clientA, frame => selectedRow(frame, 'Off'), 'Web Off candidate')
    await clientA.press('Enter')
    await waitForFrame(clientA, frame => frame.includes('Save the next Host start preference as Off?'), 'Web Off confirm')
    await clientA.press('Enter')
    await waitForDetail(
      clientA,
      /Next Host Start\s+Start automatically Off(?:\s|·).*?Status Saved/u,
      'Web next-start Off saved',
    )
    expect(profileUserConfig(scene.installation.profileDir, WEB_PREFERENCE_NS)?.autoStart).toBe(false)

    // Exit and freshly re-enter Web UI: Serving Enabled and next-start Off coexist.
    await clientA.press('Escape')
    await waitForFrame(clientA, frame => !/Current Host/u.test(frame), 'Web page retired')
    await selectDownUntil(clientA, frame => selectedRow(frame, 'Web UI'), 'Web re-entry row')
    await clientA.press('Enter')
    await waitForFrame(clientA, frame => /Settings · Host · Web UI/u.test(frame), 'Web page re-entered')
    await waitForFrame(clientA, frame => /Serving\s+Enabled/u.test(frame), 'Web fresh mount still Enabled')
    await waitForDetail(clientA, /Start automatically\s+Off\b/u, 'Web fresh mount next-start Off')
    expect(profileUserConfig(scene.installation.profileDir, WEB_PREFERENCE_NS)?.autoStart).toBe(false)
    await clientA.press('Escape')
    await waitForFrame(clientA, frame => !/Current Host/u.test(frame), 'Web page second retirement')

    // ── B. Session log upload: false vs Reset readback ──────────────────────
    await selectDownUntil(clientA, frame => selectedRow(frame, 'Session log upload'), 'Session log row')
    const logDetail = await waitForDetail(clientA, /session log data with requests/u, 'Session log risk')
    expect(detailColumnText(logDetail)).toContain('conversation content')
    await clientA.press('Enter')
    await waitForFrame(clientA, frame => frame.includes('Choose value'), 'Session log choice')
    await selectDownUntil(clientA, frame => /^.*> Off(?:\s|$)/mu.test(frame), 'Session log Off')
    await clientA.press('Enter')
    const logOff = await waitForDetail(clientA, /\bSaved\b/u, 'Session log Off saved')
    expect(detailColumnText(logOff)).toMatch(/Value\s+Off\b/u)
    expect(profileUserConfig(scene.installation.profileDir, SESSION_LOG_NS)?.enabled).toBe(false)

    await clientA.press('Escape')
    await waitForFrame(clientA, frame => /Settings · Host · Rows/u.test(frame), 'Session log back to Host rows')
    await selectDownUntil(clientA, frame => selectedRow(frame, 'Session log upload'), 'Session log reset row')
    await clientA.press('Enter')
    await waitForFrame(clientA, frame => frame.includes('Choose value'), 'Session log reset choice')
    await selectDownUntil(clientA, frame => /^.*> Reset(?:\s|$)/mu.test(frame), 'Session log Reset candidate')
    await clientA.press('Enter')
    const logReset = await waitForDetail(clientA, /\bSaved\b/u, 'Session log Reset saved')
    expect(detailColumnText(logReset)).toMatch(/Value\s+On\b/u)
    const logUserAfterReset = profileUserConfig(scene.installation.profileDir, SESSION_LOG_NS)?.enabled
    expect(logUserAfterReset === undefined || logUserAfterReset === true).toBe(true)

    // ── C. Agent loop single value + Advanced Reset ─────────────────────────
    await clientA.press('Escape')
    await waitForFrame(clientA, frame => /Settings · Host · Rows/u.test(frame), 'Host rows before Agent')
    await clientA.press('Escape')
    await waitForFrame(clientA, frame => frame.includes('Settings · Categories'), 'Categories before Agent')
    await selectDownUntil(clientA, frame => /^\s*> Agent(?:\s|$)/mu.test(frame), 'Agent category')
    await clientA.press('Enter')
    await waitForFrame(clientA, frame => frame.includes('Settings · Agent · Rows'), 'Agent rows')
    await selectDownUntil(clientA, frame => selectedRow(frame, 'Parallel tool calls'), 'Parallel tool calls row')
    await clientA.press('Enter')
    const agentInput = await waitForFrame(
      clientA,
      frame => /Settings · Agent · Parallel tool calls/u.test(frame) && /Value:\s*/u.test(frame),
      'Agent loop input tenant',
    )
    const baseAgentMatch = /Current value\s+(\d+)/u.exec(agentInput)
    expect(baseAgentMatch).not.toBeNull()
    const baseAgentValue = Number(baseAgentMatch![1])
    const targetAgentValue = baseAgentValue === 2 ? 1 : 2
    const agentUserBefore = profileUserConfig(scene.installation.profileDir, AGENT_LOOP_NS)

    await typeExactValue(clientA, String(targetAgentValue), 'Agent loop value')
    // Typing alone must not write to profile USER.
    expect(profileUserConfig(scene.installation.profileDir, AGENT_LOOP_NS)).toEqual(agentUserBefore)
    await clientA.press('Enter')
    const agentSaved = await waitForDetail(clientA, /\bSaved\b/u, 'Agent loop value saved')
    expect(detailColumnText(agentSaved)).toMatch(new RegExp(`Current value\\s+${String(targetAgentValue)}\\b`, 'u'))
    expect(profileUserConfig(scene.installation.profileDir, AGENT_LOOP_NS)?.maxParallelToolCalls).toBe(targetAgentValue)

    await clientA.type('?')
    await waitForFrame(clientA, frame => /Reset to inherited…/u.test(frame) && /Inherited\s+\d+/u.test(frame), 'Agent Advanced')
    await clientA.type('x')
    const agentResetConfirm = await waitForFrame(
      clientA,
      frame => /The Host readback decides the value\./u.test(frame) && /Confirm \[Enter\]/u.test(frame),
      'Agent reset confirmation',
    )
    const agentInheritedMatch = /Inherited\s+(\d+)/u.exec(agentResetConfirm)
    expect(agentInheritedMatch).not.toBeNull()
    const agentInherited = Number(agentInheritedMatch![1])
    await clientA.press('Enter')
    const agentReset = await waitForDetail(
      clientA,
      new RegExp(`Current value\\s+${String(agentInherited)}(?:\\s|$)`, 'u'),
      'Agent reset readback',
    )
    expect(detailColumnText(agentReset)).toMatch(/\bSaved\b/u)
    const agentUserAfterReset = profileUserConfig(scene.installation.profileDir, AGENT_LOOP_NS)?.maxParallelToolCalls
    expect(agentUserAfterReset === undefined || agentUserAfterReset === agentInherited).toBe(true)
    await clientA.press('Escape')
    await waitForFrame(
      clientA,
      frame => frame.includes('Settings · Agent · Rows')
        && new RegExp(`Parallel tool calls\\s+${String(agentInherited)}(?:\\s|$)`, 'u').test(frame),
      'Agent row readback',
    )

    // ── D. Shell execution grouped CAS + stale Client B + Reset ─────────────
    await clientA.press('Escape')
    await waitForFrame(clientA, frame => frame.includes('Settings · Categories'), 'Categories before Tools')
    await selectDownUntil(clientA, frame => /^\s*> Tools(?:\s|$)/mu.test(frame), 'Tools category')
    await clientA.press('Enter')
    await waitForFrame(clientA, frame => frame.includes('Settings · Tools · Rows'), 'Tools rows')
    await selectDownUntil(clientA, frame => selectedRow(frame, 'Shell execution'), 'Shell execution row A')
    await clientA.press('Enter')
    const shellOpenedA = await waitForFrame(
      clientA,
      frame => /Settings · Tools · Shell execution/u.test(frame) && /Host model-tool executor · POSIX Bash/u.test(frame),
      'Shell group A active POSIX Bash',
    )
    const shellOpenedDetail = detailColumnText(shellOpenedA)
    if (!/Command timeout\s+60 s/u.test(shellOpenedDetail) || !/Output cap per stream\s+64 kB/u.test(shellOpenedDetail)) {
      throw new Error(`host-settings STOP: unexpected Shell baseline caps: ${JSON.stringify(shellOpenedDetail)}`)
    }
    expect(shellOpenedA).not.toMatch(/Save \[S\]/u)
    const shellSeeded = profileUserConfig(scene.installation.profileDir, SHELL_NS) ?? {}
    const seededCaps = { timeoutMs: shellSeeded.timeoutMs, maxOutputBytes: shellSeeded.maxOutputBytes }

    // Client B opens the SAME Shell group before A saves (same captured revision).
    await openCategory(clientB, 'Tools', 'host-settings Tools B')
    await selectDownUntil(clientB, frame => selectedRow(frame, 'Shell execution'), 'Shell execution row B')
    await clientB.press('Enter')
    await waitForFrame(
      clientB,
      frame => /Settings · Tools · Shell execution/u.test(frame)
        && /Host model-tool executor · POSIX Bash/u.test(frame)
        && /Command timeout/u.test(frame),
      'Shell group B hydrated',
    )

    // B stages timeoutMs=90000.
    await selectDownUntil(clientB, frame => selectedRow(frame, 'Command timeout'), 'Shell timeout field B')
    await clientB.press('Enter')
    await waitForFrame(clientB, frame => frame.includes('Edit Command timeout (ms)') && frame.includes('Value:'), 'Shell timeout input B')
    await typeExactValue(clientB, '90000', 'Shell timeout B')
    await clientB.press('Enter')
    const bStaged = await waitForFrame(clientB, frame => /1 unsaved change/u.test(frame), 'Shell staged B')
    expect(detailColumnText(bStaged)).toMatch(/Command timeout\s+90 s/u)
    assertShellCaps(scene.installation.profileDir, seededCaps, 'after B local stage')

    // A stages timeoutMs=45000 and maxOutputBytes=128000, then saves once.
    await selectDownUntil(clientA, frame => selectedRow(frame, 'Command timeout'), 'Shell timeout field A')
    await clientA.press('Enter')
    await waitForFrame(clientA, frame => frame.includes('Edit Command timeout (ms)') && frame.includes('Value:'), 'Shell timeout input A')
    await typeExactValue(clientA, '45000', 'Shell timeout A')
    await clientA.press('Enter')
    await waitForFrame(clientA, frame => /1 unsaved change/u.test(frame), 'Shell first stage A')
    assertShellCaps(scene.installation.profileDir, seededCaps, 'after A first stage')

    await selectDownUntil(clientA, frame => selectedRow(frame, 'Output cap per stream'), 'Shell cap field A')
    await clientA.press('Enter')
    await waitForFrame(clientA, frame => frame.includes('Edit Output cap per stream (bytes)') && frame.includes('Value:'), 'Shell cap input A')
    await typeExactValue(clientA, '128000', 'Shell cap A')
    await clientA.press('Enter')
    await waitForFrame(clientA, frame => /2 unsaved changes/u.test(frame), 'Shell second stage A')
    assertShellCaps(scene.installation.profileDir, seededCaps, 'after A second stage')

    await clientA.type('s')
    const aVerified = await waitForDetail(clientA, /\bSaved\b/u, 'Shell group saved A')
    const aVerifiedDetail = detailColumnText(aVerified)
    expect(aVerifiedDetail).toMatch(/Command timeout\s+45 s/u)
    expect(aVerifiedDetail).toMatch(/Output cap per stream\s+128 kB/u)
    assertShellCaps(scene.installation.profileDir, { timeoutMs: 45_000, maxOutputBytes: 128_000 }, 'after A group Save')

    // Stale Client B attempts Save once: refused, retains draft, never overwrites A.
    await clientB.type('s')
    const bRefused = await waitForFrame(
      clientB,
      frame => /Could not save|refresh to review|Last-known/u.test(frame),
      'Shell stale Client B refusal',
    )
    const bRefusedDetail = detailColumnText(bRefused)
    expect(bRefusedDetail).not.toMatch(/\bSaved\b/u)
    expect(bRefusedDetail).toMatch(/Command timeout\s+90 s/u)
    expect(bRefusedDetail).toMatch(/Last confirmed: 60 s · Unsaved/u)
    expect(bRefusedDetail).not.toMatch(/Current: 60 s/u)
    assertShellCaps(scene.installation.profileDir, { timeoutMs: 45_000, maxOutputBytes: 128_000 }, 'after stale B Save')

    // A stages Reset on Output cap per stream, verifies profile unchanged before
    // Save, saves once, and reads back inherited cap + preserved 45 s timeout.
    await selectDownUntil(clientA, frame => selectedRow(frame, 'Output cap per stream'), 'Shell reset field A')
    await clientA.type('?')
    const shellAdvanced = await waitForFrame(
      clientA,
      frame => /Reset to inherited…/u.test(frame) && /Inherited\s+\d+ bytes/u.test(frame),
      'Shell Advanced disclosure A',
    )
    expect(shellAdvanced).toMatch(/Effective\s+128000 bytes/u)
    const shellInheritedMatch = /Inherited\s+(\d+) bytes/u.exec(shellAdvanced)
    expect(shellInheritedMatch).not.toBeNull()
    const inheritedCap = Number(shellInheritedMatch![1])
    const inheritedDisplay = Number.isSafeInteger(inheritedCap) && inheritedCap > 0 && inheritedCap % 1000 === 0
      ? `${String(inheritedCap / 1000)} kB`
      : `${String(inheritedCap)} bytes`

    await clientA.type('x')
    const shellResetStaged = await waitForFrame(
      clientA,
      frame => /Reset staged/u.test(frame) && /1 unsaved change/u.test(frame),
      'Shell Reset staged A',
    )
    expect(detailColumnText(shellResetStaged)).toMatch(/Output cap per stream\s+Reset staged/u)
    assertShellCaps(scene.installation.profileDir, { timeoutMs: 45_000, maxOutputBytes: 128_000 }, 'after A staged reset')

    await clientA.type('s')
    const shellAfterReset = await waitForDetail(
      clientA,
      new RegExp(`Output cap per stream\\s+${escapeRegExp(inheritedDisplay)}`, 'u'),
      'Shell Reset saved A',
    )
    const shellAfterResetDetail = detailColumnText(shellAfterReset)
    expect(shellAfterResetDetail).toMatch(/\bSaved\b/u)
    expect(shellAfterResetDetail).toMatch(/Command timeout\s+45 s/u)
    const resetPatch = profileUserConfig(scene.installation.profileDir, SHELL_NS)
    expect(resetPatch?.timeoutMs).toBe(45_000)
    expect(resetPatch?.maxOutputBytes === undefined || resetPatch.maxOutputBytes === inheritedCap).toBe(true)

    await clientA.press('Escape')
    const shellRows = await waitForFrame(clientA, frame => /Settings · Tools · Rows/u.test(frame), 'Shell back to Tools rows')
    const shellSummary = shellRows.split('\n').find(line => /(?:^|\s)> Shell execution(?:\s|$)/u.test(line))
    expect(shellSummary).toBeDefined()
    expect(shellSummary).toMatch(new RegExp(`Shell execution\\s+45 s · ${escapeRegExp(inheritedDisplay)}(?:\\s|$)`, 'u'))

    // ── Graceful exit, same Host identity throughout, zero Sessions created ─
    await assertSameHost(scene, host, hostFacts, 'after all Host settings operations')
    await exitClientNormally(clientA, 'host-settings-a')
    await leaveDirtyShellGroup(clientB, 'host-settings-b')
    await exitClientNormally(clientB, 'host-settings-b')
    expect(await scene.sessionIds()).toEqual([...idsBefore])
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)
    await scene.stopHost(host)
  } catch (error) {
    testError = error
    throw error
  } finally {
    const teardownErrors: Error[] = []
    for (const client of [...uiClients].reverse()) {
      if (client.closed) continue
      try {
        await dismissSettings(client, `${client.label} teardown`)
      } catch (error) {
        teardownErrors.push(asError(error))
      }
    }
    try {
      await scene.dispose()
    } catch (cleanupError) {
      teardownErrors.push(asError(cleanupError))
    }
    if (teardownErrors.length > 0) {
      if (testError !== undefined) {
        throw new AggregateError([testError, ...teardownErrors],
          'the host-settings business test failed and its Scene cleanup also failed')
      }
      throw new AggregateError(teardownErrors,
        'the host-settings business test passed but its Scene cleanup failed')
    }
  }
})
