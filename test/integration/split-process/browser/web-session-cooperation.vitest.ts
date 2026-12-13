/**
 * Web Session cooperation: the real Browser and the real Split TUI observe and
 * settle independent Host Sessions through the official Question card. ONE real
 * Browser/Host/TUI Scene drives two distinct real Sessions, one browser-first
 * and one tui-first; each Question settles exactly once and the other seat
 * converges on the SAME current question identity, never a stale settlement.
 *
 * Evidence level: real packed Host + real TUI + real Chromium on two Sessions.
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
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
import {
  closeWebPage,
  enableWeb,
  leaveToComposer,
  waitForFrame,
} from '../../../support/split-process-web-ui.ts'
import { settingsDocumentPath } from '../../../support/split-process-web-provider-page.ts'

function clientDirectories(scene: SplitProcessScene, label: string): { cwd: string; home: string } {
  const root = join(scene.workDir, 'clients', label)
  const cwd = join(root, 'cwd')
  const home = join(root, 'home')
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { cwd, home }
}

function readC1Events(root: string): Array<Record<string, any>> {
  const path = join(root, 'events.jsonl')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
}

async function waitForC1(
  root: string,
  kind: string,
  label: string,
  predicate: (event: Record<string, any>) => boolean = () => true,
  timeoutMs = 180_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const event = readC1Events(root).find(candidate => candidate.kind === kind && predicate(candidate))
    if (event !== undefined) return event
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: the Host fixture never recorded ${kind}`)
    await sleep(50)
  }
}

function readPromptEvidence(path: string): Array<Record<string, any>> {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
}

/** The model-request evidence appended after `after` lines. */
async function waitForPromptEvidenceAfter(
  path: string,
  after: number,
  predicate: (record: Record<string, any>) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const record = readPromptEvidence(path).slice(after).find(predicate)
    if (record !== undefined) return record
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: the fixture never recorded the matching model request`)
    await sleep(50)
  }
}

async function newTuiSession(
  client: SplitProcessClient,
  label: string,
  previous?: string,
): Promise<string> {
  await leaveToComposer(client, `${label} composer`)
  await client.press('Escape').catch(() => undefined)
  await sleep(800)
  await client.submit('/new')
  const status = await client.waitForSurfaceStatus(
    candidate => candidate.sessionOpen === true && typeof candidate.openSessionId === 'string'
      && (previous === undefined || candidate.openSessionId !== previous),
    `${label} Session`, 120_000)
  const sessionId = status.openSessionId as string
  await waitForFrame(client, frame => frame.includes(sessionId) && /❯/u.test(frame),
    `${label} composer ready`, 60_000)
  return sessionId
}

async function resumeTuiSession(client: SplitProcessClient, sessionId: string, label: string): Promise<void> {
  await leaveToComposer(client, `${label} composer`)
  await client.submit(`/resume ${sessionId}`)
  await client.waitForSurfaceStatus(
    candidate => candidate.sessionOpen === true && candidate.openSessionId === sessionId,
    `${label} resumed Session`, 120_000)
  await waitForFrame(client, frame => frame.includes(sessionId) && /❯/u.test(frame),
    `${label} composer ready`, 60_000)
}

async function closeTui(client: SplitProcessClient, label: string): Promise<void> {
  if (client.closed) return
  await leaveToComposer(client, `${label} exit`)
  await client.submit('/exit')
  const deadline = Date.now() + 60_000
  let choice = false
  for (;;) {
    const state = await client.state().catch(() => undefined)
    if (state?.exited === true) break
    if (!choice) {
      const frame = await client.text().catch(() => '')
      if (frame.includes('Disconnect from dsh-pi-tui')) {
        await client.press('Enter').catch(() => undefined)
        choice = true
      }
    }
    if (Date.now() >= deadline) throw new Error(`${label}: the TUI did not exit`)
    await sleep(100)
  }
  expect(await client.close(), `${label} normal exit`).toEqual({ code: 0, signal: null })
}

interface Prepared {
  readonly scene: SplitProcessScene
  readonly host: SplitProcessHostHandle
  readonly client: SplitProcessClient
  readonly workRoot: string
}

async function prepare(
  scenario: 'question' | 'approval-allow' | 'approval-reject' | 'web-workspace-changes' = 'question',
  webUi: true | 'fresh' = true,
): Promise<Prepared> {
  const scene = await createSplitProcessScene({ browser: true })
  try {
    const host = await scene.startHost({ scenario, webUi })
    const workRoot = host.workloadRoot
    expect(workRoot, 'the Question Host has no workload root').toBeTruthy()
    const client = await scene.startClient({ label: 'coop-tui', ...clientDirectories(scene, 'coop-tui') })
    await enableWeb(client, 'coop enable')
    await closeWebPage(client, 'coop enable')
    const login = await scene.webAction(host, { kind: 'login' })
    expect(login.shellReady, 'the Browser shell never became ready').toBe(true)
    return { scene, host, client, workRoot: workRoot as string }
  } catch (error) {
    await scene.dispose()
    throw error
  }
}

async function finish(prepared: Prepared): Promise<void> {
  const { scene, host, client } = prepared
  const failures: Error[] = []
  const asFailure = (error: unknown): Error => error instanceof Error ? error : new Error(String(error))
  if (!client.closed) {
    try { await closeTui(client, 'coop TUI') } catch (error) { failures.push(asFailure(error)) }
  }
  if (!host.exited) {
    try { await scene.stopHost(host) } catch (error) { failures.push(asFailure(error)) }
  }
  // FINALIZE and the Supervisor exit still run even after a failed close.
  try { await scene.dispose() } catch (error) { failures.push(asFailure(error)) }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, 'coop cleanup failed')
}

test('browser and tui each settle an independent Question once and the other seat converges', async () => {
  const prepared = await prepare()
  const { scene, host, client, workRoot } = prepared
  let primary: unknown
  try {
    // ── Segment 1: browser-first, the TUI owns the first Session ───────────
    const created = await scene.webAction(host, { kind: 'new-session' })
    const sessionId = created.sessionId as string
    expect(sessionId, 'the Browser did not create the Question Session').toBeTruthy()
    await resumeTuiSession(client, sessionId, 'browser-first')
    await scene.webAction(host, { kind: 'send-prompt', text: 'cq-browser-first' })
    await waitForC1(workRoot, 'question-request', 'the Browser-first Question request',
      event => event.sessionId === sessionId)
    // Both seats paint the current pending card before the winner acts.
    await waitForFrame(client, frame => frame.includes('[1] Proceed'), 'the TUI Question card', 120_000)
    const card = await scene.webAction(host, { kind: 'question-read' })
    expect(typeof card.callId, 'the Browser has no current question-card identity').toBe('string')
    expect((card.callId as string).length, 'the Browser question-card identity is empty').toBeGreaterThan(0)
    expect((card.options as Array<Record<string, any>>).map(option => option.label),
      'the Browser Question options').toEqual(expect.arrayContaining(['Proceed', 'Cancel']))
    expect(card.answered, 'the Browser Question was already answered before the winner acted').toBe(false)
    expect((card.options as Array<Record<string, any>>).some(option => option.disabled === false),
      'the Browser Question had no answerable option before the winner acted').toBe(true)
    const answered = await scene.webAction(host, { kind: 'question-answer', option: 'Proceed' })
    expect(answered.selected, 'the Browser selected another option').toBe('Proceed')
    const settled = await waitForC1(workRoot, 'question-settled', 'the Browser-first settlement',
      event => event.sessionId === sessionId)
    expect(settled.answers?.[0]?.selected?.[0], 'the Host did not receive Proceed').toBe('Proceed')
    await waitForFrame(client, frame => frame.includes('question answered'), 'the TUI convergence', 180_000)
    await waitForFrame(client, frame => !frame.includes('[1] Proceed'), 'the TUI card withdrawal', 120_000)
    const browserSettled = await scene.webAction(host, { kind: 'question-settled', callId: card.callId })
    expect(browserSettled.settled, 'the Browser card did not withdraw').toBe(true)
    await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'turn/end', 'the Browser-first Turn terminal', 120_000)
    const durable = scene.sessionEvents(sessionId) ?? []
    expect(durable.filter(event => event.type === 'tool/result').length,
      'the Browser-first Question produced more than one tool result').toBe(1)
    expect(durable.filter(event => event.type === 'turn/end').length,
      'the Browser-first Question produced more than one terminal').toBe(1)

    // ── Segment 2: tui-first on a SECOND real Session ──────────────────────
    // The same real Host/Browser/TUI drives a second Session: the Session and
    // the pending Question are independent identities, not another install.
    const secondCreated = await scene.webAction(host, { kind: 'new-session' })
    const secondSessionId = secondCreated.sessionId as string
    expect(secondSessionId, 'the Browser did not create the second Question Session').toBeTruthy()
    expect(secondSessionId, 'the second Question reused the first Session identity').not.toBe(sessionId)
    await resumeTuiSession(client, secondSessionId, 'tui-first')
    await scene.webAction(host, { kind: 'send-prompt', text: 'cq-tui-first' })
    await waitForC1(workRoot, 'question-request', 'the TUI-first Question request',
      event => event.sessionId === secondSessionId)
    await waitForFrame(client, frame => frame.includes('[1] Proceed'), 'the TUI-first Question card', 120_000)
    const secondCard = await scene.webAction(host, { kind: 'question-read' })
    expect(typeof secondCard.callId, 'the Browser has no current question-card identity').toBe('string')
    expect((secondCard.callId as string).length, 'the Browser question-card identity is empty').toBeGreaterThan(0)
    expect(secondCard.callId, 'the second Question reused the first card identity').not.toBe(card.callId)
    expect(secondCard.answered, 'the Browser Question was already answered before the TUI acted').toBe(false)
    expect((secondCard.options as Array<Record<string, any>>).some(option => option.disabled === false),
      'the Browser Question had no answerable option before the TUI acted').toBe(true)
    await client.type('1')
    await waitForFrame(client, frame => frame.includes('Review your answer before submit'), 'the TUI review', 30_000)
    await client.press('Enter')
    const secondSettled = await waitForC1(workRoot, 'question-settled', 'the TUI-first settlement',
      event => event.sessionId === secondSessionId)
    expect(secondSettled.answers?.[0]?.selected?.[0], 'the Host did not receive the TUI Proceed').toBe('Proceed')
    await waitForFrame(client, frame => frame.includes('question answered'), 'the TUI-first answer', 180_000)
    await waitForFrame(client, frame => !frame.includes('[1] Proceed'), 'the TUI-first card withdrawal', 120_000)
    const secondBrowserSettled = await scene.webAction(host, { kind: 'question-settled', callId: secondCard.callId })
    expect(secondBrowserSettled.settled, 'the Browser did not observe the TUI-first settlement').toBe(true)
    await scene.waitForSessionEvent(secondSessionId, 0,
      event => event.type === 'turn/end', 'the TUI-first Turn terminal', 120_000)
    const secondDurable = scene.sessionEvents(secondSessionId) ?? []
    expect(secondDurable.filter(event => event.type === 'tool/result').length,
      'the TUI-first Question produced more than one tool result').toBe(1)
    expect(secondDurable.filter(event => event.type === 'turn/end').length,
      'the TUI-first Question produced more than one terminal').toBe(1)
    // The second settlement must not rewrite the first Session's durable facts.
    const firstAfterSecond = scene.sessionEvents(sessionId) ?? []
    expect(firstAfterSecond.filter(event => event.type === 'tool/result').length,
      'the second settlement wrote the first Session').toBe(1)
    expect(firstAfterSecond.filter(event => event.type === 'turn/end').length,
      'the second settlement re-terminated the first Session').toBe(1)
  } catch (error) {
    primary = error
  }
  try {
    await finish(prepared)
  } catch (error) {
    if (primary !== undefined) throw new AggregateError([primary, error], 'coop cleanup failed')
    throw error
  }
  if (primary !== undefined) throw primary
})

test('browser allow settles one approval and the tui converges', async () => {
  const prepared = await prepare('approval-allow')
  const { scene, host, client, workRoot } = prepared
  let primary: unknown
  try {
    const created = await scene.webAction(host, { kind: 'new-session' })
    const sessionId = created.sessionId as string
    expect(sessionId, 'the Browser did not create the Approval Session').toBeTruthy()
    await resumeTuiSession(client, sessionId, 'approval-browser')
    await scene.webAction(host, { kind: 'send-prompt', text: 'ca-browser-allow' })
    const request = await waitForC1(workRoot, 'approval-request', 'the Browser-first Approval request',
      event => event.sessionId === sessionId)
    await waitForFrame(client, frame => frame.includes('[y] Allow once'), 'the TUI Approval sheet', 120_000)
    const card = await scene.webAction(host, { kind: 'approval-read' })
    expect(typeof card.approvalId, 'the Browser has no current approval-card identity').toBe('string')
    expect((card.approvalId as string).length, 'the Browser approval-card identity is empty').toBeGreaterThan(0)
    expect(typeof request.callId, 'the Host approval request has no call ID').toBe('string')
    expect((card.buttons as Array<Record<string, any>>).map(button => button.text),
      'the Browser Approval buttons').toEqual(expect.arrayContaining(['Allow once']))
    expect((card.buttons as Array<Record<string, any>>).some(button => button.disabled === false),
      'the Browser Approval had no answerable decision before the winner acted').toBe(true)
    expect(card.busy, 'the Browser Approval was already busy before the winner acted').toBe(false)
    const answer = await scene.webAction(host, { kind: 'approval-answer', button: 'Allow once' })
    expect(answer.settled, 'the Browser Allow did not settle the card').toBe(true)
    const settled = await waitForC1(workRoot, 'approval-settled', 'the Browser-first Approval settlement',
      event => event.callId === request.callId)
    expect(settled.outcome, 'the Host did not receive the Allow decision').toBe('allowed-once')
    await waitForFrame(client, frame => frame.includes('approval settled'), 'the TUI approval convergence', 180_000)
    await waitForFrame(client, frame => !frame.includes('[y] Allow once'), 'the TUI Approval withdrawal', 120_000)
    expect(existsSync(join(workRoot, 'approval-allow.marker')),
      'the allowed harmless command did not run on the Host').toBe(true)
    const decided = (scene.sessionEvents(sessionId) ?? []).filter(event => event.type === 'approval/decided')
    expect(decided.length, 'the Browser-first Approval decided more than once').toBe(1)
  } catch (error) {
    primary = error
  }
  try {
    await finish(prepared)
  } catch (error) {
    if (primary !== undefined) throw new AggregateError([primary, error], 'coop cleanup failed')
    throw error
  }
  if (primary !== undefined) throw primary
})

test('tui reject settles one approval and the browser converges', async () => {
  const prepared = await prepare('approval-reject')
  const { scene, host, client, workRoot } = prepared
  let primary: unknown
  try {
    const created = await scene.webAction(host, { kind: 'new-session' })
    const sessionId = created.sessionId as string
    expect(sessionId, 'the Browser did not create the Approval Session').toBeTruthy()
    await resumeTuiSession(client, sessionId, 'approval-tui')
    await scene.webAction(host, { kind: 'send-prompt', text: 'ca-tui-reject' })
    const request = await waitForC1(workRoot, 'approval-request', 'the TUI-first Approval request',
      event => event.sessionId === sessionId)
    await waitForFrame(client, frame => frame.includes('[y] Allow once'), 'the TUI-first Approval sheet', 120_000)
    const card = await scene.webAction(host, { kind: 'approval-read' })
    expect(typeof card.approvalId, 'the Browser has no current approval-card identity').toBe('string')
    expect((card.approvalId as string).length, 'the Browser approval-card identity is empty').toBeGreaterThan(0)
    expect(typeof request.callId, 'the Host approval request has no call ID').toBe('string')
    expect((card.buttons as Array<Record<string, any>>).some(button => button.disabled === false),
      'the Browser Approval had no answerable decision before the TUI acted').toBe(true)
    expect(card.busy, 'the Browser Approval was already busy before the TUI acted').toBe(false)
    await client.press('n')
    const settled = await waitForC1(workRoot, 'approval-settled', 'the TUI-first Approval settlement',
      event => event.callId === request.callId)
    expect(settled.outcome, 'the Host did not receive the Reject decision').toBe('rejected')
    await waitForFrame(client, frame => frame.includes('approval settled'), 'the TUI-first convergence', 180_000)
    const browserSettled = await scene.webAction(host, { kind: 'approval-settled', approvalId: card.approvalId })
    expect(browserSettled.settled, 'the Browser did not observe the TUI-first settlement').toBe(true)
    expect(existsSync(join(workRoot, 'approval-reject.marker')),
      'the rejected command ran on the Host').toBe(false)
    expect((scene.sessionEvents(sessionId) ?? []).filter(event => event.type === 'approval/decided').length,
      'the TUI-first Approval decided more than once').toBe(1)
  } catch (error) {
    primary = error
  }
  try {
    await finish(prepared)
  } catch (error) {
    if (primary !== undefined) throw new AggregateError([primary, error], 'coop cleanup failed')
    throw error
  }
  if (primary !== undefined) throw primary
})


test('fresh welcome and appearance persist through the official web settings layer', async () => {
  const prepared = await prepare('question', 'fresh')
  const { scene, host } = prepared
  const userConfig = (ns: string): Record<string, any> | undefined => {
    const rows = parseYaml(readFileSync(settingsDocumentPath(scene.installation.profileDir), 'utf8'))
    if (!Array.isArray(rows)) return undefined
    const row = rows.filter(entry => entry !== null && typeof entry === 'object' && entry.id === ns).at(-1)
    return row?.config !== null && typeof row?.config === 'object' ? row.config : undefined
  }
  let primary: unknown
  try {
    expect(userConfig('ui-settings-general')?.welcomeNoticeVersion,
      'the fresh profile already acknowledged the Welcome').toBeUndefined()
    expect(userConfig('ui-theme')?.preference,
      'the fresh profile already pinned the target theme').not.toBe('light')
    const welcome = await scene.webAction(host, { kind: 'welcome', acknowledge: true })
    expect(welcome.acknowledged, 'the fresh Welcome acknowledgment was not applied').toBe(true)
    let welcomeVersion
    const welcomeDeadline = Date.now() + 30_000
    while (Date.now() < welcomeDeadline) {
      welcomeVersion = userConfig('ui-settings-general')?.welcomeNoticeVersion
      if (typeof welcomeVersion === 'string' && welcomeVersion !== '') break
      await sleep(100)
    }
    expect(typeof welcomeVersion, 'the Welcome acknowledgment did not reach the official USER layer').toBe('string')
    const appearance = await scene.webAction(host, { kind: 'appearance-theme', theme: 'light' })
    expect(appearance.painted, 'the Appearance page did not paint the chosen theme').toBe(true)
    let preference
    const themeDeadline = Date.now() + 30_000
    while (Date.now() < themeDeadline) {
      preference = userConfig('ui-theme')?.preference
      if (preference === 'light') break
      await sleep(100)
    }
    expect(preference, 'the chosen theme did not reach the official USER layer').toBe('light')
    const current = await scene.webAction(host, { kind: 'theme-read' })
    expect(current.selected, 'the Appearance page did not paint the light theme as selected').toBe('light')
    await scene.webAction(host, { kind: 'reload' })
    const reloaded = await scene.webAction(host, { kind: 'theme-read' })
    expect(reloaded.selected, 'the chosen theme did not survive the official reload').toBe('light')
    await scene.webAction(host, { kind: 'login-fresh' })
    const persisted = await scene.webAction(host, { kind: 'theme-read' })
    expect(persisted.selected, 'the chosen theme did not survive a fresh authenticated page').toBe('light')
  } catch (error) {
    primary = error
  }
  try {
    await finish(prepared)
  } catch (error) {
    if (primary !== undefined) throw new AggregateError([primary, error], 'coop cleanup failed')
    throw error
  }
  if (primary !== undefined) throw primary
})


test('browser and tui keep independent session views and two identical occurrences', async () => {
  const prepared = await prepare('web-workspace-changes')
  const { scene, host, client, workRoot } = prepared
  let primary: unknown
  try {
    const created = await scene.webAction(host, { kind: 'new-session' })
    const browserSession = created.sessionId as string
    expect(browserSession, 'the Browser did not create Session B').toBeTruthy()
    await resumeTuiSession(client, browserSession, 'same-text B')
    const sameText = `same-occurrence-${String(Date.now())}`
    await scene.webAction(host, { kind: 'send-prompt', text: sameText })
    await scene.waitForSessionEvent(browserSession, 0,
      event => event.type === 'user/message' && JSON.stringify(event).includes(sameText),
      'the Browser occurrence', 120_000)
    await client.submit(sameText)
    const sameDeadline = Date.now() + 120_000
    let occurrences: Array<Record<string, any>> = []
    let terminals: Array<Record<string, any>> = []
    while (Date.now() < sameDeadline) {
      const events = scene.sessionEvents(browserSession) ?? []
      occurrences = events.filter(event => event.type === 'user/message' && JSON.stringify(event).includes(sameText))
      terminals = events.filter(event => event.type === 'turn/end')
      if (occurrences.length >= 2 && terminals.length >= 2) break
      await sleep(100)
    }
    expect(occurrences.length, 'the same text was deduplicated into one occurrence').toBe(2)
    expect(new Set(occurrences.map(event => event.data?.id)).size,
      'the two identical occurrences reused one message identity').toBe(2)
    expect(terminals.length, 'the two identical occurrences did not each finish').toBe(2)
    await sleep(1_000)
    const answered = (scene.sessionEvents(browserSession) ?? [])
      .filter(event => event.type === 'assistant/message')
    expect(answered.length, 'the two identical occurrences produced no visible answers').toBeGreaterThanOrEqual(2)

    const tuiSession = await newTuiSession(client, 'independent A', browserSession)
    expect(tuiSession, 'the TUI did not create Session A').toBeTruthy()
    expect(tuiSession).not.toBe(browserSession)
    const browserOnly = `browser-view-${String(Date.now())}`
    await scene.webAction(host, { kind: 'send-prompt', text: browserOnly })
    await scene.waitForSessionEvent(browserSession, 0,
      event => event.type === 'user/message' && JSON.stringify(event).includes(browserOnly),
      'the Browser stayed on Session B', 120_000)
    expect((scene.sessionEvents(tuiSession) ?? []).some(event => JSON.stringify(event).includes(browserOnly)),
      'the Browser prompt crossed into the TUI Session A').toBe(false)
    await client.submit(`tui-view-${String(Date.now())}`)
    await scene.waitForSessionEvent(tuiSession, 0,
      event => event.type === 'user/message' && JSON.stringify(event).includes('tui-view-'),
      'the TUI stayed on Session A', 120_000)

    const refMarker = `ref-${sameText}`
    const promptEvidencePath = host.promptEvidencePath
    if (typeof promptEvidencePath !== 'string' || promptEvidencePath === '') {
      throw new Error('the Host exposes no official model-request evidence sink')
    }
    const referenceEvidenceBefore = readPromptEvidence(promptEvidencePath).length
    const reference = await scene.webAction(host, {
      kind: 'reference',
      sessionId: browserSession,
      candidateSessionId: tuiSession,
      marker: refMarker,
    })
    expect(reference.candidatesObserved, 'the official Session reference candidates were not observed').toBe(true)
    expect(reference.candidateSessionId, 'the Browser referenced another Session').toBe(tuiSession)
    expect(reference.inserted, 'the official Session reference was not inserted').toBe(true)
    // The reference is model-facing only when the CURRENT request carries the
    // official Referenced sessions additional context.
    const referenceRequest = await waitForPromptEvidenceAfter(promptEvidencePath, referenceEvidenceBefore,
      record => record.referencedSessions === true,
      'the reference model request')
    expect(referenceRequest.referencedSessions,
      'the reference request carried no official Referenced sessions context').toBe(true)
    const refUser = await scene.waitForSessionEvent(browserSession, 0,
      event => event.type === 'user/message' && JSON.stringify(event).includes(refMarker),
      'the Browser reference user/message', 120_000)
    expect(typeof reference.label, 'the Browser reference has no actual candidate label').toBe('string')
    expect(JSON.stringify(refUser), 'the target user/message did not carry the referenced label')
      .toContain(`@${reference.label}`)
    expect(String(reference.mention), 'the Browser reference has no canonical session URI')
      .toContain('dsh-session:')
    expect((scene.sessionEvents(tuiSession) ?? []).some(event => JSON.stringify(event).includes(refMarker)),
      'the Browser reference crossed into the TUI Session A').toBe(false)

    // The feedback writes one Host item for the Session's completed assistant
    // message, with the same message identity.
    const feedbackBefore = (scene.sessionEvents(browserSession) ?? []).length
    const feedback = await scene.webAction(host, { kind: 'message-feedback' })
    expect(feedback.submitted, 'the official Web feedback was not submitted').toBe(true)
    const feedbackEvent = await scene.waitForSessionEvent(browserSession, feedbackBefore,
      event => event.type === 'feedback/message-put', 'the Host feedback write', 120_000)
    const feedbackItem = feedbackEvent.data?.item
    expect(feedbackItem?.rating, 'the Host feedback rating').toBe('positive')
    expect(feedbackItem?.category, 'the Host feedback category').toBe('task-result')
    expect(typeof feedbackItem?.messageId, 'the Host feedback has no message identity').toBe('string')
    const assistantMessages = (scene.sessionEvents(browserSession) ?? [])
      .filter(event => event.type === 'assistant/message')
    expect(assistantMessages.some(event => JSON.stringify(event).includes(feedbackItem.messageId)),
      'the feedback message id does not identify an assistant message').toBe(true)

    const inventory = await scene.webAction(host, { kind: 'plugin-inventory' })
    expect(inventory.connectionEnabled, 'the official plugin inventory omitted the connection bundle').toBe(true)
    expect(inventory.connectionPhase, 'the connection bundle is not active').toBe('active')
    expect(workRoot, 'the fixture work root').toBeTruthy()
  } catch (error) {
    primary = error
  }
  try {
    await finish(prepared)
  } catch (error) {
    if (primary !== undefined) throw new AggregateError([primary, error], 'coop cleanup failed')
    throw error
  }
  if (primary !== undefined) throw primary
})

test('browser observes host loss and a cold host resumes the same durable session', async () => {
  const scene = await createSplitProcessScene({ browser: true })
  let oldHost: SplitProcessHostHandle | undefined
  let nextHost: SplitProcessHostHandle | undefined
  let oldTui: SplitProcessClient | undefined
  let freshTui: SplitProcessClient | undefined
  const nonce = `loss-${String(Date.now())}`
  try {
    oldHost = await scene.startHost({ scenario: 'long-turn', crashSignal: 'SIGKILL', webUi: true })
    oldTui = await scene.startClient({ label: 'loss-tui', ...clientDirectories(scene, 'loss-tui') })
    await enableWeb(oldTui, 'loss enable')
    await closeWebPage(oldTui, 'loss enable')
    // The old TUI is retired normally before the Host death; Case D proves
    // the Browser continuity and the FRESH TUI resume, not a second TUI
    // terminal semantics (Case A owns the terminal-owner-loss evidence).
    await closeTui(oldTui, 'loss old TUI')
    oldTui = undefined
    const login = await scene.webAction(oldHost, { kind: 'login' })
    expect(login.shellReady, 'the old Browser shell never became ready').toBe(true)
    const created = await scene.webAction(oldHost, { kind: 'new-session' })
    const sessionId = created.sessionId as string
    expect(sessionId, 'the Browser did not create the loss Session').toBeTruthy()
    const pendingMarker = `${nonce}-pending`
    await scene.webAction(oldHost, { kind: 'send-prompt', text: pendingMarker })
    await waitForC1(oldHost.workloadRoot as string, 'long-turn-held', 'the held loss Turn',
      event => event.sessionId === sessionId)
    const beforeKill = scene.sessionEvents(sessionId) ?? []
    expect(beforeKill.filter(event => event.type === 'user/message'
      && JSON.stringify(event).includes(pendingMarker)).length,
    'the pending Browser prompt was not committed exactly once before the SIGKILL').toBe(1)
    expect(beforeKill.some(event => event.type === 'assistant/message' || event.type === 'turn/end'),
      'the pending turn settled before the SIGKILL').toBe(false)

    const beforeBody = await scene.webAction(oldHost, { kind: 'body-text' })
    expect(beforeBody.text, 'the pre-kill Browser body already advertised the offline state')
      .not.toMatch(/offline|disconnected|reconnect|connection (?:lost|failed)|cannot connect/iu)
    const marks = await scene.webAction(oldHost, { kind: 'observation-marks' })
    const oldInstance = oldHost.ready.localHost.instanceId
    await scene.signalEntry(oldHost, 'SIGKILL')
    const killed = await scene.finishEntry(oldHost)
    expect(killed.signal, 'the Host was not killed by its declared SIGKILL').toBe('SIGKILL')
    const offline = await scene.webAction(oldHost,
      { kind: 'offline', marks: marks as { readonly failed: number; readonly console: number } })
    expect(offline.offline, 'the old Browser page did not observe the Host death').toBe(true)
    expect(offline.observed, 'the old Browser body did not advertise the Host death').toBe(true)
    expect(offline.networkFailure, 'the Host death produced no new Browser network/console failure').toBe(true)
    const afterKill = scene.sessionEvents(sessionId) ?? []
    expect(afterKill.filter(event => event.type === 'user/message'
      && JSON.stringify(event).includes(pendingMarker)).length,
    'the Host death duplicated the pending Browser prompt').toBe(1)
    expect(afterKill.some(event => event.type === 'assistant/message' || event.type === 'turn/end'),
      'the killed Host fabricated a settlement for the pending turn').toBe(false)

    nextHost = await scene.startHost({ scenario: 'web-workspace-changes', webUi: true })
    expect(nextHost.ready.localHost.instanceId, 'the cold Host reused the killed identity').not.toBe(oldInstance)
    freshTui = await scene.startClient({ label: 'loss-fresh', ...clientDirectories(scene, 'loss-tui') })
    await enableWeb(freshTui, 'loss fresh enable')
    await closeWebPage(freshTui, 'loss fresh enable')
    const oldAuth = await scene.webAction(nextHost, { kind: 'old-auth-probe' })
    expect([401, 403], 'the killed Host credential was accepted by the cold Host').toContain(oldAuth.status)
    expect(oldAuth.cookiePresent, 'the old Browser carried no credential to revoke').toBe(true)
    expect(oldAuth.oldOrigin, 'the old and cold Host share one origin').not.toBe(oldAuth.newOrigin)
    const relogin = await scene.webAction(nextHost, { kind: 'login-fresh' })
    expect(relogin.shellReady, 'the fresh Browser context did not authenticate to the cold Host').toBe(true)
    const newAuth = await scene.webAction(nextHost, { kind: 'authenticated-local-host' })
    expect(newAuth.status, 'the fresh Browser auth failed on the cold Host').toBe(200)
    expect(newAuth.instanceId, 'the fresh Browser auth reached another Host').toBe(nextHost.ready.localHost?.instanceId)
    await scene.webAction(nextHost, { kind: 'open-session', sessionId })
    await resumeTuiSession(freshTui, sessionId, 'loss fresh')
    const frame = await waitForFrame(freshTui, value => value.includes(pendingMarker),
      'the fresh TUI durable transcript', 120_000)
    expect(frame, 'the fresh TUI did not show the pre-loss durable prompt').toContain(pendingMarker)
    const beforeNew = scene.sessionEvents(sessionId) ?? []
    expect(beforeNew.filter(event => event.type === 'user/message'
      && JSON.stringify(event).includes(pendingMarker)).length,
    'the cold Host replayed the old pending prompt').toBe(1)
    // The accepted pending Turn may really resume on the cold Host, but the
    // honest failure kind for a SIGKILLed Turn is exactly one interrupted
    // terminal; a completed/absent terminal is rejected.
    const pendingUser = beforeNew.find(event => event.type === 'user/message'
      && JSON.stringify(event).includes(pendingMarker))
    const interrupted = beforeNew.filter(event => event.type === 'turn/end')
    expect(interrupted, 'the cold Host did not close the unknown Turn truthfully').toHaveLength(1)
    expect(interrupted[0].data?.reason?.kind,
      'the cold Host marked the unknown Turn as a completed settlement').toBe('interrupted')
    expect(Number(interrupted[0].seq), 'the interrupted terminal precedes the pending prompt')
      .toBeGreaterThan(Number(pendingUser?.seq))
    // This durable Session was created for the pending prompt: its first Turn
    // is the one the cold Host truthfully terminates.
    expect(interrupted[0].data?.turn, 'the interrupted terminal belongs to another Turn').toBe(1)
    expect(beforeNew.some(event => event.type === 'assistant/message'),
      'the cold Host invented an assistant answer for the interrupted prompt').toBe(false)

    const nextMarker = `${nonce}-after`
    const afterIndex = (scene.sessionEvents(sessionId) ?? []).length
    await scene.webAction(nextHost, { kind: 'send-prompt', text: nextMarker })
    const afterNew = await scene.waitForSessionEvent(sessionId, afterIndex,
      event => event.type === 'user/message' && JSON.stringify(event).includes(nextMarker),
      'the explicit post-cold-resume prompt', 120_000)
    expect(afterNew.type, 'the new prompt was not one durable user message').toBe('user/message')
    await scene.waitForSessionEvent(sessionId, afterIndex,
      event => event.type === 'turn/end' && Number(event.seq) > Number(afterNew.seq),
      'the post-cold-resume Turn terminal', 120_000)
    const finalEvents = scene.sessionEvents(sessionId) ?? []
    expect(finalEvents.filter(event => event.type === 'user/message'
      && JSON.stringify(event).includes(nextMarker)).length,
    'the explicit new prompt was committed more than once').toBe(1)
    expect(finalEvents.filter(event => event.type === 'user/message'
      && JSON.stringify(event).includes(pendingMarker)).length,
    'the old pending prompt was retried without a new user action').toBe(1)

    await closeTui(freshTui, 'loss fresh TUI')
    freshTui = undefined
    await scene.stopHost(nextHost)
    nextHost = undefined
  } finally {
    for (const owned of [oldTui, freshTui]) {
      if (owned !== undefined && !owned.closed) {
        await closeTui(owned, 'loss cleanup').catch(async () => { await owned.close().catch(() => undefined) })
      }
    }
    if (nextHost !== undefined && !nextHost.exited) await scene.stopHost(nextHost).catch(() => undefined)
    await scene.dispose()
  }
})

type WebTuiFailureMode = 'terminal-owner-loss' | 'business-kill'

/**
 * Browser owns the Session first; the TUI opens it by sessionId (never by
 * typing on a restricted terminal mode), the real TUI failure happens, the
 * SAME Browser page continues, and a fresh TUI reads the durable transcript.
 * Linux exercises the real PTY terminal-owner loss; macOS uses the supported
 * business-process kill. The two failure kinds stay explicit.
 */
async function webTuiContinuity(mode: WebTuiFailureMode): Promise<void> {
  const scene = await createSplitProcessScene({ browser: true })
  let host: SplitProcessHostHandle | undefined
  let enabler: SplitProcessClient | undefined
  let owner: SplitProcessClient | undefined
  let fresh: SplitProcessClient | undefined
  try {
    host = await scene.startHost({ scenario: 'web-workspace-changes', webUi: true })
    // The Host's Web frontend is off by default; a normal TUI enables it. The
    // failing TUI below never needs input, so its restricted terminal mode is
    // not bypassed.
    enabler = await scene.startClient({ label: `${mode}-enabler`, ...clientDirectories(scene, `${mode}-enabler`) })
    await enableWeb(enabler, `${mode} enable`)
    await closeWebPage(enabler, `${mode} enable`)
    await closeTui(enabler, `${mode} enabler`)
    enabler = undefined

    const login = await scene.webAction(host, { kind: 'login' })
    expect(login.shellReady, `${mode}: the Browser shell never became ready`).toBe(true)
    const created = await scene.webAction(host, { kind: 'new-session' })
    const sessionId = created.sessionId as string
    expect(sessionId, `${mode}: the Browser created no Session`).toBeTruthy()
    const hostBefore = await scene.hostStatus(host)
    owner = await scene.startClient({
      label: `${mode}-owner`,
      ...clientDirectories(scene, `${mode}-owner`),
      terminal: mode,
      sessionId,
    })
    expect(owner.ready.surfaceMounted, `${mode}: the owner TUI mounted no surface`).toBe(true)
    const before = `${mode}-before-${String(Date.now())}`
    await scene.webAction(host, { kind: 'send-prompt', text: before })
    await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'user/message' && JSON.stringify(event).includes(before),
      `${mode} browser-before occurrence`, 120_000)
    await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'turn/end', `${mode} browser-before settlement`, 120_000)
    await waitForFrame(owner, frame => frame.includes(before), `${mode} owner durable view`, 120_000)
    const observed = await scene.webAction(host, { kind: 'observation' })
    const businessPid = owner.ready.businessPid
    expect(Number.isInteger(businessPid), `${mode}: the owner TUI published no business PID`).toBe(true)
    if (mode === 'terminal-owner-loss') {
      const terminal = await owner.loseTerminalOwner()
      expect(terminal.kind, 'the TUI terminal loss kind').toBe('owner-loss')
      expect(terminal.ownerExit, 'the PTY owner terminal').toEqual({ code: null, signal: 'SIGKILL' })
      expect(terminal.hostPid, 'the terminal loss replaced the Host').toBe(hostBefore.localHost?.hostPid)
    } else {
      const killed = await owner.killBusiness()
      expect(killed.pid, 'the business kill targeted another process').toBe(businessPid)
      expect(killed.signal, 'the business kill signal').toBe('SIGKILL')
      const exit = await owner.waitForExit(120_000)
      expect([{ code: null, signal: 'SIGKILL' }, { code: 137, signal: null }],
        'the business kill terminal').toContainEqual({ code: exit.code, signal: exit.signal })
      const closed = await owner.close()
      expect([{ code: null, signal: 'SIGKILL' }, { code: 137, signal: null }],
        'the business kill verified terminal').toContainEqual({ code: closed.code, signal: closed.signal })
    }
    owner = undefined
    const hostAfterFailure = await scene.hostStatus(host)
    expect(hostAfterFailure.localHost?.hostPid, `${mode}: the TUI failure replaced the Host PID`)
      .toBe(hostBefore.localHost?.hostPid)
    expect(hostAfterFailure.localHost?.instanceId, `${mode}: the TUI failure replaced the Host instance`)
      .toBe(hostBefore.localHost?.instanceId)
    expect(host.hostBirth ?? host.hostStarttime, `${mode}: the Host birth is not verifiable`).toBeTruthy()

    const after = `${mode}-after-${String(Date.now())}`
    const afterIndex = (scene.sessionEvents(sessionId) ?? []).length
    await scene.webAction(host, { kind: 'send-prompt', text: after })
    const afterUser = await scene.waitForSessionEvent(sessionId, afterIndex,
      event => event.type === 'user/message' && JSON.stringify(event).includes(after),
      `${mode} browser-after occurrence`, 120_000)
    await scene.waitForSessionEvent(sessionId, afterIndex,
      event => event.type === 'turn/end' && Number(event.seq) > Number(afterUser.seq),
      `${mode} browser-after settlement`, 120_000)
    const browserAfter = await scene.webAction(host,
      { kind: 'conversation', marker: after, required: [before, after] })
    expect(browserAfter.found, `${mode}: the Browser continuation lost the durable transcript`).toBe(true)
    const observedAfter = await scene.webAction(host, { kind: 'observation' })
    expect(observedAfter.pageOpened, `${mode}: the Browser page was reopened`).toBe(true)
    expect(observedAfter.contextCount, `${mode}: the Browser context count changed`)
      .toBe(observed.contextCount)
    expect(observedAfter.browserPid, `${mode}: the Browser process changed`).toBe(observed.browserPid)
    expect(observedAfter.currentSessionId, `${mode}: the Browser left the shared Session`).toBe(sessionId)

    fresh = await scene.startClient({
      label: `${mode}-fresh`,
      ...clientDirectories(scene, `${mode}-fresh`),
      sessionId,
    })
    const frame = await waitForFrame(fresh, value => value.includes(before) && value.includes(after),
      `${mode} fresh TUI before+after durable view`, 180_000)
    expect(frame, `${mode}: the fresh TUI lost one side of the durable transcript`).toContain(before)
    const events = scene.sessionEvents(sessionId) ?? []
    expect(events.filter(event => event.type === 'user/message' && JSON.stringify(event).includes(before)).length,
      `${mode}: the browser-before prompt was duplicated`).toBe(1)
    expect(events.filter(event => event.type === 'user/message' && JSON.stringify(event).includes(after)).length,
      `${mode}: the browser-after prompt was duplicated or missing`).toBe(1)

    await closeTui(fresh, `${mode} fresh TUI`)
    fresh = undefined
    await scene.stopHost(host)
    host = undefined
  } finally {
    if (enabler !== undefined && !enabler.closed) {
      await closeTui(enabler, `${mode} enabler cleanup`).catch(async () => { await enabler?.close().catch(() => undefined) })
    }
    if (owner !== undefined && !owner.closed) {
      await owner.close().catch(() => undefined)
    }
    if (fresh !== undefined && !fresh.closed) {
      await closeTui(fresh, `${mode} fresh cleanup`).catch(async () => { await fresh?.close().catch(() => undefined) })
    }
    if (host !== undefined && !host.exited) await scene.stopHost(host).catch(() => undefined)
    await scene.dispose()
  }
}

test.skipIf(process.platform !== 'linux')('tui terminal owner loss keeps the browser page and the durable session', async () => {
  await webTuiContinuity('terminal-owner-loss')
})

test.skipIf(process.platform !== 'darwin')('tui business process kill keeps the browser page and the durable session', async () => {
  await webTuiContinuity('business-kill')
})
