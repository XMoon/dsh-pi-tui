/**
 * Split-process L6 proof for DeepSeek Account ownership across a real Browser
 * authorization, sequential Client reconnect, Web coexistence and sign-out.
 *
 * All business facts come from the painted TUI, authoritative Host status, the
 * controlled Platform's safe counters, and Supervisor-owned Chromium actions.
 * No credential value, callback state, code or grant is logged by this file.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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

const API_KEY_REF = 'DEEPSEEK_API_KEY'
const API_KEY_SENTINEL = 'p3b-independent-api-key-reference'
const ACCOUNT_GRANT_KEY = 'deepseek-account-platform/default'
const ACCOUNT_OWNER = 'deepseek-account'
const CATEGORY_LABELS = [
  'About', 'Host', 'Models', 'Account', 'Agent', 'Appearance',
  'Conversation', 'Input & Terminal', 'Tools', 'Plugins',
]
const SIGNED_OUT = 'Signed out / no stored credential'
const SIGNED_IN = 'Signed in (stored credential)'
const WAITING_BROWSER = 'waiting-browser'

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function clientDirectories(scene: SplitProcessScene, label: string): { cwd: string; home: string } {
  const root = join(scene.workDir, 'clients', label)
  const cwd = join(root, 'cwd')
  const home = join(root, 'home')
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { cwd, home }
}

function seedIndependentApiKey(scene: SplitProcessScene): void {
  const path = join(scene.installation.dshHome, '.credentials.yaml')
  const existing = existsSync(path) ? parseYaml(readFileSync(path, 'utf8')) : undefined
  const record = existing !== null && typeof existing === 'object' && !Array.isArray(existing)
    ? existing as Record<string, any>
    : { version: 1, refs: {}, records: {} }
  record.refs ??= {}
  record.records ??= {}
  record.refs[API_KEY_REF] = API_KEY_SENTINEL
  writeFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 })
}

function accountGrantPresent(scene: SplitProcessScene): boolean {
  const credentials = parseYaml(readFileSync(join(scene.installation.dshHome, '.credentials.yaml'), 'utf8')) as Record<string, any>
  return credentials?.records?.[ACCOUNT_GRANT_KEY] !== undefined
}

function assertIndependentApiKeyRetained(scene: SplitProcessScene): void {
  const credentials = parseYaml(readFileSync(join(scene.installation.dshHome, '.credentials.yaml'), 'utf8')) as Record<string, any>
  expect(credentials?.refs?.[API_KEY_REF], 'the independent API-key reference was changed or removed').toBe(API_KEY_SENTINEL)
}

function accountFacts(status: Record<string, any>): { owner: string; fiberUid: number } {
  expect(status.ownerEntries?.deepseekAccount, 'the Host has no unique deepseekAccount owner').toEqual([ACCOUNT_OWNER])
  expect(status.services?.deepseekAccount, 'the Host has no live official Account service').toBe(true)
  const fiberUid = status.entries?.find((entry: Record<string, any>) => entry?.id === ACCOUNT_OWNER)?.fiberUid
  expect(Number.isInteger(fiberUid), 'the Account owner has no live Host fiber identity').toBe(true)
  return { owner: ACCOUNT_OWNER, fiberUid }
}

function webAccountRow(status: Record<string, any>): Record<string, any> | undefined {
  return status.entries?.find((entry: Record<string, any>) => entry?.id === 'ui-settings-account')
}

async function waitForFrame(
  client: SplitProcessClient,
  predicate: (frame: string) => boolean,
  label: string,
  timeoutMs = 60_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text()
    if (predicate(frame)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the expected Account frame was not painted`)
    }
    await sleep(25)
  }
}

async function waitForObservation(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  predicate: (facts: Record<string, any>) => boolean,
  label: string,
  timeoutMs = 60_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const facts = await scene.accountObservation(host)
    if (predicate(facts)) return facts
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: the controlled Platform did not observe the fact`)
    await sleep(25)
  }
}

async function leaveToComposer(client: SplitProcessClient, label: string): Promise<void> {
  for (let step = 0; step < 12; step += 1) {
    const before = await client.text()
    if (before.includes('❯') && !before.includes('❯ /') && !before.includes('→ ')) return
    await client.press('Escape')
    await waitForFrame(client, frame => frame !== before || frame.includes('❯'), `${label} Escape ${String(step)}`, 10_000)
  }
  throw new Error(`${label}: the main composer seat never returned`)
}

async function submitCommand(client: SplitProcessClient, command: string, label: string): Promise<void> {
  const query = command.startsWith('/') ? command.slice(1) : command
  await client.press('/')
  await waitForFrame(client, frame => frame.includes('❯ /'), `${label} slash command menu`, 10_000)
  await client.type(query)
  await waitForFrame(client, frame => frame.includes(`❯ /${query}`), `${label} command filter`, 10_000)
  await client.press('Enter')
}

async function selectDownUntil(
  client: SplitProcessClient,
  predicate: (frame: string) => boolean,
  label: string,
  limit = 16,
): Promise<string> {
  for (let step = 0; step < limit; step += 1) {
    const frame = await client.text()
    if (predicate(frame)) return frame
    await client.press('Down')
    await waitForFrame(client, next => next !== frame || predicate(next), `${label} step ${String(step)}`, 2_000)
      .catch(() => {})
  }
  throw new Error(`${label}: the target row was never selected`)
}

function categorySelected(frame: string, category: string): boolean {
  if (CATEGORY_LABELS.includes(category) && selectedRowSync(frame, category)) return true
  return frame.split('\n').some(line => {
    const match = /^\s*(?:│\s*)?> ([^│]+?)\s{2,}/u.exec(line)
    return match?.[1]?.trim() === category
  })
}

function selectedRowSync(frame: string, label: string): boolean {
  return new RegExp(`^.*> ${escapeRegExp(label)}(?:\\s|$)`, 'mu').test(frame)
}

async function openSettingsCategory(
  client: SplitProcessClient,
  category: string,
  settled: (frame: string) => boolean,
  label: string,
): Promise<void> {
  await submitCommand(client, '/settings', label)
  await waitForFrame(client, frame => frame.includes('Settings · Categories'), `${label} Settings categories`, 30_000)
  const first = await client.text()
  const railFocused = first.split('\n').some(line =>
    new RegExp(`^\\s*(?:│\\s*)?> (?:${CATEGORY_LABELS.map(escapeRegExp).join('|')})\\b`, 'u').test(line))
  if (!railFocused) {
    await client.press('Tab')
    await waitForFrame(client, frame => frame !== first, `${label} rail focus`, 10_000)
  }
  await selectDownUntil(client, frame => categorySelected(frame, category), `${label} ${category}`, CATEGORY_LABELS.length + 2)
  await client.press('Enter')
  await waitForFrame(client, settled, `${label} ${category} page`, 30_000)
}

async function openAccountPage(
  client: SplitProcessClient,
  expected: string,
  label: string,
): Promise<void> {
  await submitCommand(client, '/login deepseek-account', label)
  const opened = await waitForFrame(client,
    frame => frame.includes('DeepSeek Account') || frame.includes('Models & Credentials'),
    `${label} login destination`, 30_000)
  if (opened.includes('Models & Credentials')) {
    await selectDownUntil(client, frame => selectedRowSync(frame, 'DeepSeek Account'), `${label} Account row`, 8)
    await client.press('Enter')
  }
  await waitForFrame(client, frame => frame.includes('DeepSeek Account'), `${label} Account surface`, 30_000)
  await client.press('Right')
  await client.press('r')
  await waitForFrame(client, frame => frame.includes(expected), `${label} Host Account snapshot`, 60_000)
}

async function selectAccountAction(client: SplitProcessClient, action: string, label: string): Promise<void> {
  await client.press('Home')
  await selectDownUntil(client, frame => selectedRowSync(frame, action), label, 12)
}

function authorizeUrlFromFrame(frame: string, stateLength?: number | null): string {
  const compact = frame.replace(/\s+/gu, '')
  if (typeof stateLength === 'number' && stateLength > 0) {
    const exact = new RegExp(`(http://127\\.0\\.0\\.1:\\d+/dsh/authorize\\?state=[A-Za-z0-9_-]{${stateLength}})`, 'u').exec(compact)?.[1]
    if (exact !== undefined) return exact
  }
  const match = /http:\/\/127\.0\.0\.1:\d+\/dsh\/authorize\?state=[A-Za-z0-9_-]+/u.exec(compact)
  if (match === null) throw new Error('the Account frame did not paint the exact current Host authorization URL')
  return match[0]
}

async function expectHostAlive(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  label: string,
): Promise<Record<string, any>> {
  const status = await scene.hostStatus(host)
  expect(status.localHost?.instanceId, `${label}: Host instance changed`).toBe(host.ready.localHost?.instanceId)
  expect(status.localHost?.hostPid, `${label}: Host PID changed`).toBe(host.ready.localHost?.hostPid)
  return status
}

async function setWebRuntime(client: SplitProcessClient, enabled: boolean, label: string): Promise<void> {
  await leaveToComposer(client, `${label} before Host Web UI`)
  await openSettingsCategory(
    client,
    'Host',
    frame => frame.includes('Settings · Host'),
    label,
  )
  await selectAccountAction(client, 'Web UI', `${label} Web UI row`)
  await client.press('Enter')
  await waitForFrame(client, frame => frame.includes('Settings · Host · Web UI'), `${label} Web UI page`, 30_000)
  const serving = await waitForFrame(client,
    frame => /Serving\s+(?:Enabled|Disabled|Unavailable)/u.test(frame),
    `${label} Web runtime fact`)
  if (enabled) {
    expect(serving, 'the isolated Host did not start Web disabled').toMatch(/Serving\s+Disabled/u)
    await client.press('Enter')
    await waitForFrame(client,
      frame => /Serving\s+Enabled/u.test(frame) && /Status\s+Web enabled/u.test(frame),
      `${label} Web enabled`)
    return
  }
  await selectDownUntil(client, frame => selectedRowSync(frame, 'Disable Web…'), `${label} Disable Web row`)
  await client.press('Enter')
  await waitForFrame(client, frame => frame.includes('Stop serving the Web UI?'), `${label} Web disable confirmation`)
  await client.press('Enter')
  await waitForFrame(client,
    frame => /Serving\s+Disabled/u.test(frame) && /Status\s+Web disabled/u.test(frame),
    `${label} Web disabled`)
}

test('account authorization preserves host ownership across browser, reconnect and sign-out', async () => {
  const scene = await createSplitProcessScene({ browser: true })
  let host: SplitProcessHostHandle | undefined
  const signalling = new Set<string>()
  let hostHeld = false
  let primary: unknown

  const holdHost = async (): Promise<void> => {
    if (hostHeld) throw new Error('the Account Host carrier gap is already held')
    await scene.holdAccountHostForCarrierGap(host!)
    hostHeld = true
  }
  const releaseHost = async (): Promise<void> => {
    if (!hostHeld) return
    await scene.releaseAccountHostCarrierGap(host!)
    hostHeld = false
  }
  const oneCarrierSignal = async (client: SplitProcessClient): Promise<void> => {
    if (signalling.has(client.clientId)) throw new Error(`${client.label}: the one declared SIGUSR1 was already used`)
    signalling.add(client.clientId)
    await client.signal('SIGUSR1')
  }
  const closeNormally = async (client: SplitProcessClient, label: string): Promise<void> => {
    if (client.closed) return
    await leaveToComposer(client, `${label} exit`)
    await client.exitGracefully()
    const exit = await client.close()
    expect(exit, `${label} normal exit`).toEqual({ code: 0, signal: null })
  }
  const connectedStatus = async (client: SplitProcessClient, label: string): Promise<Record<string, any>> =>
    await client.waitForSurfaceStatus(
      status => status.transport === 'connected' && typeof status.generationId === 'number',
      `${label} connected generation`, 60_000)
  const waitDisconnected = async (client: SplitProcessClient, label: string): Promise<Record<string, any>> =>
    await client.waitForSurfaceStatus(status => status.transport !== 'connected', `${label} disconnected generation`, 30_000)
  const waitReconnected = async (
    client: SplitProcessClient,
    before: Record<string, any>,
    label: string,
  ): Promise<Record<string, any>> =>
    await client.waitForSurfaceStatus(
      status => status.transport === 'connected'
        && typeof status.generationId === 'number'
        && status.generationId !== before.generationId,
      `${label} replacement generation`, 120_000)

  let clientA: SplitProcessClient | undefined
  let clientB: SplitProcessClient | undefined
  let sessionId = ''
  try {
    seedIndependentApiKey(scene)
    host = await scene.startHost({ scenario: 'account-composition', browser: true })
    const ready = host.ready
    expect(ready.ownerEntries?.deepseekAccount, 'the real Host did not publish one Account owner').toEqual([ACCOUNT_OWNER])
    expect(ready.services?.deepseekAccount, 'the real Host did not bind the official Account service').toBe(true)
    expect(['absent', 'state-4'], 'the Web-only Account UI row must start inactive').toContain(webAccountRow(ready)?.state)
    const owner = accountFacts(ready)

    clientA = await scene.startClient({
      label: 'account-a', ...clientDirectories(scene, 'account-a'),
    })
    const b0 = await scene.startClient({
      label: 'account-b0', ...clientDirectories(scene, 'account-b0'),
    })
    expect(clientA.ready.hostPid).toBe(ready.localHost?.hostPid)
    expect(b0.ready.hostPid).toBe(ready.localHost?.hostPid)
    expect(b0.ready.businessPid).not.toBe(clientA.ready.businessPid)

    // C1 — A live first watch and B0's disconnected Settings Account route.
    await submitCommand(clientA, '/new', 'A opens its Host Session')
    const sessionStatus = await clientA.waitForSurfaceStatus(
      status => status.sessionOpen === true && typeof status.openSessionId === 'string',
      'A Host Session opened', 120_000)
    sessionId = sessionStatus.openSessionId as string
    await openAccountPage(clientA, SIGNED_OUT, 'A initial Account watch')
    await waitForFrame(clientA, frame => frame.includes('Sign in'), 'A initial Sign in action')

    const b0Before = await connectedStatus(b0, 'B0')
    await holdHost()
    await oneCarrierSignal(b0)
    await waitDisconnected(b0, 'B0')
    await openSettingsCategory(
      b0,
      'Account',
      frame => frame.includes('DeepSeek Account') || frame.includes('Settings · Account'),
      'B0 offline Account')
    await waitForFrame(b0, frame => frame.includes('unavailable'), 'B0 offline Account last-known state', 30_000)
    expect((await b0.text()).includes(SIGNED_OUT), 'B0 invented a signed-out state while disconnected').toBe(false)
    await releaseHost()

    const b0After = await waitReconnected(b0, b0Before, 'B0')
    expect(b0After.generationId).not.toBe(b0Before.generationId)
    await b0.press('r')
    await waitForFrame(b0, frame => frame.includes(SIGNED_OUT), 'B0 explicit current Account refresh', 30_000)
    await waitForFrame(b0, frame => frame.includes('Sign in'), 'B0 refreshed Sign in action', 20_000)
    await closeNormally(b0, 'B0')
    expect(b0.closed).toBe(true)

    clientB = await scene.startClient({
      label: 'account-b1', ...clientDirectories(scene, 'account-b1'),
    })
    expect(clientB.ready.hostPid).toBe(ready.localHost?.hostPid)
    expect(clientB.ready.businessPid).not.toBe(clientA.ready.businessPid)
    await openAccountPage(clientB, SIGNED_OUT, 'B1 current Account watch')

    // C2 — A's one Host attempt is shared, and B1's stale Cancel never dispatches.
    await selectAccountAction(clientA, 'Sign in', 'A selects Sign in')
    await clientA.press('Enter')
    await waitForFrame(clientA, frame => frame.includes(WAITING_BROWSER), 'A browser attempt', 30_000)
    await waitForFrame(clientB, frame => frame.includes(WAITING_BROWSER), 'B1 observes the shared attempt', 30_000)

    const wrongState = await scene.accountCallback(host, 'wrong-state')
    expect([400, 302], 'the Host accepted a wrong authorization state').toContain(wrongState.status)
    const afterWrongState = await scene.accountObservation(host)
    expect(afterWrongState.authInitCount, 'a wrong-state callback restarted sign-in').toBe(1)
    expect(afterWrongState.exchangeCount, 'a wrong-state callback reached auth_exchange').toBe(0)

    await selectAccountAction(clientA, '← Settings', 'A leaves the live attempt page')
    await clientA.press('Enter')
    await waitForFrame(clientA, frame => frame.includes('Settings · Categories'), 'A Settings after leaving', 30_000)
    await leaveToComposer(clientA, 'A leaves Settings')
    await openAccountPage(clientA, WAITING_BROWSER, 'A reopens the live attempt')
    expect((await scene.accountObservation(host)).authInitCount, 'leaving/reopening the page restarted sign-in').toBe(1)

    await selectAccountAction(clientB, 'Cancel current attempt', 'B1 selects the current Cancel action')
    const beforeGapFacts = await scene.accountObservation(host)
    const cancelBeforeGap = beforeGapFacts.cancelCount
    const b1Before = await connectedStatus(clientB, 'B1')
    await holdHost()
    await oneCarrierSignal(clientB)
    await waitDisconnected(clientB, 'B1')
    const invalidatedFrame = await waitForFrame(clientB, frame => frame.includes('Host state not current'), 'B1 invalidated attempt', 20_000)
    expect(invalidatedFrame.includes('> Cancel current attempt'), 'the retired Cancel remained executable').toBe(false)
    expect((await clientB.text()).includes('/dsh/authorize'), 'B1 kept a stale authorization URL').toBe(false)
    expect((await scene.accountObservation(host)).cancelCount, 'a stale Cancel dispatched during the carrier gap').toBe(cancelBeforeGap)
    await releaseHost()

    const b1After = await waitReconnected(clientB, b1Before, 'B1')
    expect(b1After.generationId).not.toBe(b1Before.generationId)
    await waitForFrame(clientB, frame => frame.includes(WAITING_BROWSER), 'B1 retained the same live attempt', 60_000)
    expect((await scene.accountObservation(host)).cancelCount, 'reconnect replayed the stale Cancel').toBe(cancelBeforeGap)
    expect((await scene.accountObservation(host)).authInitCount, 'reconnect replayed Sign in').toBe(1)
    await clientB.press('Right')
    await clientB.press('r')
    await waitForFrame(clientB, frame => frame.includes(WAITING_BROWSER), 'B1 refreshed the live authorization URL', 30_000)

    // A leaves the page; the Host attempt stays live and is re-read by B1.
    expect((await scene.accountObservation(host)).authInitCount, 'the carrier gap restarted the Host attempt').toBe(1)

    // C3 — the URL comes from the reconnected current Client; Chromium belongs to the Supervisor.
    const current = await scene.accountObservation(host)
    const c3Status = await connectedStatus(clientB, 'B1 current OAuth source')
    expect(c3Status.generationId, 'the OAuth URL source changed generation').toBe(b1After.generationId)
    await waitForFrame(clientB, frame => frame.includes(WAITING_BROWSER), 'B1 current OAuth frame', 30_000)
    let authorizeUrl: string | undefined
    const urlDeadline = Date.now() + 60_000
    while (authorizeUrl === undefined && Date.now() < urlDeadline) {
      const frame = await clientB.text()
      try {
        authorizeUrl = authorizeUrlFromFrame(frame, current.currentStateLength)
      } catch {
        // The live attempt can be painted before its authorization row is readable.
        await sleep(200)
      }
    }
    if (authorizeUrl === undefined) {
      await clientB.press('Right')
      await clientB.press('r')
      const refreshed = await waitForFrame(clientB, frame => frame.includes(WAITING_BROWSER), 'B1 refreshed OAuth frame', 30_000)
      authorizeUrl = authorizeUrlFromFrame(refreshed, current.currentStateLength)
    }
    expect(authorizeUrl, 'the current Client did not paint the exact authorization URL').toBeTypeOf('string')
    await scene.accountAction(host, { kind: 'prepare' })
    const holdRequest: true | undefined = process.env.SPLIT_VITEST_PROCESS_PROBE_POINT === 'account-browser-request-active'
      ? true : undefined
    const completed = await scene.accountAction(host, {
      kind: 'complete-oauth', authorizeUrl, holdRequest,
    })
    expect(completed.completed, 'the real Browser did not complete the callback and authorized DOM').toBe(true)
    await waitForObservation(scene, host,
      facts => facts.exchangeValidCount === 1 && facts.profileCount >= 1 && facts.balanceCount >= 1,
      'official exchange, profile and balance')
    await waitForFrame(clientB,
      frame => frame.includes(SIGNED_IN) && frame.includes('M6 Account') && frame.includes('12.50') && frame.includes('3.0000'),
      'B1 painted the authoritative Account profile and both balances', 60_000)
    const afterOAuth = await expectHostAlive(scene, host, 'after real Browser OAuth')
    expect(accountFacts(afterOAuth)).toEqual(owner)

    // C4 — A's selected Sign out cannot survive carrier invalidation as a write.
    await waitForFrame(clientA, frame => frame.includes(SIGNED_IN), 'A stored Account')
    await waitForFrame(clientA, frame => frame.includes('M6 Account'), 'A detached profile readback')
    await selectAccountAction(clientA, 'Sign out…', 'A paints stored Sign out')

    expect(accountGrantPresent(scene), 'the stored Account grant was absent before the carrier gap').toBe(true)
    const logoutBeforeGap = (await scene.accountObservation(host)).logoutCount
    const aBefore = await connectedStatus(clientA, 'A')
    await holdHost()
    await oneCarrierSignal(clientA)
    await waitDisconnected(clientA, 'A')
    const invalidatedAccountFrame = await waitForFrame(clientA, frame => frame.includes('Host state not current'), 'A stored Account invalidated', 20_000)
    expect(invalidatedAccountFrame.includes('> Sign out…'), 'the retired Sign out remained executable').toBe(false)
    expect((await clientA.text()).includes('Sign out confirmation'), 'a stale Sign out opened a confirmation').toBe(false)
    expect((await scene.accountObservation(host)).logoutCount, 'a stale Sign out revoked the grant').toBe(logoutBeforeGap)
    await releaseHost()

    const aAfter = await waitReconnected(clientA, aBefore, 'A')
    expect(aAfter.generationId).not.toBe(aBefore.generationId)
    await waitForFrame(clientA, frame => frame.includes(SIGNED_IN), 'A restored the stored grant without replay', 60_000)
    expect((await scene.accountObservation(host)).logoutCount, 'reconnect replayed Sign out').toBe(logoutBeforeGap)
    expect(accountGrantPresent(scene), 'the stored Account grant did not survive reconnect').toBe(true)

    await clientA.press('End')
    await clientA.press('Up')
    await clientA.press('Up')
    await waitForFrame(clientA, frame => frame.includes('> Sign out…'), 'A current Sign out risk check', 10_000)
    await clientA.press('Enter')
    await waitForFrame(clientA,
      frame => frame.includes('No running account task is using this account.'),
      'A known-false account-task risk', 30_000)
    await clientA.press('Escape')
    await waitForFrame(clientA, frame => frame.includes('Sign out…'), 'A cancelled the known-false confirmation', 20_000)

    // C5 — a real account-model request makes the risk predicate known-true.
    await leaveToComposer(clientA, 'A leaves Account before model picker')
    await submitCommand(clientA, '/model', 'A opens the model picker')
    await waitForFrame(clientA, frame => frame.includes('Models'), 'A model picker', 30_000)
    await waitForFrame(clientA, frame => frame.includes('[current]') && frame.includes('stub'), 'A live stub row', 30_000)
    await clientA.type('deepseek-account')
    await waitForFrame(clientA, frame => frame.includes('DeepSeek Flash'), 'A deepseek-account model row', 30_000)
    await clientA.press('Enter')
    await waitForFrame(clientA, frame => frame.includes('Reasoning Effort') && frame.includes('Select [Enter]'), 'A inline effort focus', 15_000)
    await clientA.press('Enter')
    await leaveToComposer(clientA, 'A leaves committed model picker')
    const taskBoundary = scene.sessionEvents(sessionId)?.length ?? 0
    await clientA.submit('P3B account running-task authority proof')
    await waitForObservation(scene, host,
      facts => facts.messageCount >= 1 && facts.heldRequestActive,
      'Platform received and held the deepseek-account model request')
    const turnStart = await scene.waitForSessionEvent(sessionId, taskBoundary,
      event => event.type === 'turn/start', 'the Account model prompt turn', 30_000)
    const modelContext = await scene.waitForSessionEvent(sessionId, taskBoundary,
      event => event.type === 'request/context'
        && Number(event.seq) > Number(turnStart.seq)
        && event.data?.provider === 'deepseek-account'
        && event.data?.model === 'deepseek-flash',
      'the held deepseek-account model request context', 30_000)

    await clientB.press('End')
    await clientB.press('Up')
    await clientB.press('Up')
    await waitForFrame(clientB, frame => frame.includes('> Sign out…'), 'B1 current Sign out risk check', 10_000)
    await clientB.press('Enter')
    await waitForFrame(clientB,
      frame => frame.includes('A running agent is using a deepseek-account model'),
      'B1 known-true account-task risk', 30_000)
    await clientB.press('Escape')
    await waitForFrame(clientB, frame => frame.includes('Sign out…'), 'B1 cancelled the risk confirmation', 20_000)

    const ownerBeforeWeb = accountFacts(await expectHostAlive(scene, host, 'before Web enable'))
    await setWebRuntime(clientB, true, 'B1 enables Web')
    const enabledStatus = await expectHostAlive(scene, host, 'with Web enabled')
    expect(webAccountRow(enabledStatus)?.state, 'the official Web Account UI row did not activate').toBe('active')
    expect(accountFacts(enabledStatus), 'Web enable remounted the Host Account owner').toEqual(ownerBeforeWeb)
    const notificationsBeforeMenu = (await scene.accountObservation(host)).notificationCount
    const webMenu = await scene.accountAction(host, { kind: 'web-menu' })
    expect(webMenu.signedOutVisible, 'the real Web Account menu did not show Sign out').toBe(true)
    await waitForObservation(scene, host,
      facts => facts.notificationCount > notificationsBeforeMenu,
      'authenticated Web Account notification request')
    const duringWeb = await scene.accountObservation(host)
    expect(duringWeb.logoutCount, 'Web enable signed out the TUI Account').toBe(logoutBeforeGap)
    expect(duringWeb.messageCount, 'Web enable touched the held account request').toBeGreaterThanOrEqual(1)
    expect(duringWeb.heldRequestActive, 'Web enable closed the held account request').toBe(true)

    await setWebRuntime(clientB, false, 'B1 disables Web')
    const disabledStatus = await expectHostAlive(scene, host, 'after Web disable')
    expect(accountFacts(disabledStatus), 'Web disable remounted the Host Account owner').toEqual(ownerBeforeWeb)
    expect(webAccountRow(disabledStatus)?.state, 'the Web Account UI row remained active').not.toBe('active')
    const afterWeb = await scene.accountObservation(host)
    expect(afterWeb.logoutCount, 'Web disable signed out the TUI Account').toBe(logoutBeforeGap)
    expect(afterWeb.heldRequestActive, 'Web disable closed the held account request').toBe(true)

    await leaveToComposer(clientB, 'B1 leaves Host Web UI')
    await openAccountPage(clientB, SIGNED_IN, 'B1 stored Account before sign-out')
    await clientB.press('End')
    await clientB.press('Up')
    await clientB.press('Up')
    await waitForFrame(clientB, frame => frame.includes('> Sign out…'), 'B1 final Sign out', 10_000)
    await clientB.press('Enter')
    await waitForFrame(clientB,
      frame => frame.includes('A running agent is using a deepseek-account model'),
      'B1 confirmed the known-true risk')
    await clientB.press('Enter')
    await waitForFrame(clientB, frame => frame.includes(SIGNED_OUT), 'B1 sign-out settlement', 60_000)
    const turnEnd = await scene.waitForSessionEvent(sessionId, taskBoundary,
      event => event.type === 'turn/end'
        && Number(event.seq) > Number(modelContext.seq)
        && event.data?.reason?.kind === 'aborted'
        && event.data?.reason?.reason?.kind === 'hook'
        && event.data?.reason?.reason?.reason === 'deepseek-account/signed-out',
      'the official held Account task terminal', 30_000)
    expect(Number(turnEnd.seq), 'the held Account task did not terminal after sign-out').toBeGreaterThan(Number(modelContext.seq))
    const revoked = await waitForObservation(scene, host,
      facts => facts.messageClosed && !facts.heldRequestActive && facts.logoutCount === logoutBeforeGap + 1,
      'SSE close and one background revocation')
    expect(revoked.logoutCount, 'sign-out revoked the grant more than once').toBe(logoutBeforeGap + 1)
    await openAccountPage(clientA, SIGNED_OUT, 'A observes the same Host sign-out')
    await waitForFrame(clientB, frame => frame.includes(SIGNED_OUT), 'B1 retained the shared sign-out', 10_000)
    await expectHostAlive(scene, host, 'after sign-out')
    assertIndependentApiKeyRetained(scene)
    expect(accountGrantPresent(scene), 'the official sign-out left the Account grant stored').toBe(false)

    // C6 — two explicit failure-path attempts; reconnect and observation never retry.
    await selectAccountAction(clientB, 'Sign in', 'B1 explicit wrong-code Sign in')
    await clientB.press('Enter')
    await waitForFrame(clientB, frame => frame.includes(WAITING_BROWSER), 'B1 wrong-code attempt', 30_000)
    const wrongCode = await scene.accountCallback(host, 'wrong-code')
    expect(wrongCode.control, 'the wrong-code callback control did not reach the Host').toBe('wrong-code')
    await waitForObservation(scene, host,
      facts => facts.wrongCodeRejected && facts.exchangeValidCount === 1,
      'Platform rejected the wrong code after exact PKCE validation')
    const wrongCodeFrame = await waitForFrame(clientB, frame => frame.includes('Error code'), 'B1 wrong-code failure projection', 30_000)
    expect(wrongCodeFrame.includes(SIGNED_IN), 'a rejected code produced a stored Account grant').toBe(false)
    expect(accountGrantPresent(scene), 'the wrong-code attempt created a stored grant').toBe(false)
    expect((await scene.accountObservation(host)).authInitCount, 'the failed attempt was replayed').toBe(2)

    // Enter on the current failed-attempt action starts one fresh, explicit attempt.
    await clientB.press('Enter')
    await waitForFrame(clientB, frame => frame.includes(WAITING_BROWSER), 'B1 final exact attempt', 30_000)
    await selectAccountAction(clientB, 'Cancel current attempt', 'B1 exact-attempt Cancel')
    await clientB.press('Enter')
    await waitForFrame(clientB, frame => frame.includes('cancelled'), 'B1 exact cancellation', 30_000)
    const finalFacts = await waitForObservation(scene, host,
      facts => facts.cancelValidCount === cancelBeforeGap + 1,
      'official Cancel matched the exact attempt')
    expect(finalFacts.authInitCount, 'the normal path must contain exactly three explicit sign-ins').toBe(3)
    expect(finalFacts.cancelCount, 'the exact attempt was cancelled more than once').toBe(cancelBeforeGap + 1)
    expect(finalFacts.exchangeValidCount, 'a failed attempt reached a successful grant').toBe(1)
    expect(finalFacts.logoutCount, 'the sign-out revocation was repeated').toBe(logoutBeforeGap + 1)
    expect(finalFacts.clientVersionMismatchCount, 'an Account request carried the wrong client version').toBe(0)
    expect(finalFacts.failureCount, 'the controlled Platform rejected an owned request').toBe(0)
    expect(accountGrantPresent(scene), 'the exact Cancel left a stored grant').toBe(false)
    expect((await expectHostAlive(scene, host, 'final Host identity')).entries
      ?.find((entry: Record<string, any>) => entry?.id === ACCOUNT_OWNER)?.fiberUid).toBe(owner.fiberUid)

    await closeNormally(clientA, 'Account A')
    await closeNormally(clientB, 'Account B1')
    await scene.stopHost(host)
    host = undefined
  } catch (error) {
    primary = error
    throw error
  } finally {
    let cleanupError: unknown
    try {
      await releaseHost()
    } catch (error) {
      cleanupError = error
    }
    for (const client of [clientB, clientA]) {
      if (client === undefined || client.closed) continue
      try {
        await leaveToComposer(client, `${client.label} cleanup`)
      } catch (error) {
        cleanupError = cleanupError === undefined ? error : new AggregateError([asError(cleanupError), asError(error)],
          'the Account test could not return every Client to the composer')
      }
    }
    try {
      await scene.dispose()
    } catch (error) {
      cleanupError = cleanupError === undefined ? error : new AggregateError([asError(cleanupError), asError(error)],
        'the Account test failed during multiple cleanup steps')
    }
    if (cleanupError !== undefined) {
      if (primary !== undefined) {
        throw new AggregateError([primary, asError(cleanupError)],
          'the Account test failed and its Scene cleanup also failed')
      }
      throw cleanupError
    }
  }
})
