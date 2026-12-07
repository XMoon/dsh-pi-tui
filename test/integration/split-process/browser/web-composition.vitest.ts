/**
 * Web composition: the Host's official Web frontend is a toggleable capability,
 * not a boot mode. One real Host starts with no SPA and a working TUI, the TUI
 * `/web` deep link enables the complete declared roster, the real Browser loads
 * that Host's own authenticated index and creates a Session, and the same TUI
 * attaches to the durable Session. Independent source-policy negatives run on
 * the same live Host.
 *
 * Evidence level: real packed Host/TUI/Browser on one loopback Composition.
 */

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  observeComposer,
  protectedOwnerFingerprint,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import {
  closeWebPage,
  enableWeb,
  expectServing,
  leaveToComposer,
  openWebPage,
  selectRow,
  waitForFrame,
} from '../../../support/split-process-web-ui.ts'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { join } from 'node:path'

function clientDirectories(scene: SplitProcessScene, label: string): { cwd: string; home: string } {
  const root = join(scene.workDir, 'clients', label)
  const cwd = join(root, 'cwd')
  const home = join(root, 'home')
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { cwd, home }
}

async function closeClient(client: SplitProcessClient, label: string): Promise<void> {
  if (client.closed) return
  await leaveToComposer(client, `${label} exit`)
  await client.exitGracefully()
  const exit = await client.close()
  expect(exit, `${label} normal exit`).toEqual({ code: 0, signal: null })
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

async function waitForPromptEvidence(
  path: string,
  predicate: (record: Record<string, any>) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const record = readPromptEvidence(path).find(predicate)
    if (record !== undefined) return record
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: no matching official model request`)
    await sleep(50)
  }
}

function rowStates(status: Record<string, any>, rows: Array<{ id: string }>): Map<string, string | undefined> {
  const entries = new Map((status.entries as Array<Record<string, any>>).map(entry => [entry.id, entry.state]))
  return new Map(rows.map(row => [row.id, entries.get(row.id)]))
}

test('a disabled web frontend serves no browser application until explicitly enabled', async () => {
  const scene = await createSplitProcessScene({ browser: true })
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  try {
    const declared = await scene.webDeclaredRows()
    expect(declared.length, 'the installed candidate declares no Web rows').toBeGreaterThan(0)

    host = await scene.startHost({ webUi: true })
    const firstStatus = await scene.hostStatus(host)
    const firstPid = firstStatus.localHost?.hostPid
    const firstInstance = firstStatus.localHost?.instanceId
    const firstBirth = host.hostBirth ?? host.hostStarttime ?? firstStatus.localHost?.hostKernelIdentity
    expect(typeof firstPid, 'the Host has no real PID').toBe('number')
    expect(firstBirth, 'the Host published no verifiable kernel birth identity').toBeTruthy()
    const firstOwners = protectedOwnerFingerprint(firstStatus)

    // ── Default OFF: no served frontend, real TUI still works ─────────────
    const offRows = rowStates(host.ready, declared)
    expect(offRows.size, 'the OFF projection dropped declared Web rows').toBe(declared.length)
    expect([...offRows.values()].every(state => state === 'absent' || state === 'state-4'),
      'the default Host mounted a Web row before enablement').toBe(true)
    const off = await scene.webServingFacts(host)
    expect(off.indexStatus, 'the default Host served a Web index').not.toBe(200)
    expect(off.sseStatus === 200 && off.sseContentType.startsWith('text/event-stream'),
      'the default Host served a live Web SSE channel').toBe(false)
    expect((off.graphEntries ?? 0), 'the default Host served a browser graph').toBe(0)
    const offNegatives = await scene.webAction(host, { kind: 'http-negatives' })
    expect(offNegatives.index, 'the default Host served the SPA root').toBe(404)
    expect(offNegatives.plugins, 'the default Host served a browser bundle').not.toBe(200)
    expect(offNegatives.api, 'the unauthenticated /api route must stay 401').toBe(401)
    expect([401, 403], 'an unauthenticated POST of /api was admitted').toContain(offNegatives.noCookiePost)

    client = await scene.startClient({ label: 'web-comp', ...clientDirectories(scene, 'web-comp') })
    // The OFF Host must still serve the real standard TUI Session, including
    // the standard preset's present guidance on the official model request.
    await leaveToComposer(client, 'OFF standard TUI')
    await client.submit('/new')
    const tuiStatus = await client.waitForSurfaceStatus(
      status => status.sessionOpen === true && typeof status.openSessionId === 'string',
      'the OFF TUI Session', 120_000)
    const tuiSession = tuiStatus.openSessionId as string
    await waitForFrame(client, frame => frame.includes(tuiSession) && /❯/u.test(frame),
      'the OFF TUI composer', 60_000)
    const standardMarker = `t2-off-standard-${Date.now().toString(36)}`
    // The session-open status is not a composer-readiness fact. Type the REAL
    // target prompt once, prove it is the visible draft, then use one real Enter;
    // the target text itself is the acceptance witness (no marker/clear proxy).
    await client.type(standardMarker)
    await waitForFrame(client, frame => {
      const composer = observeComposer(frame)
      return composer.kind === 'draft' && composer.text === standardMarker
    }, 'the OFF TUI target draft', 60_000)
    await client.press('Enter')
    await scene.waitForSessionEvent(tuiSession, 0,
      event => event.type === 'user/message' && JSON.stringify(event).includes(standardMarker),
      'the OFF TUI user message', 120_000)
    const offAnswer = await scene.waitForSessionEvent(tuiSession, 0,
      event => event.type === 'assistant/message' && JSON.stringify(event).includes('stub answer'),
      'the OFF TUI answer', 120_000)
    expect(JSON.stringify(offAnswer), 'the OFF TUI answer').toContain('stub answer')
    await waitForFrame(client, frame => frame.includes('stub answer'), 'the OFF TUI painted answer', 120_000)
    const promptEvidencePath = host.promptEvidencePath
    if (typeof promptEvidencePath !== 'string' || promptEvidencePath === '') {
      throw new Error('the Host exposes no official model-request evidence sink')
    }
    const standardPrompt = await waitForPromptEvidence(promptEvidencePath,
      record => record.presentTool === true && record.presentInstruction === true,
      'the standard preset present guidance')
    expect(standardPrompt.presentTool, 'the standard preset request omits the present tool').toBe(true)
    expect(standardPrompt.presentInstruction, 'the standard preset request omits the present instruction').toBe(true)
    expect(standardPrompt.toolNames, 'the official model request tools').toContain('present')
    await openWebPage(client, 'TUI')
    await expect(await client.text()).toMatch(/Serving\s+Disabled/u)

    // ── The real `/web` enable activates the complete declared roster ─────
    await enableWeb(client, 'TUI enable')
    await closeWebPage(client, 'TUI after enable')
    await expect(await client.text()).not.toContain('Settings ·')
    const afterEnable = await scene.hostStatus(host)
    expect(afterEnable.localHost?.hostPid, 'the Web enable replaced the Host PID').toBe(firstPid)
    expect(afterEnable.localHost?.instanceId, 'the Web enable replaced the Host instance').toBe(firstInstance)
    if (firstStatus.localHost?.hostKernelIdentity !== undefined) {
      expect(afterEnable.localHost?.hostKernelIdentity, 'the Web enable replaced the Host birth identity')
        .toEqual(firstStatus.localHost?.hostKernelIdentity)
    }
    expect(protectedOwnerFingerprint(afterEnable), 'the Web enable re-mounted a protected Host owner')
      .toBe(firstOwners)
    const onRows = rowStates(afterEnable, declared)
    expect(onRows.size, 'the ON projection dropped declared Web rows').toBe(declared.length)
    expect([...onRows.values()].every(state => state === 'active'),
      'the enabled Host did not activate every declared Web row').toBe(true)
    for (const id of ['workspace-changes', 'ui-deliverables']) {
      expect(onRows.get(id), `the enabled composition did not activate "${id}"`).toBe('active')
    }
    const serving = await scene.webServingFacts(host)
    expect(serving.indexStatus, 'the enabled Host did not serve the authenticated index').toBe(200)
    expect(serving.exchangeStatus, 'the launch token did not exchange for a cookie').toBe(303)
    expect(serving.exchangeNoStore, 'the token exchange is not no-store').toBe(true)
    expect(serving.cookieIssued, 'the token exchange minted no cookie').toBe(true)
    expect(serving.hasModuleLoader, 'the index carries no official module loader').toBe(true)
    expect(serving.graphEntries, 'the index carries no browser graph').toBeGreaterThan(0)
    expect(serving.graphBatches.length, 'the index carries no startup bundle').toBeGreaterThan(0)
    expect(serving.graphBatches.every((batch: Record<string, any>) => batch.status === 200),
      'a declared startup bundle did not load').toBe(true)
    expect(serving.unknownPluginStatus, 'an unknown browser plugin was served').toBe(404)
    expect(serving.sseStatus, 'the Web SSE channel is not live').toBe(200)
    expect(serving.sseFirst?.type, 'the first SSE frame is not the graph').toBe('graph')
    expect(serving.sseFirst?.rev, 'the SSE graph generation differs from the index').toBe(serving.graphRev)

    // ── The real Browser uses THIS Host's authenticated index ─────────────
    const login = await scene.webAction(host, { kind: 'login' })
    expect(login.hostId, 'the Browser bound another Host').toBe(host.hostId)
    expect(login.indexStatus, 'the Browser did not load the authenticated index').toBe(200)
    expect(login.shellReady, 'the Browser shell never became ready').toBe(true)
    const created = await scene.webAction(host, { kind: 'new-session' })
    const sessionId = created.sessionId as string
    expect(typeof sessionId, 'the Browser created no Host Session').toBe('string')
    const marker = `web-composition-${Date.now().toString(36)}`
    await scene.webAction(host, { kind: 'send-prompt', text: marker })
    const conversation = await scene.webAction(host,
      { kind: 'conversation', marker, required: ['stub answer'], minCount: 1 })
    expect(conversation.found, 'the Browser never painted the Host answer').toBe(true)

    const events = scene.sessionEvents(sessionId) ?? []
    const user = events.find(event => event.type === 'user/message' && JSON.stringify(event).includes(marker))
    expect(user, 'the Host persisted no Browser user message').toBeDefined()
    const userSeq = Number(user!.seq)
    const turnEnd = await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'turn/end' && Number(event.seq) > userSeq,
      'the Browser Turn terminal', 120_000)
    expect(Number(turnEnd.seq), 'the Browser Turn did not terminate').toBeGreaterThan(userSeq)
    const hostEvents = scene.sessionEvents(sessionId) ?? []
    expect(hostEvents.filter(event => event.type === 'user/message' && JSON.stringify(event).includes(marker)).length,
      'the Host committed the Browser prompt more than once').toBe(1)

    // ── The TUI attaches to the SAME durable Session ─────────────────────
    const attachmentBoundary = (scene.sessionEvents(sessionId) ?? []).length
    await leaveToComposer(client, 'TUI before resume')
    await client.submit(`/resume ${sessionId}`)
    const resumed = await client.waitForSurfaceStatus(
      status => status.sessionOpen === true && status.openSessionId === sessionId,
      'TUI resumed the Browser Session', 120_000)
    expect(resumed.openSessionId, 'the TUI opened another Session').toBe(sessionId)
    const tuiFrame = await waitForFrame(client,
      frame => frame.includes(marker) && frame.includes('stub answer'),
      'TUI Browser Turn', 60_000)
    expect(tuiFrame.includes(marker) && tuiFrame.includes('stub answer'),
      'the TUI did not paint both the Browser marker and answer').toBe(true)

    // ── Source-policy negatives on the SAME live Host ─────────────────────
    const negatives = await scene.webAction(host, { kind: 'http-negatives' })
    expect([401, 403], 'a no-cookie GET of /api was not refused').toContain(negatives.api)
    expect(negatives.wrongHost, 'an unauthenticated wrong-Host GET was accepted').not.toBe(200)
    expect(negatives.wrongOrigin, 'an unauthenticated wrong-Origin GET was accepted').not.toBe(200)
    const authenticated = await scene.webAction(host, { kind: 'authenticated-source-negatives' })
    expect([401, 403], 'an authenticated wrong-Host GET was not refused').toContain(authenticated.wrongHostAuthenticated)
    expect([403, 401], 'an authenticated wrong-Origin request was not refused').toContain(authenticated.wrongOriginAuthenticated)
    expect(authenticated.cookiePresent, 'the Browser context carried no authenticated cookie').toBe(true)
    const unchanged = await scene.webServingFacts(host)
    expect(unchanged.indexStatus, 'a source-policy negative changed the serving state').toBe(200)
    // A legal authenticated POST (the official plugin-inventory Remote) must
    // stay a read and cannot change the Web host state.
    const legalPost = await scene.webAction(host, { kind: 'authenticated-api' })
    expect(legalPost.status, 'a legal authenticated POST was refused').toBe(200)
    const afterLegal = await scene.hostStatus(host)
    const legalRows = rowStates(afterLegal, declared)
    expect([...legalRows.values()].every(state => state === 'active'),
      'a legal authenticated POST changed the Web roster').toBe(true)
    expect((await scene.webServingFacts(host)).indexStatus,
      'a legal authenticated POST stopped the served SPA').toBe(200)
    const forbiddenAfterNegatives = (scene.sessionEvents(sessionId) ?? []).slice(attachmentBoundary)
      .filter(event => event.type === 'user/message' || event.type === 'tool/call'
        || event.type === 'tool/result' || event.type === 'turn/start' || event.type === 'turn/end'
        || event.type === 'approval/decided' || event.type === 'question/answered'
        || event.type === 'workspace/changes')
    expect(forbiddenAfterNegatives, 'a source-policy negative wrote Session history').toEqual([])

    // A legal positive after the negatives still works: one new Browser Session.
    const second = await scene.webAction(host, { kind: 'new-session' })
    expect(typeof second.sessionId, 'the post-negative legal Browser action failed').toBe('string')
    // The durable header is the Host's own write boundary; the in-memory id is
    // not the log. Wait for the header before asserting the log exists.
    await scene.waitForHostSessionHeader(second.sessionId as string, 'the second Browser Session header')
    expect(scene.sessionEvents(second.sessionId as string), 'the second Browser Session is not durable').toBeDefined()
    // Keep the Client teardown and the runtime-level disable out of one
    // window: exit the TUI first, then disable the same Host through the real
    // installed CLI.
    await closeWebPage(client, 'TUI exit page')
    await closeClient(client, 'TUI')
    client = undefined
    const finalDisable = await scene.webCli('disable')
    expect(finalDisable.stdout, 'the final CLI disable').toBe('web=disabled\n')
    expect((await scene.webServingFacts(host)).indexStatus,
      'the final disable still served the SPA').not.toBe(200)
    await scene.stopHost(host)
    host = undefined
  } finally {
    if (client !== undefined && !client.closed) await closeClient(client, 'cleanup').catch(() => undefined)
    if (host !== undefined && !host.exited) await scene.stopHost(host).catch(() => undefined)
    await scene.dispose()
  }
})


test('a duplicate web loader owner refuses enablement and serves no partial graph', async () => {
  const scene = await createSplitProcessScene({ browser: true })
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  try {
    const declared = await scene.webDeclaredRows()
    host = await scene.startHost({ webUi: true, webFault: 'duplicate-modules' })
    client = await scene.startClient({ label: 'web-dup', ...clientDirectories(scene, 'web-dup') })
    await openWebPage(client, 'duplicate')
    // The official roster admission refuses the second official module owner
    // BEFORE a partial graph can be painted; the real Web UI is unavailable,
    // never a half-served SPA.
    const settled = await waitForFrame(client,
      frame => /Serving\s+Unavailable/u.test(frame),
      'duplicate-modules refusal', 120_000)
    expect(settled, 'the duplicate-modules Host painted the Web roster enabled').not.toMatch(/Serving\s+Enabled/u)
    expect(settled, 'the duplicate-modules refusal did not name the second module owner')
      .toMatch(/modules-duplicate|second\s+"@deepseek-ai\/dsh-client-modules"/u)
    // The UI must not be the only witness: a live `web enable` request is
    // admitted by the existing CLI and must be refused by the real roster.
    const liveEnable = await scene.webCli('enable')
    expect(liveEnable.exit.code, 'the duplicate roster accepted a live enable').toBe(4)
    expect(liveEnable.stdout, 'the duplicate enable did not report unavailable').toBe('web=unavailable\n')
    // The decisive check is the live roster/index AFTER the refusal: a failed
    // mutation that left a partial graph must not be mistaken for success.
    const status = await scene.hostStatus(host)
    const rows = rowStates(status, declared)
    expect(rows.size, 'the refusal projection dropped declared Web rows').toBe(declared.length)
    expect([...rows.values()].every(state => state !== 'active'),
      'a partial Web roster stayed active after the refused enable').toBe(true)
    const duplicate = (status.entries as Array<Record<string, any>>).find(entry => entry.id === 'modules-duplicate')
    expect(duplicate?.state, 'the duplicate module owner became active').not.toBe('active')
    expect((await scene.webServingFacts(host)).indexStatus,
      'the refused duplicate composition served a partial SPA after the refusal').not.toBe(200)
    await closeWebPage(client, 'duplicate')
    await closeClient(client, 'duplicate TUI')
    client = undefined
    await scene.stopHost(host)
    host = undefined
  } finally {
    if (client !== undefined && !client.closed) await closeClient(client, 'cleanup').catch(() => undefined)
    if (host !== undefined && !host.exited) await scene.stopHost(host).catch(() => undefined)
    await scene.dispose()
  }
})
