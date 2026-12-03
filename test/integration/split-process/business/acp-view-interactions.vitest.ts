/**
 * Split-process business anchor: ACP View / Turn / Interaction ownership.
 *
 * One real packed Host, the official ACP v1 SDK over a Scene-owned carrier and
 * a real TUI share the Host's Agent/Session. These cases prove the View is a
 * BORROW, that TUI-origin and ACP-origin work, queue/cancel/close and
 * approvals keep their exact source and owner, that a physical EOF releases
 * only the View, and that a cold restart resumes the durable Sessions without
 * replacing their headers.
 */

import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import * as acp from '@agentclientprotocol/sdk'
import { expect, test } from 'vitest'

import { makeProjectRoot, waitForComposerDraft, waitForFrame } from '../../../support/split-process-skills-ui.ts'
import {
  createSplitProcessScene,
  type AcpCarrier,
  type QualificationClientHandle,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
  type SessionEvent,
} from '../../../support/split-process-fixture.ts'
import { SplitAcpViewClient } from '../../../support/split-acp-view-client.ts'

type WorkEvent = Record<string, any>

const fixtureHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  readC1WorkEvents(root: string): WorkEvent[]
  waitForC1WorkEvent(root: string, predicate: (event: WorkEvent) => boolean, label: string, timeoutMs?: number): Promise<WorkEvent>
}

const CONTENT_UPDATES = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'])

function messageText(message: Record<string, any> | undefined): string {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part?.text === 'string' ? part.text : '').join('')
}

function userText(event: SessionEvent | undefined): string {
  return messageText(event?.data)
}

function assistantText(event: SessionEvent | undefined): string {
  return messageText(event?.data?.message)
}

function clientDirectories(scene: SplitProcessScene, label: string): { home: string; cwd: string } {
  const root = join(scene.workDir, 'clients', label)
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  return { home, cwd }
}

async function waitForWork(
  host: SplitProcessHostHandle,
  predicate: (event: WorkEvent) => boolean,
  label: string,
): Promise<WorkEvent> {
  expect(host.workloadRoot, 'the Host has no registered workload root').toBeTypeOf('string')
  return await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!, predicate, label)
}

function holdPath(host: SplitProcessHostHandle): string {
  expect(host.holdReleasePath, 'the Host has no registered hold barrier').toBeTypeOf('string')
  return host.holdReleasePath!
}

function rehold(host: SplitProcessHostHandle): void {
  rmSync(holdPath(host), { force: true })
}

function releaseHold(host: SplitProcessHostHandle): void {
  const path = holdPath(host)
  rmSync(path, { force: true })
  writeFileSync(path, 'release\n', { mode: 0o600, flag: 'wx' })
}

function barrier(host: SplitProcessHostHandle, name: string): string {
  expect(host.workloadRoot, 'the Host has no registered workload root').toBeTypeOf('string')
  return join(host.workloadRoot!, name)
}

function releaseBarrier(path: string): void {
  rmSync(path, { force: true })
  writeFileSync(path, 'release\n', { mode: 0o600, flag: 'wx' })
}

async function waitForUserMessage(
  scene: SplitProcessScene,
  sessionId: string,
  afterIndex: number,
  predicate: (event: SessionEvent) => boolean,
  label: string,
): Promise<SessionEvent> {
  return await scene.waitForSessionEvent(sessionId, afterIndex,
    event => event.type === 'user/message' && predicate(event), label)
}

function durableEventIndex(events: SessionEvent[], event: SessionEvent, label: string): number {
  const seq = (event as SessionEvent & { seq?: unknown }).seq
  expect(seq, `${label}: durable event has no sequence`).toBeTypeOf('number')
  const index = events.findIndex(candidate => (candidate as SessionEvent & { seq?: unknown }).seq === seq)
  expect(index, `${label}: durable event is absent from the cut`).toBeGreaterThanOrEqual(0)
  return index
}

function claimedTurn(
  events: SessionEvent[],
  claim: SessionEvent,
  label: string,
): { turn: number; startIndex: number } {
  const claimIndex = durableEventIndex(events, claim, `${label} claim`)
  const startIndex = events.slice(0, claimIndex).findLastIndex(event => event.type === 'turn/start')
  expect(startIndex, `${label}: no authoritative turn/start precedes the claim`).toBeGreaterThanOrEqual(0)
  const turn = events[startIndex]?.data?.turn
  expect(turn, `${label}: turn/start carries no numeric Turn identity`).toBeTypeOf('number')
  expect(events.slice(startIndex + 1, claimIndex).some(event =>
    event.type === 'turn/end' && event.data?.turn === turn),
  `${label}: the preceding Turn already ended before the claim`).toBe(false)
  return { turn: turn as number, startIndex }
}

async function waitForTurnEnd(
  scene: SplitProcessScene,
  sessionId: string,
  afterIndex: number,
  turn: number | undefined,
  label: string,
): Promise<SessionEvent> {
  return await scene.waitForSessionEvent(sessionId, afterIndex,
    event => event.type === 'turn/end' && (turn === undefined || event.data?.turn === turn), label)
}

function attemptsOf(host: SplitProcessHostHandle, sessionId: string): number {
  return fixtureHelpers.readC1WorkEvents(host.workloadRoot ?? '')
    .filter(event => event.kind === 'long-turn-held' && event.sessionId === sessionId).length
}

interface HeldTurn {
  readonly attempt: number
  readonly boundary: number
  readonly turn: { turn: number; startIndex: number }
  readonly pending: Promise<{ ok: true; value: Record<string, any> } | { ok: false; error: unknown }>
}

/**
 * Install the held-Turn observation BEFORE the operation starts, so the
 * durable user/message cut and the exact attempt are both authoritative for
 * THIS operation and never for an earlier Turn.
 */
async function beginHeldTurn(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  sessionId: string,
  prompt: string,
  label: string,
  start: () => Promise<unknown>,
): Promise<HeldTurn> {
  rehold(host)
  const boundary = scene.sessionEvents(sessionId)?.length ?? 0
  const attempt = attemptsOf(host, sessionId) + 1
  const pending = start().then(
    value => ({ ok: true as const, value: value as Record<string, any> }),
    error => ({ ok: false as const, error }),
  )
  await waitForWork(host,
    event => event.kind === 'long-turn-held' && event.sessionId === sessionId && event.attempt === attempt,
    `${label}: held Turn`)
  const message = await waitForUserMessage(scene, sessionId, boundary,
    event => userText(event) === prompt, `${label}: user/message`)
  return { attempt, boundary, turn: claimedTurn(scene.sessionEvents(sessionId) ?? [], message, label), pending }
}

async function finishHeldTurn(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  sessionId: string,
  held: HeldTurn,
  label: string,
): Promise<SessionEvent> {
  releaseHold(host)
  await waitForWork(host,
    event => event.kind === 'long-turn-released' && event.sessionId === sessionId && event.attempt === held.attempt,
    `${label}: released Turn`)
  const end = await waitForTurnEnd(scene, sessionId, held.boundary, held.turn.turn, `${label}: Turn end`)
  expect(end.data?.reason?.kind, `${label}: completed Turn reason`).toBe('completed')
  return end
}

async function expectPendingOk(held: HeldTurn, label: string): Promise<Record<string, any>> {
  const settled = await held.pending
  if (!settled.ok) throw settled.error
  return settled.value
}

async function exitClient(client: SplitProcessClient, label: string): Promise<void> {
  await client.exitGracefully()
  const exit = await client.close()
  expect(exit.code, `${label}: native exit code`).toBe(0)
  expect(exit.signal, `${label}: native exit signal`).toBeNull()
  expect(client.closed, `${label}: Supervisor close settlement`).toBe(true)
}

async function disposeScene(scene: SplitProcessScene, primary: unknown, label: string): Promise<void> {
  try {
    await scene.dispose()
  } catch (cleanupError) {
    if (primary !== undefined) {
      throw new AggregateError([primary, cleanupError], `${label}: test failure and Scene cleanup failure`)
    }
    throw cleanupError
  }
}

async function enableAcp(scene: SplitProcessScene): Promise<QualificationClientHandle> {
  const peer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
  expect(await scene.acpAccess(peer, true), 'the runtime ACP listener is enabled').toMatchObject({
    ok: true,
    status: 'enabled',
  })
  return peer
}

async function openView(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  name: string,
): Promise<{ carrier: AcpCarrier; view: SplitAcpViewClient }> {
  const carrier = await scene.openAcpRaw(host)
  const view = new SplitAcpViewClient(carrier, { name })
  const initialized = await view.initialize()
  expect(initialized.protocolVersion, `${name}: the View connection speaks ACP v1`).toBe(1)
  return { carrier, view }
}

function expectObjectResponse(response: unknown, label: string): asserts response is Record<string, any> {
  expect(response, `${label}: a legal response is a non-null object`).not.toBeNull()
  expect(Array.isArray(response), `${label}: a legal response is never an array`).toBe(false)
  expect(typeof response, `${label}: a legal response is an object`).toBe('object')
}

async function expectRequestError(
  attempt: Promise<unknown>,
  code: number,
  dataCode: string,
  label: string,
  sessionId?: string,
): Promise<{ code: number; data: Record<string, any> }> {
  try {
    const value = await attempt
    throw new Error(`${label}: the request unexpectedly succeeded: ${JSON.stringify(value)}`)
  } catch (error) {
    const failure = error as { code?: unknown; data?: unknown }
    expect(failure.code, `${label}: JSON-RPC code`).toBe(code)
    const data = failure.data as Record<string, any> | undefined
    expect(data?.code, `${label}: stable business code`).toBe(dataCode)
    if (sessionId !== undefined) {
      expect(data?.sessionId, `${label}: the requested Session id is preserved`).toBe(sessionId)
    }
    return { code: failure.code as number, data: data ?? {} }
  }
}

function contentUpdates(view: SplitAcpViewClient, sessionId: string): readonly { ordinal: number; update: Record<string, any> }[] {
  return view.updates(sessionId).filter(update => CONTENT_UPDATES.has(String(update.update?.sessionUpdate)))
}

test('a shared View keeps the exact Session across reattach, conflicts and a cold restart', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  const clients: SplitProcessClient[] = []
  const peers: QualificationClientHandle[] = []
  const views: Array<{ carrier: AcpCarrier; view: SplitAcpViewClient }> = []
  try {
    const host = await scene.startHost({ scenario: 'acp-interaction' })
    const hostIdentity = { ...host.ready.localHost }

    // ── The real TUI creates non-empty Session A. ──────────────────────────
    const tuiA = await scene.startClient({ label: 'acp-view-tui-a', ...clientDirectories(scene, 'acp-view-tui-a') })
    clients.push(tuiA)
    await waitForFrame(tuiA, frame => frame.includes('❯'), 'TUI A composer')
    const beforeA = new Set(await scene.sessionIds())
    await tuiA.submit('c1-scene-seed')
    const sessionA = await scene.waitForNewSessionId(beforeA, 'TUI A Session creation')
    await waitForUserMessage(scene, sessionA, 0,
      event => userText(event) === 'c1-scene-seed', 'TUI A seed user/message')
    const headerA = await scene.waitForHostSessionHeader(sessionA, 'Session A durable header')
    const headerAData = headerA as Record<string, any>
    const seedTurn = claimedTurn(scene.sessionEvents(sessionA) ?? [],
      await waitForUserMessage(scene, sessionA, 0,
        event => userText(event) === 'c1-scene-seed', 'TUI A seed claim'), 'TUI A seed')
    await waitForTurnEnd(scene, sessionA, 0, seedTurn.turn, 'TUI A seed Turn end')
    const aMounted = await tuiA.waitForSurfaceStatus(record => record.sessionOpen === true
      && record.openSessionId === sessionA && record.surfaceMounted === true && record.transport === 'connected',
    'TUI A mounted Session A')
    expect(aMounted.openSessionId, 'TUI A current Session').toBe(sessionA)
    expect(headerAData.cwd, 'Session A has a canonical absolute cwd').toBeTypeOf('string')
    expect(isAbsolute(String(headerAData.cwd)), 'Session A cwd is absolute').toBe(true)
    expect(realpathSync(String(headerAData.cwd)), 'Session A cwd is canonical').toBe(headerAData.cwd)

    peers.push(await enableAcp(scene))
    const p = await openView(scene, host, 'acp-view-p')
    views.push(p)

    // ── P resumes the live Session with a DIFFERENT cwd: the header is kept
    //    and resume replays no history. ───────────────────────────────────
    const otherCwd = makeProjectRoot(join(scene.workDir, 'acp-view-other-cwd'))
    const resume = await p.view.request(acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: otherCwd,
      mcpServers: [],
    })
    expectObjectResponse(resume, 'Session A resume')
    expect(resume.modes, 'resume advertises the current modes').toBeTypeOf('object')
    expect(Array.isArray(resume.modes.availableModes), 'resume modes are a list').toBe(true)
    expect(resume.modes.availableModes.length, 'resume advertises at least one mode').toBeGreaterThan(0)
    expect(resume.configOptions ?? [], 'resume config options are a list').toBeInstanceOf(Array)
    expect(contentUpdates(p.view, sessionA), 'resume replays no committed history').toHaveLength(0)
    expect(await scene.waitForHostSessionHeader(sessionA, 'Session A header after resume'),
      'resume changed the durable header').toEqual(headerA)

    // ── Another connection cannot claim the same live Session; the exact
    //    not-active class carries the requested id. ───────────────────────
    const q = await openView(scene, host, 'acp-view-q')
    views.push(q)
    await expectRequestError(q.view.request(acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: otherCwd,
      mcpServers: [],
    }), -32602, 'LOCAL_ACP_VIEW_ALREADY_ATTACHED', 'second connection resume')
    const unknownSession = 'acp-view-unknown-session'
    await expectRequestError(q.view.request(acp.methods.agent.session.resume, {
      sessionId: unknownSession,
      cwd: otherCwd,
      mcpServers: [],
    }), -32002, 'LOCAL_ACP_VIEW_SESSION_NOT_FOUND', 'unknown Session resume', unknownSession)
    await expectRequestError(q.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: 'acp-view-unattached-prompt' }],
    }), -32002, 'LOCAL_ACP_VIEW_NOT_OWNED', 'unattached prompt', sessionA)

    // ── P really prompts A: held exact Turn, committed user, ordered updates
    //    and the real SDK end_turn. ───────────────────────────────────────
    const acpPrompt = 'acp-view-shared-live'
    const held = await beginHeldTurn(scene, host, sessionA, acpPrompt, 'ACP shared prompt',
      () => p.view.request(acp.methods.agent.session.prompt, {
        sessionId: sessionA,
        prompt: [{ type: 'text', text: acpPrompt }],
      }))
    await finishHeldTurn(scene, host, sessionA, held, 'ACP shared prompt')
    const settled = await expectPendingOk(held, 'ACP prompt')
    expect(settled.stopReason, 'ACP prompt stop reason').toBe('end_turn')
    const answerA = await scene.waitForSessionEvent(sessionA, held.boundary,
      event => event.type === 'assistant/message' && assistantText(event).includes('po3b answer 1'),
      'ACP shared prompt answer')
    expect(answerA.data?.turn, 'ACP answer belongs to the held Turn').toBe(held.turn.turn)
    const acpUpdates = p.view.updates()
    expect(acpUpdates.every(update => update.sessionId === sessionA), 'every update at this cut belongs to Session A').toBe(true)
    const streamed = acpUpdates
      .filter(update => update.update?.sessionUpdate === 'agent_message_chunk')
      .map(update => String(update.update?.content?.text ?? ''))
      .join('')
    expect(streamed, 'the ACP stream carries the committed answer text').toContain('po3b answer 1')
    await tuiA.waitForSurfaceStatus(record => record.sessionOpen === true && record.openSessionId === sessionA,
      'TUI A kept Session A')
    expect((scene.sessionEvents(sessionA) ?? []).filter(event =>
      event.type === 'user/message' && userText(event) === acpPrompt), 'ACP wrote its user occurrence once').toHaveLength(1)

    // ── Same-connection reattach refreshes the View without a new claim,
    //    replay or Host identity change. ───────────────────────────────────
    const beforeReattach = p.view.updates(sessionA).length
    const reattach = await p.view.request(acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: otherCwd,
      mcpServers: [],
    })
    expectObjectResponse(reattach, 'same-connection reattach')
    const afterUpdates = p.view.updates(sessionA).slice(beforeReattach)
    expect(afterUpdates.some(update => CONTENT_UPDATES.has(String(update.update?.sessionUpdate))),
      'reattach delivered content updates').toBe(false)
    expect(await scene.waitForHostSessionHeader(sessionA, 'header after reattach')).toEqual(headerA)

    // ── P closes only its View; the TUI keeps writing the SAME Session. ────
    const closeA = await p.view.request(acp.methods.agent.session.close, { sessionId: sessionA })
    expect(closeA, 'session/close is the standard empty object').toEqual({})
    const tuiPrompt = 'acp-view-tui-after-close'
    const tuiHeld = await beginHeldTurn(scene, host, sessionA, tuiPrompt, 'TUI after ACP close',
      () => tuiA.submit(tuiPrompt))
    await finishHeldTurn(scene, host, sessionA, tuiHeld, 'TUI after ACP close')
    const tuiAnswer = await scene.waitForSessionEvent(sessionA, tuiHeld.boundary,
      event => event.type === 'assistant/message' && assistantText(event).includes('po3b answer 2'),
      'TUI answer after ACP close')
    expect(tuiAnswer.data?.turn, 'TUI Turn follows the previous Turn').toBe(tuiHeld.turn.turn)
    expect(tuiHeld.turn.turn, 'the TUI Turn follows the ACP Turn').toBe(seedTurn.turn + 2)
    await waitForFrame(tuiA, frame => frame.includes('po3b answer 2'), 'TUI painted its own answer after the ACP close')

    // ── A fresh connection may attach A after the View close. ─────────────
    const q2 = await openView(scene, host, 'acp-view-q2')
    views.push(q2)
    const q2Resume = await q2.view.request(acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: otherCwd,
      mcpServers: [],
    })
    expectObjectResponse(q2Resume, 'fresh resume after close')
    expect(contentUpdates(q2.view, sessionA), 'fresh resume replays no history').toHaveLength(0)

    // ── The SAME fresh connection Q holds A and creates Session B in another
    //    real Workspace; a real TUI attaches to that exact B. ───────────────
    const workspaceB = makeProjectRoot(join(scene.workDir, 'acp-view-workspace-b'))
    const createdB = await q2.view.request(acp.methods.agent.session.new, {
      cwd: workspaceB,
      mcpServers: [],
    })
    const sessionB = String(createdB.sessionId)
    expect(sessionB, 'session/new returned a new Session id').not.toBe('')
    expect(sessionB, 'session/new reused Session A').not.toBe(sessionA)
    const headerB = await scene.waitForHostSessionHeader(sessionB, 'Session B durable header')
    expect((headerB as Record<string, any>).cwd, 'Session B cwd').toBe(workspaceB)
    const tuiB = await scene.startClient({
      label: 'acp-view-tui-b',
      ...clientDirectories(scene, 'acp-view-tui-b'),
      sessionId: sessionB,
    })
    clients.push(tuiB)
    expect(tuiB.ready.openSessionId, 'TUI B attached to the ACP-created Session').toBe(sessionB)
    await waitForFrame(tuiB, frame => frame.includes('❯'), 'TUI B composer')
    expect((await scene.sessionIds()).sort(), 'the TUI attached to B created no extra Session')
      .toEqual([sessionA, sessionB].sort())

    const closeB = await q2.view.request(acp.methods.agent.session.close, { sessionId: sessionB })
    expect(closeB, 'Session B View close is the standard empty object').toEqual({})
    const bPrompt = 'acp-view-tui-b-after-close'
    const bHeld = await beginHeldTurn(scene, host, sessionB, bPrompt, 'TUI B after ACP close',
      () => tuiB.submit(bPrompt))
    await finishHeldTurn(scene, host, sessionB, bHeld, 'TUI B after ACP close')
    await waitForFrame(tuiB, frame => frame.includes('po3b answer 1'), 'TUI B painted its answer')
    const bHeaderAfter = await scene.waitForHostSessionHeader(sessionB, 'Session B header after writes')
    expect(bHeaderAfter, 'Session B header changed by writes').toEqual(headerB)
    // Q still holds A: closing only B never released the older View.
    expect(await q2.view.request(acp.methods.agent.session.close, { sessionId: sessionA }),
      'Q closes its remaining A View').toEqual({})
    await q2.view.close()
    await q2.carrier.close().catch(() => undefined)
    views.splice(views.indexOf(q2), 1)

    // ── Exit both real TUIs and stop the Host normally. ───────────────────
    await exitClient(tuiB, 'TUI B')
    clients.pop()
    await exitClient(tuiA, 'TUI A')
    clients.pop()
    for (const peer of peers.splice(0)) await scene.finishEntry(peer)
    await scene.stopHost(host)

    // ── Cold restart on the SAME private Home: the real ACP and TUI resume
    //    the durable Sessions, keeping headers/cwd and creating nothing. ───
    const coldHost = await scene.startHost({ scenario: 'acp-interaction' })
    expect(coldHost.ready.localHost.hostPid, 'the restarted Host is a new process').not.toBe(hostIdentity.hostPid)
    expect(coldHost.ready.localHost.instanceId, 'the restarted Host has a new instance').not.toBe(hostIdentity.instanceId)
    peers.push(await enableAcp(scene))
    const coldP = await openView(scene, coldHost, 'acp-view-cold-p')
    views.push(coldP)
    const coldResumeA = await coldP.view.request(acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: otherCwd,
      mcpServers: [],
    })
    expectObjectResponse(coldResumeA, 'cold Session A resume')
    const coldResumeB = await coldP.view.request(acp.methods.agent.session.resume, {
      sessionId: sessionB,
      cwd: workspaceB,
      mcpServers: [],
    })
    expectObjectResponse(coldResumeB, 'cold Session B resume')
    expect(await scene.waitForHostSessionHeader(sessionA, 'cold Session A header'),
      'cold resume replaced Session A header').toEqual(headerA)
    expect(await scene.waitForHostSessionHeader(sessionB, 'cold Session B header'),
      'cold resume replaced Session B header').toEqual(headerB)
    expect(contentUpdates(coldP.view, sessionA), 'cold resume replayed Session A history').toHaveLength(0)
    expect(contentUpdates(coldP.view, sessionB), 'cold resume replayed Session B history').toHaveLength(0)

    const coldTuiA = await scene.startClient({
      label: 'acp-view-cold-tui-a',
      ...clientDirectories(scene, 'acp-view-cold-tui-a'),
      sessionId: sessionA,
    })
    clients.push(coldTuiA)
    await waitForFrame(coldTuiA, frame => frame.includes('c1-scene-seed answer'), 'cold TUI A painted its durable history')
    // A real legal Turn after restart: the single barrier workload keeps the
    // one pending Turn policy.
    const coldPromptB = 'acp-view-cold-b'
    const coldHeldB = await beginHeldTurn(scene, coldHost, sessionB, coldPromptB, 'cold ACP prompt B',
      () => coldP.view.request(acp.methods.agent.session.prompt, {
        sessionId: sessionB,
        prompt: [{ type: 'text', text: coldPromptB }],
      }))
    await finishHeldTurn(scene, coldHost, sessionB, coldHeldB, 'cold ACP prompt B')
    const coldSettled = await expectPendingOk(coldHeldB, 'cold ACP prompt')
    expect(coldSettled.stopReason, 'cold ACP prompt stop reason').toBe('end_turn')
    const coldTuiPrompt = 'acp-view-cold-tui-a'
    const coldHeldA = await beginHeldTurn(scene, coldHost, sessionA, coldTuiPrompt, 'cold TUI prompt A',
      () => coldTuiA.submit(coldTuiPrompt))
    await finishHeldTurn(scene, coldHost, sessionA, coldHeldA, 'cold TUI prompt A')
    await waitForFrame(coldTuiA, frame => frame.includes('po3b answer'), 'cold TUI A painted its new Turn')
    expect((await scene.sessionIds()).sort(), 'the cold restart created no Session').toEqual([sessionA, sessionB].sort())
    expect(await scene.waitForHostSessionHeader(sessionA, 'cold Session A final header'),
      'cold resume replaced the Session A header').toEqual(headerA)
    await exitClient(coldTuiA, 'cold TUI A')
    clients.pop()
    for (const peer of peers.splice(0)) await scene.finishEntry(peer)
    await scene.stopHost(coldHost)
  } catch (error) {
    primary = error
    throw error
  } finally {
    for (const { view, carrier } of views) {
      await view.close().catch(() => undefined)
      await carrier.close().catch(() => undefined)
    }
    for (const peer of peers.splice(0)) {
      try { await scene.finishEntry(peer) } catch { /* the Scene backstop owns the refuse path */ }
    }
    for (const client of clients.splice(0)) {
      try { await exitClient(client, 'ACP view TUI') } catch { /* the Scene backstop owns the refuse path */ }
    }
    await disposeScene(scene, primary, 'ACP Session View')
  }
})

test('a TUI-origin physical EOF releases only the View and never the running Turn', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let tui: SplitProcessClient | undefined
  let peer: QualificationClientHandle | undefined
  const carriers: AcpCarrier[] = []
  const views: SplitAcpViewClient[] = []
  try {
    const host = await scene.startHost({ scenario: 'acp-interaction' })
    const hostIdentity = { ...host.ready.localHost }
    tui = await scene.startClient({ label: 'acp-eof-tui', ...clientDirectories(scene, 'acp-eof-tui') })
    const tuiClient: SplitProcessClient = tui
    await waitForFrame(tuiClient, frame => frame.includes('❯'), 'TUI composer')
    const before = new Set(await scene.sessionIds())
    await tuiClient.submit('c1-scene-seed')
    const sessionId = await scene.waitForNewSessionId(before, 'EOF Session creation')
    await waitForUserMessage(scene, sessionId, 0,
      event => userText(event) === 'c1-scene-seed', 'EOF seed user/message')
    await waitForTurnEnd(scene, sessionId, 0, undefined, 'EOF seed Turn end')
    const header = await scene.waitForHostSessionHeader(sessionId, 'EOF Session header')
    const headerData = header as Record<string, any>

    peer = await enableAcp(scene)
    const pCarrier = await scene.openAcpRaw(host)
    carriers.push(pCarrier)
    const pView = new SplitAcpViewClient(pCarrier, { name: 'acp-eof-p' })
    views.push(pView)
    await pView.initialize()
    const resume = await pView.request(acp.methods.agent.session.resume, {
      sessionId,
      cwd: headerData.cwd,
      mcpServers: [],
    })
    expectObjectResponse(resume, 'EOF View resume')

    // The TUI submits the only held prompt; P stays idle with no flight.
    const prompt = 'acp-eof-held-tui'
    const held = await beginHeldTurn(scene, host, sessionId, prompt, 'EOF held TUI Turn',
      () => tuiClient.submit(prompt))
    expect(existsSync(holdPath(host)), 'the EOF release file does not exist before the terminal').toBe(false)

    // The physical socket EOF is the ONLY terminal: no session/close is sent.
    await pCarrier.close()
    await pView.connection.closed.catch(() => undefined)
    const pTerminal = await pCarrier.waitTerminal(120_000)
    expect(pTerminal.kind, 'the TUI-origin EOF is a real socket terminal').toBe('socket-close')

    // A fresh connection attaches the SAME Session while the TUI Turn is still
    // running: the EOF released only the View claim, never the Agent Turn.
    const qCarrier = await scene.openAcpRaw(host)
    carriers.push(qCarrier)
    const qView = new SplitAcpViewClient(qCarrier, { name: 'acp-eof-q' })
    views.push(qView)
    await qView.initialize()
    const deadline = Date.now() + 60_000
    for (;;) {
      try {
        const qResume = await qView.request(acp.methods.agent.session.resume, {
          sessionId,
          cwd: headerData.cwd,
          mcpServers: [],
        })
        expectObjectResponse(qResume, 'post-EOF fresh resume')
        break
      } catch (error) {
        const data = (error as { data?: Record<string, any> }).data
        if (data?.code !== 'LOCAL_ACP_VIEW_ALREADY_ATTACHED') throw error
        if (Date.now() >= deadline) throw error
        await sleep(100)
      }
    }
    const beforeRelease = (scene.sessionEvents(sessionId) ?? []).slice(held.boundary)
    expect(beforeRelease.some(event => event.type === 'turn/end'),
      'the physical EOF cancelled the running TUI Turn').toBe(false)
    const opened = await scene.waitForHostSessionHeader(sessionId, 'Session header after EOF reattach')
    expect(opened, 'the EOF reattach changed the durable header').toEqual(header)
    expect(await qView.request(acp.methods.agent.session.close, { sessionId }),
      'the recovered View closes').toEqual({})

    // Only now the held Turn is released; the original exact attempt completes.
    releaseHold(host)
    await waitForWork(host,
      event => event.kind === 'long-turn-released' && event.sessionId === sessionId && event.attempt === held.attempt,
      'EOF released Turn')
    const end = await waitForTurnEnd(scene, sessionId, 0, held.turn.turn, 'EOF original Turn end')
    expect(end.data?.reason?.kind, 'the original Turn completed normally').toBe('completed')
    await waitForFrame(tuiClient, frame => frame.includes('po3b answer 1'), 'the TUI painted the original completed Turn')
    const mounted = await tuiClient.waitForSurfaceStatus(record => record.sessionOpen === true
      && record.openSessionId === sessionId && record.surfaceMounted === true,
    'the TUI still holds the original Session')
    expect(mounted.openSessionId, 'the EOF replaced the TUI Session').toBe(sessionId)

    // A later attach and ordinary prompt prove the old generation does not
    // resurrect or pollute a new Turn.
    const rCarrier = await scene.openAcpRaw(host)
    carriers.push(rCarrier)
    const rView = new SplitAcpViewClient(rCarrier, { name: 'acp-eof-r' })
    views.push(rView)
    await rView.initialize()
    const rResume = await rView.request(acp.methods.agent.session.resume, {
      sessionId,
      cwd: headerData.cwd,
      mcpServers: [],
    })
    expectObjectResponse(rResume, 'post-EOF third resume')
    const nextPrompt = 'acp-eof-after'
    const nextHeld = await beginHeldTurn(scene, host, sessionId, nextPrompt, 'post-EOF ACP prompt',
      () => rView.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: nextPrompt }],
      }))
    await finishHeldTurn(scene, host, sessionId, nextHeld, 'post-EOF ACP prompt')
    const next = await expectPendingOk(nextHeld, 'post-EOF ACP prompt')
    expect(next.stopReason, 'post-EOF prompt stop reason').toBe('end_turn')
    const nextAnswer = await scene.waitForSessionEvent(sessionId, nextHeld.boundary,
      event => event.type === 'assistant/message' && assistantText(event).includes('po3b answer 2'),
      'post-EOF committed answer')
    expect(nextAnswer.data?.turn, 'post-EOF Turn follows the original Held Turn').toBe(nextHeld.turn.turn)
    expect(nextHeld.turn.turn, 'post-EOF Turn follows the original Held Turn').toBe(held.turn.turn + 1)
    expect(rView.updates(sessionId).some(update => update.update?.sessionUpdate === 'agent_message_chunk'),
      'the fresh ACP generation delivered the new Turn output').toBe(true)
    expect(await rView.request(acp.methods.agent.session.close, { sessionId }),
      'the fresh View closes').toEqual({})
    const status = await scene.hostStatus(host)
    expect(status.localHost.hostPid, 'the Host PID survived the EOF').toBe(hostIdentity.hostPid)
    expect(status.localHost.instanceId, 'the Host instance survived the EOF').toBe(hostIdentity.instanceId)
    await waitForFrame(tuiClient, frame => !frame.includes('[y] Allow once'), 'the EOF never painted an approval sheet for the dead View')
  } catch (error) {
    primary = error
    throw error
  } finally {
    for (const view of views) await view.close().catch(() => undefined)
    for (const carrier of carriers) await carrier.close().catch(() => undefined)
    if (peer !== undefined) {
      try { await scene.finishEntry(peer) } catch { /* the Scene backstop owns the refuse path */ }
    }
    if (tui !== undefined) {
      try { await exitClient(tui, 'EOF TUI') } catch { /* the Scene backstop owns the refuse path */ }
    }
    await disposeScene(scene, primary, 'ACP TUI-origin EOF')
  }
})


async function resumeSession(view: SplitAcpViewClient, sessionId: string, cwd: string): Promise<void> {
  const resumed = await view.request(acp.methods.agent.session.resume, { sessionId, cwd, mcpServers: [] })
  expect(resumed, `${sessionId}: resume is a legal object`).not.toBeNull()
}

async function seedTuiSession(
  scene: SplitProcessScene,
  client: SplitProcessClient,
  prompt: string,
  label: string,
): Promise<string> {
  const before = new Set(await scene.sessionIds())
  await client.submit(prompt)
  const sessionId = await scene.waitForNewSessionId(before, `${label}: Session creation`)
  const seed = await waitForUserMessage(scene, sessionId, 0,
    event => userText(event) === prompt, `${label}: seed user/message`)
  await waitForTurnEnd(scene, sessionId, 0,
    claimedTurn(scene.sessionEvents(sessionId) ?? [], seed, `${label} seed`).turn,
    `${label}: seed Turn end`)
  return sessionId
}

async function expectHostIdentity(scene: SplitProcessScene, host: SplitProcessHostHandle, label: string): Promise<void> {
  const status = await scene.hostStatus(host)
  const initial = host.ready.localHost
  expect(status.localHost.hostPid, `${label}: Host PID changed`).toBe(initial.hostPid)
  expect(status.localHost.instanceId, `${label}: Host instance changed`).toBe(initial.instanceId)
}

async function queueAcpPrompt(
  scene: SplitProcessScene,
  view: SplitAcpViewClient,
  sessionId: string,
  text: string,
  label: string,
): Promise<{
  item: Record<string, any>
  spliced: SessionEvent
  pending: Promise<{ ok: true; value: Record<string, any> } | { ok: false; error: unknown }>
}> {
  const boundary = scene.sessionEvents(sessionId)?.length ?? 0
  const pending = view.request(acp.methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: 'text', text }],
  }).then(
    value => ({ ok: true as const, value }),
    error => ({ ok: false as const, error }),
  )
  const spliced = await scene.waitForSessionEvent(sessionId, boundary,
    event => event.type === 'agent/inbox/spliced' && event.data?.target === 'next-turn'
      && (event.data.inserted ?? []).some((message: Record<string, any>) => messageText(message) === text),
    `${label}: queued occurrence`)
  const item = (spliced.data?.inserted ?? [])
    .find((message: Record<string, any>) => messageText(message) === text)
  expect(item?.id, `${label}: occurrence identity`).toBeTypeOf('string')
  expect(item?.source?.kind, `${label}: the queued occurrence is human-authored`).toBe('user')
  expect(eventCount(scene, sessionId, candidate => candidate.type === 'user/message'
    && candidate.data?.id === item.id), `${label}: the queued occurrence was claimed eagerly`).toBe(0)
  return { item, spliced, pending }
}

function eventCount(
  scene: SplitProcessScene,
  sessionId: string,
  predicate: (event: SessionEvent) => boolean,
): number {
  return (scene.sessionEvents(sessionId) ?? []).filter(predicate).length
}

async function expectSettledCode(
  settled: { ok: true; value: Record<string, any> } | { ok: false; error: unknown },
  dataCode: string,
  label: string,
): Promise<void> {
  expect(settled.ok, `${label}: the request unexpectedly succeeded`).toBe(false)
  const data = (settled as { error?: { data?: Record<string, any> } }).error?.data
  expect(data?.code, `${label}: stable business code`).toBe(dataCode)
}

test('a TUI Turn and a queued ACP Turn keep their own origin and output', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let client: SplitProcessClient | undefined
  let peer: import('../../../support/split-process-fixture.ts').QualificationClientHandle | undefined
  let carrier: import('../../../support/split-process-fixture.ts').AcpCarrier | undefined
  let view: SplitAcpViewClient | undefined
  try {
    const host = await scene.startHost({ scenario: 'acp-interaction' })
    client = await scene.startClient({ label: 'mixed-tui', ...clientDirectories(scene, 'mixed-tui') })
    await waitForFrame(client, frame => frame.includes('❯'), 'mixed TUI composer')
    const sessionId = await seedTuiSession(scene, client, 'c1-scene-seed', 'mixed seed')
    peer = await enableAcp(scene)
    const opened = await openView(scene, host, 'mixed-p')
    carrier = opened.carrier
    view = opened.view
    const sessionCwd = makeProjectRoot(join(scene.workDir, 'mixed-session-cwd'))
    await resumeSession(view, sessionId, sessionCwd)

    // ── A real TUI Turn runs while the ACP prompt stays queued. ─────────────
    const tuiHeld = await beginHeldTurn(scene, host, sessionId, 'mixed-tui-a', 'mixed TUI Turn',
      () => client!.submit('mixed-tui-a'))
    const queuedB = await queueAcpPrompt(scene, view, sessionId, 'mixed-acp-b', 'mixed queued ACP')
    await finishHeldTurn(scene, host, sessionId, tuiHeld, 'mixed TUI Turn')
    const bMessage = await scene.waitForSessionEvent(sessionId, tuiHeld.boundary,
      event => event.type === 'user/message' && event.data?.id === queuedB.item.id,
      'the queued occurrence is claimed as its own Turn')
    const bClaim = claimedTurn(scene.sessionEvents(sessionId) ?? [], bMessage, 'queued ACP claim')
    expect(bClaim.turn, 'the queued ACP occurrence created a later Turn').toBe(tuiHeld.turn.turn + 1)
    const bSettled = await queuedB.pending
    if (!bSettled.ok) throw bSettled.error
    expect(bSettled.value.stopReason, 'the queued ACP Turn answers end_turn').toBe('end_turn')
    const bAnswer = await scene.waitForSessionEvent(sessionId, tuiHeld.boundary,
      event => event.type === 'assistant/message' && assistantText(event).includes('po3b answer 2'),
      'queued ACP Turn answer')
    expect(bAnswer.data?.turn, 'the queued answer belongs to the later Turn').toBe(bClaim.turn)
    const bOutput = view.updates(sessionId)
      .filter(update => update.update?.sessionUpdate === 'agent_message_chunk')
      .map(update => String(update.update?.content?.text ?? '')).join('')
    expect(bOutput, 'the ACP View projects its own Turn answer').toContain('po3b answer 2')
    expect(bOutput, 'the ACP View leaked the TUI Turn text').not.toContain('po3b answer 1')
    const tuiC = await beginHeldTurn(scene, host, sessionId, 'mixed-tui-c', 'TUI after queued ACP',
      () => client!.submit('mixed-tui-c'))
    await finishHeldTurn(scene, host, sessionId, tuiC, 'TUI after queued ACP')
    await waitForFrame(client, frame => frame.includes('po3b answer 3'), 'TUI painted its post-queue answer')

    // ── ACP owns the Turn; a real TUI steer makes it MIXED and the ACP flight
    //    fails closed while the TUI-owned work keeps running. ───────────────
    const acpHeld = await beginHeldTurn(scene, host, sessionId, 'mixed-acp-owned', 'ACP owned Turn',
      () => view!.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: 'mixed-acp-owned' }],
      }))
    await client.type('mixed-tui-steer')
    await waitForComposerDraft(client, 'mixed-tui-steer', 'the TUI steer draft')
    await client.press('Ctrl+S')
    const steerSpliced = await scene.waitForSessionEvent(sessionId, acpHeld.boundary,
      event => event.type === 'agent/inbox/spliced' && event.data?.target === 'next-step'
        && (event.data.inserted ?? []).some((message: Record<string, any>) => messageText(message) === 'mixed-tui-steer'),
      'the real TUI steer inserted the draft into the running Turn')
    const steerItem = (steerSpliced.data?.inserted ?? [])
      .find((message: Record<string, any>) => messageText(message) === 'mixed-tui-steer')
    releaseHold(host)
    const mixed = await acpHeld.pending
    await expectSettledCode(mixed, 'LOCAL_ACP_PROMPT_MIXED_TURN', 'the ACP flight fails closed on the mixed Turn')
    const steerClaim = await scene.waitForSessionEvent(sessionId, acpHeld.boundary,
      event => event.type === 'user/message' && event.data?.id === steerItem.id,
      'the steered occurrence is claimed into the same Turn')
    expect(claimedTurn(scene.sessionEvents(sessionId) ?? [], steerClaim, 'steered claim').turn,
      'the steered occurrence joined another Turn').toBe(acpHeld.turn.turn)
    const mixedEnd = await waitForTurnEnd(scene, sessionId, acpHeld.boundary, acpHeld.turn.turn, 'mixed Turn end')
    expect(mixedEnd.data?.turn, 'the MIXED terminal is the held ACP Turn').toBe(acpHeld.turn.turn)
    expect(mixedEnd.data?.reason?.kind, 'the TUI-owned steered Turn completed').toBe('completed')
    await scene.waitForSessionEvent(sessionId, acpHeld.boundary,
      event => event.type === 'assistant/message' && assistantText(event).includes('po3b answer 5'),
      'the TUI-owned Turn committed its own answer after the steer')
    await expectHostIdentity(scene, host, 'mixed Host after the MIXED Turn')
  } catch (error) {
    primary = error
    throw error
  } finally {
    if (view !== undefined) await view.close().catch(() => undefined)
    if (carrier !== undefined) await carrier.close().catch(() => undefined)
    if (peer !== undefined) {
      try { await scene.finishEntry(peer) } catch { /* the Scene backstop owns the refuse path */ }
    }
    if (client !== undefined) {
      try { await exitClient(client, 'mixed TUI') } catch { /* the Scene backstop owns the refuse path */ }
    }
    await disposeScene(scene, primary, 'ACP mixed Turn')
  }
})

test('a scoped cancel removes only its queued occurrence and never the TUI Turn', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let client: SplitProcessClient | undefined
  let peer: import('../../../support/split-process-fixture.ts').QualificationClientHandle | undefined
  let carrier: import('../../../support/split-process-fixture.ts').AcpCarrier | undefined
  let view: SplitAcpViewClient | undefined
  try {
    const host = await scene.startHost({ scenario: 'acp-interaction' })
    client = await scene.startClient({ label: 'scoped-tui', ...clientDirectories(scene, 'scoped-tui') })
    await waitForFrame(client, frame => frame.includes('❯'), 'scoped TUI composer')
    const sessionId = await seedTuiSession(scene, client, 'c1-scene-seed', 'scoped seed')
    peer = await enableAcp(scene)
    const opened = await openView(scene, host, 'scoped-p')
    carrier = opened.carrier
    view = opened.view
    const scopedCwd = makeProjectRoot(join(scene.workDir, 'scoped-cwd'))
    await resumeSession(view, sessionId, scopedCwd)

    // A queued ACP occurrence is cancelled by its exact official removal.
    const queuedHeld = await beginHeldTurn(scene, host, sessionId, 'scoped-queued-tui', 'queued TUI Turn',
      () => client!.submit('scoped-queued-tui'))
    const queued = await queueAcpPrompt(scene, view, sessionId, 'scoped-queued-acp', 'queued ACP cancel target')
    const removeBoundary = scene.sessionEvents(sessionId)?.length ?? 0
    await view.notify(acp.methods.agent.session.cancel, { sessionId })
    const removal = await scene.waitForSessionEvent(sessionId, removeBoundary,
      event => event.type === 'agent/inbox/spliced' && event.data?.target === 'next-turn'
        && event.data?.outcome === 'canceled' && event.data?.removedCount === 1
        && (event.data.inserted ?? []).length === 0,
      'the scoped cancel removed the exact queued occurrence')
    expect(removal.data?.target, 'the cancel removed another queue lane').toBe(queued.spliced.data?.target)
    expect(removal.data?.start, 'the cancel removed another queue position').toBe(queued.spliced.data?.start)
    const queuedSettled = await queued.pending
    expect(queuedSettled.ok && queuedSettled.value.stopReason,
      'the cancelled queued prompt answers cancelled').toBe('cancelled')
    await finishHeldTurn(scene, host, sessionId, queuedHeld, 'queued TUI Turn')
    expect(eventCount(scene, sessionId, event => event.type === 'user/message'
      && event.data?.id === queued.item.id), 'the cancelled queued message was claimed').toBe(0)

  } catch (error) {
    primary = error
    throw error
  } finally {
    if (view !== undefined) await view.close().catch(() => undefined)
    if (carrier !== undefined) await carrier.close().catch(() => undefined)
    if (peer !== undefined) {
      try { await scene.finishEntry(peer) } catch { /* the Scene backstop owns the refuse path */ }
    }
    if (client !== undefined) {
      try { await exitClient(client, 'scoped TUI') } catch { /* the Scene backstop owns the refuse path */ }
    }
    await disposeScene(scene, primary, 'ACP scoped cancel')
  }
})

test('busy repeat resume, running close and physical disconnect settle only the caller', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let client: SplitProcessClient | undefined
  let peer: import('../../../support/split-process-fixture.ts').QualificationClientHandle | undefined
  let carrier: import('../../../support/split-process-fixture.ts').AcpCarrier | undefined
  let view: SplitAcpViewClient | undefined
  const spare: import('../../../support/split-process-fixture.ts').AcpCarrier[] = []
  try {
    const host = await scene.startHost({ scenario: 'acp-interaction' })
    client = await scene.startClient({ label: 'settle-tui', ...clientDirectories(scene, 'settle-tui') })
    await waitForFrame(client, frame => frame.includes('❯'), 'settle TUI composer')
    const sessionId = await seedTuiSession(scene, client, 'c1-scene-seed', 'settle seed')
    peer = await enableAcp(scene)
    const opened = await openView(scene, host, 'settle-p')
    carrier = opened.carrier
    view = opened.view
    await resumeSession(view, sessionId, makeProjectRoot(join(scene.workDir, 'settle-cwd')))

    // A busy same-connection reattach is refused without touching the claim;
    // the running Turn then cancels exactly.
    const busyHeld = await beginHeldTurn(scene, host, sessionId, 'settle-busy', 'busy TUI Turn',
      () => view!.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: 'settle-busy' }],
      }))
    await expectSettledCode(
      await view.request(acp.methods.agent.session.resume, {
        sessionId,
        cwd: makeProjectRoot(join(scene.workDir, 'settle-cwd')),
        mcpServers: [],
      }).then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error })),
      'LOCAL_ACP_VIEW_BUSY',
      'busy repeat resume',
    )
    await view.notify(acp.methods.agent.session.cancel, { sessionId })
    const busySettled = await busyHeld.pending
    expect(busySettled.ok && busySettled.value.stopReason, 'the running Turn cancels').toBe('cancelled')
    const busyEnd = await waitForTurnEnd(scene, sessionId, busyHeld.boundary, busyHeld.turn.turn, 'cancelled Turn end')
    expect(busyEnd.data?.reason?.kind, 'the cancelled Turn is user-aborted').toBe('aborted')
    expect(busyEnd.data?.reason?.reason?.kind).toBe('user')
    // The same claim really works for the very next legal prompt.
    const afterCancel = await beginHeldTurn(scene, host, sessionId, 'settle-after-cancel', 'post-cancel Turn',
      () => view!.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: 'settle-after-cancel' }],
      }))
    await finishHeldTurn(scene, host, sessionId, afterCancel, 'post-cancel Turn')
    const afterCancelSettled = await afterCancel.pending
    expect(afterCancelSettled.ok && afterCancelSettled.value.stopReason,
      'the next legal ACP prompt after the scoped cancel').toBe('end_turn')

    // A running close performs the scoped cancellation before detaching.
    const closeHeld = await beginHeldTurn(scene, host, sessionId, 'settle-close', 'close TUI Turn',
      () => view!.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: 'settle-close' }],
      }))
    expect(await view.request(acp.methods.agent.session.close, { sessionId }),
      'the running close detaches with the standard empty object').toEqual({})
    const closeSettled = await closeHeld.pending
    expect(closeSettled.ok && closeSettled.value.stopReason, 'the close-cancelled prompt').toBe('cancelled')
    const closeEnd = await waitForTurnEnd(scene, sessionId, closeHeld.boundary, closeHeld.turn.turn, 'close Turn end')
    expect(closeEnd.data?.reason?.kind, 'the running close reached the user-aborted terminal').toBe('aborted')
    const freshResume = await view.request(acp.methods.agent.session.resume, {
      sessionId,
      cwd: makeProjectRoot(join(scene.workDir, 'settle-cwd')),
      mcpServers: [],
    })
    expect(freshResume, 'the closed View can attach again').not.toBeNull()
    const positive = await beginHeldTurn(scene, host, sessionId, 'settle-positive', 'post-close TUI Turn',
      () => client!.submit('settle-positive'))
    await finishHeldTurn(scene, host, sessionId, positive, 'post-close TUI Turn')

    // A physical disconnect drives the same scoped cancellation for the owned
    // running Turn; the durable terminal is the proof, not the local promise.
    const disconnectHeld = await beginHeldTurn(scene, host, sessionId, 'settle-disconnect', 'disconnect TUI Turn',
      () => view!.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: 'settle-disconnect' }],
      }))
    await carrier.close()
    await view.connection.closed.catch(() => undefined)
    const terminal = await carrier.waitTerminal(120_000)
    expect(terminal.kind, 'the physical disconnect is a real socket terminal').toBe('socket-close')
    const disconnectEnd = await waitForTurnEnd(scene, sessionId, disconnectHeld.boundary,
      disconnectHeld.turn.turn, 'disconnect Turn end')
    expect(disconnectEnd.data?.reason?.kind, 'the physical disconnect cancelled its owned Turn').toBe('aborted')
    expect(disconnectEnd.data?.reason?.reason?.kind).toBe('user')
    await waitForFrame(client, frame => !frame.includes('[y] Allow once'), 'the disconnected Turn never painted a TUI approval')
    const q = await openView(scene, host, 'settle-q')
    spare.push(q.carrier)
    const qResume = await q.view.request(acp.methods.agent.session.resume, {
      sessionId,
      cwd: makeProjectRoot(join(scene.workDir, 'settle-cwd')),
      mcpServers: [],
    })
    expect(qResume, 'a fresh connection attaches after the physical disconnect').not.toBeNull()
    expect(await q.view.request(acp.methods.agent.session.close, { sessionId }),
      'the fresh connection closes').toEqual({})
    await q.view.close()
    await q.carrier.close()
    spare.length = 0
    await expectHostIdentity(scene, host, 'settle Host after the disconnect')
  } catch (error) {
    primary = error
    throw error
  } finally {
    if (view !== undefined) await view.close().catch(() => undefined)
    if (carrier !== undefined) await carrier.close().catch(() => undefined)
    for (const extra of spare) await extra.close().catch(() => undefined)
    if (peer !== undefined) {
      try { await scene.finishEntry(peer) } catch { /* the Scene backstop owns the refuse path */ }
    }
    if (client !== undefined) {
      try { await exitClient(client, 'settle TUI') } catch { /* the Scene backstop owns the refuse path */ }
    }
    await disposeScene(scene, primary, 'ACP settle ownership')
  }
})

test('a foreign Profile Session id is refused by this Host while its owning Scene serves it', async () => {
  let mainScene: SplitProcessScene | undefined
  let foreignScene: SplitProcessScene | undefined
  let primary: unknown
  try {
    mainScene = await createSplitProcessScene()
    const mainHost = await mainScene.startHost({ scenario: 'acp-interaction' })
    const mainTui = await mainScene.startClient({ label: 'foreign-main-tui', ...clientDirectories(mainScene, 'foreign-main-tui') })
    await waitForFrame(mainTui, frame => frame.includes('❯'), 'main TUI composer')
    const mainSession = await seedTuiSession(mainScene, mainTui, 'c1-scene-seed', 'main A')
    const mainHeader = await mainScene.waitForHostSessionHeader(mainSession, 'main A header')
    const mainPeer = await enableAcp(mainScene)
    const mainP = await openView(mainScene, mainHost, 'foreign-main-p')
    await resumeSession(mainP.view, mainSession, makeProjectRoot(join(mainScene.workDir, 'foreign-main-cwd')))

    foreignScene = await createSplitProcessScene()
    const foreignHost = await foreignScene.startHost({ scenario: 'acp-interaction' })
    const foreignTui = await foreignScene.startClient({
      label: 'foreign-own-tui',
      ...clientDirectories(foreignScene, 'foreign-own-tui'),
    })
    await waitForFrame(foreignTui, frame => frame.includes('❯'), 'foreign TUI composer')
    const foreignSession = await seedTuiSession(foreignScene, foreignTui, 'c1-scene-seed', 'foreign X')
    const foreignHeader = await foreignScene.waitForHostSessionHeader(foreignSession, 'foreign X header')
    const foreignPeer = await enableAcp(foreignScene)
    const foreignP = await openView(foreignScene, foreignHost, 'foreign-own-p')
    await resumeSession(foreignP.view, foreignSession, makeProjectRoot(join(foreignScene.workDir, 'foreign-own-cwd')))

    // The main Host cannot borrow the foreign Profile's Session id.
    await expectRequestError(mainP.view.request(acp.methods.agent.session.resume, {
      sessionId: foreignSession,
      cwd: makeProjectRoot(join(mainScene.workDir, 'foreign-main-other')),
      mcpServers: [],
    }), -32002, 'LOCAL_ACP_VIEW_SESSION_NOT_FOUND', 'foreign Session resume', foreignSession)
    expect(await mainScene.waitForHostSessionHeader(mainSession, 'main A header after the foreign refusal')).toEqual(mainHeader)
    expect((await mainScene.sessionIds()).includes(foreignSession), 'the main Host created the foreign Session').toBe(false)
    await expectHostIdentity(mainScene, mainHost, 'main Host after the foreign refusal')

    // Positive control: the owning Scene really resumes and prompts its own X.
    const foreignHeld = await beginHeldTurn(foreignScene, foreignHost, foreignSession, 'foreign-x-prompt', 'foreign X prompt',
      () => foreignP.view.request(acp.methods.agent.session.prompt, {
        sessionId: foreignSession,
        prompt: [{ type: 'text', text: 'foreign-x-prompt' }],
      }))
    await finishHeldTurn(foreignScene, foreignHost, foreignSession, foreignHeld, 'foreign X prompt')
    const foreignSettled = await foreignHeld.pending
    expect(foreignSettled.ok && foreignSettled.value.stopReason, 'the owning Scene answers its own prompt')
      .toBe('end_turn')
    expect(await foreignScene.waitForHostSessionHeader(foreignSession, 'foreign X header after its prompt')).toEqual(foreignHeader)
    await waitForFrame(foreignTui, frame => frame.includes('po3b answer 1'), 'the foreign TUI painted its own prompt answer')

    // Normal terminals: close both Views, release the peers/TUIs and stop both Hosts.
    await mainP.view.close()
    await mainP.carrier.close()
    await mainScene.finishEntry(mainPeer)
    await exitClient(mainTui, 'main TUI')
    await mainScene.stopHost(mainHost)
    await foreignP.view.close()
    await foreignP.carrier.close()
    await foreignScene.finishEntry(foreignPeer)
    await exitClient(foreignTui, 'foreign TUI')
    await foreignScene.stopHost(foreignHost)
  } catch (error) {
    primary = error
    throw error
  } finally {
    const cleanupErrors: unknown[] = []
    for (const scene of [foreignScene, mainScene]) {
      if (scene === undefined) continue
      try {
        await scene.dispose()
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError)
      }
    }
    if (primary !== undefined) {
      throw new AggregateError([primary, ...cleanupErrors], 'ACP foreign Profile: test failure and Scene cleanup failure')
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, 'ACP foreign Profile: Scene cleanup failure')
    }
  }
})

test('approval ownership, late answers and the never policy stay with their owner', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let client: SplitProcessClient | undefined
  let peer: QualificationClientHandle | undefined
  let carrier: AcpCarrier | undefined
  let view: SplitAcpViewClient | undefined
  try {
    const host = await scene.startHost({ scenario: 'acp-interaction' })
    client = await scene.startClient({ label: 'approval-tui', ...clientDirectories(scene, 'approval-tui') })
    await waitForFrame(client, frame => frame.includes('❯'), 'approval TUI composer')
    const sessionA = await seedTuiSession(scene, client, 'c1-scene-seed', 'approval A')
    peer = await enableAcp(scene)
    const opened = await openView(scene, host, 'approval-p')
    carrier = opened.carrier
    view = opened.view
    const approvalCwd = makeProjectRoot(join(scene.workDir, 'approval-cwd'))
    await resumeSession(view, sessionA, approvalCwd)

    // ── ACP-owned allow-once: the reverse request and the official audit are
    //    bound to the exact Session/callId. ─────────────────────────────────
    const allowBoundary = scene.sessionEvents(sessionA)?.length ?? 0
    const allowPrompt = view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: 'po3b-approval po3b-acp-allow' }],
    }).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    )
    const allowPermission = await view.waitForPermission(sessionA, request => !request.settled, 'ACP allow permission')
    const allowCall = await scene.waitForSessionEvent(sessionA, allowBoundary,
      event => event.type === 'tool/call' && event.data?.name === 'bash', 'ACP allow tool/call')
    expect(allowPermission.toolCallId, 'the reverse allow request names the exact call').toBe(String(allowCall.data?.callId))
    expect((await client.text()).includes('[y] Allow once'), 'the ACP-owned approval reached the TUI').toBe(false)
    allowPermission.settle('allow-once')
    const allowSettled = await allowPrompt
    expect(allowSettled.ok && allowSettled.value.stopReason, 'the ACP allow Turn ends').toBe('end_turn')
    const allowAsked = await scene.waitForSessionEvent(sessionA, allowBoundary,
      event => event.type === 'approval/asked', 'ACP allow approval/asked')
    const allowDecided = await scene.waitForSessionEvent(sessionA, allowBoundary,
      event => event.type === 'approval/decided' && event.data?.id === allowAsked.data?.id,
      'ACP allow approval/decided')
    expect(allowDecided.data?.outcome, 'the ACP allow decision').toBe('allowed-once')
    const allowResult = await scene.waitForSessionEvent(sessionA, allowBoundary,
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === String(allowCall.data?.callId),
      'ACP allow tool/result')
    expect(Boolean(allowResult.data?.message?.isError), 'the ACP-allowed harmless tool failed').toBe(false)
    expect(existsSync(join(host.workloadRoot!, `po3b-acp-allow-${sessionA}.marker`)),
      'the ACP-allowed marker was executed').toBe(true)
    await waitForTurnEnd(scene, sessionA, allowBoundary, undefined, 'ACP allow Turn end')

    // ── TUI-owned reject: only the real TUI sheet settles that turn. ────────
    const rejectBoundary = scene.sessionEvents(sessionA)?.length ?? 0
    await client.submit('po3b-approval po3b-tui-reject')
    const rejectAsked = await scene.waitForSessionEvent(sessionA, rejectBoundary,
      event => event.type === 'approval/asked', 'TUI reject approval/asked')
    const rejectCall = await scene.waitForSessionEvent(sessionA, rejectBoundary,
      event => event.type === 'tool/call' && event.data?.name === 'bash', 'TUI reject tool/call')
    await waitForFrame(client, frame => frame.includes('[y] Allow once'), 'the TUI-owned approval sheet is visible')
    await client.press('n')
    const rejectDecided = await scene.waitForSessionEvent(sessionA, rejectBoundary,
      event => event.type === 'approval/decided' && event.data?.id === rejectAsked.data?.id,
      'TUI reject approval/decided')
    expect(rejectDecided.data?.outcome, 'the TUI reject decision').toBe('rejected')
    expect(existsSync(join(host.workloadRoot!, `po3b-tui-reject-${sessionA}.marker`)),
      'the rejected harmless marker was executed').toBe(false)
    const rejectResult = await scene.waitForSessionEvent(sessionA, rejectBoundary,
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === String(rejectCall.data?.callId),
      'TUI reject tool/result')
    expect(Boolean(rejectResult.data?.message?.isError), 'the rejected tool was not an error').toBe(true)
    await waitForTurnEnd(scene, sessionA, rejectBoundary, undefined, 'TUI reject Turn end')
    expect(view.permissionRequests(sessionA).some(request => request.toolCallId === String(rejectCall.data?.callId)),
      'the TUI-owned approval leaked to the ACP connection').toBe(false)

    // ── A fresh Session holds an ACP approval, is cancelled for real, then the
    //    old allow resolver is released: no grant, no marker, no late write. ─
    const sessionD = String((await view.request(acp.methods.agent.session.new, {
      cwd: makeProjectRoot(join(scene.workDir, 'approval-late')),
      mcpServers: [],
    })).sessionId)
    await scene.waitForHostSessionHeader(sessionD, 'late approval Session header')
    const lateBoundary = scene.sessionEvents(sessionD)?.length ?? 0
    const latePrompt = view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionD,
      prompt: [{ type: 'text', text: 'po3b-approval po3b-acp-late-allow' }],
    }).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    )
    const latePermission = await view.waitForPermission(sessionD, request => !request.settled, 'late approval request')
    const lateCall = await scene.waitForSessionEvent(sessionD, lateBoundary,
      event => event.type === 'tool/call' && event.data?.name === 'bash', 'late approval tool/call')
    const lateCallId = String(lateCall.data?.callId)
    expect(latePermission.toolCallId, 'the late reverse request names the exact call').toBe(lateCallId)
    const lateAsked = await scene.waitForSessionEvent(sessionD, lateBoundary,
      event => event.type === 'approval/asked', 'late approval/asked')
    await view.notify(acp.methods.agent.session.cancel, { sessionId: sessionD })
    const lateSettled = await latePrompt
    expect(lateSettled.ok && lateSettled.value.stopReason, 'the cancelled late-approval Turn answers cancelled')
      .toBe('cancelled')
    const lateEnd = await waitForTurnEnd(scene, sessionD, lateBoundary, undefined, 'late approval cancelled Turn end')
    expect(lateEnd.data?.reason?.kind, 'the late-approval Turn is user-aborted').toBe('aborted')
    latePermission.settle('allow-once')
    // Detach/reattach the SAME Session and run its next real approval Turn to a
    // durable terminal. That later Host-side approval lifecycle is the causal
    // boundary for the late response; the interaction fixture gives each ask its
    // own call id and marker so the old grant and the new grant cannot share a
    // side effect.
    expect(await view.request(acp.methods.agent.session.close, { sessionId: sessionD }),
      'the late-approval Session detaches after its cancelled terminal').toEqual({})
    await resumeSession(view, sessionD, makeProjectRoot(join(scene.workDir, 'approval-late-cwd')))
    const nextBoundary = scene.sessionEvents(sessionD)?.length ?? 0
    const nextPrompt = view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionD,
      prompt: [{ type: 'text', text: 'po3b-approval po3b-acp-next-allow' }],
    }).then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }))
    const raced = await Promise.race([
      view.waitForPermission(sessionD, request => !request.settled, 'next approval request')
        .then(request => ({ kind: 'permission' as const, request })),
      nextPrompt.then(settled => ({ kind: 'settled' as const, settled })),
    ])
    if (raced.kind === 'settled') {
      if (!raced.settled.ok) throw raced.settled.error
      throw new Error('the next approval prompt settled without a pending permission request')
    }
    const nextCall = await scene.waitForSessionEvent(sessionD, nextBoundary,
      event => event.type === 'tool/call' && event.data?.name === 'bash', 'next approval tool/call')
    const nextCallId = String(nextCall.data?.callId)
    expect(nextCallId, 'the next ask reused the cancelled call id').not.toBe(lateCallId)
    expect(raced.request.toolCallId, 'the next reverse request names the next call').toBe(nextCallId)
    raced.request.settle('allow-once')
    const nextSettled = await nextPrompt
    if (!nextSettled.ok) throw nextSettled.error
    expect(nextSettled.value.stopReason, 'the next independent approval Turn ends').toBe('end_turn')
    await waitForTurnEnd(scene, sessionD, nextBoundary, undefined, 'next approval Turn end')
    const nextResult = await scene.waitForSessionEvent(sessionD, nextBoundary,
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === nextCallId,
      'next allowed tool/result')
    expect(Boolean(nextResult.data?.message?.isError), 'the next allowed tool failed').toBe(false)
    const nextDecided = await scene.waitForSessionEvent(sessionD, nextBoundary,
      event => event.type === 'approval/decided' && event.data?.outcome === 'allowed-once',
      'the next allowed decision')
    expect(existsSync(join(host.workloadRoot!, `po3b-acp-next-allow-${sessionD}.marker`)),
      'the next independent allowed marker was executed').toBe(true)
    expect(existsSync(join(host.workloadRoot!, `po3b-acp-late-allow-${sessionD}.marker`)),
      'the cancelled late grant executed its marker').toBe(false)
    expect((scene.sessionEvents(sessionD) ?? []).some(event =>
      event.type === 'approval/decided' && event.data?.id === lateAsked.data?.id
      && event.data?.outcome === 'allowed-once'), 'the late resolver granted the cancelled approval').toBe(false)

    // ── The official never policy decides before the reverse waterfall. ─────
    const sessionE = String((await view.request(acp.methods.agent.session.new, {
      cwd: makeProjectRoot(join(scene.workDir, 'approval-never')),
      mcpServers: [],
    })).sessionId)
    await scene.waitForHostSessionHeader(sessionE, 'never Session header')
    const armBoundary = scene.sessionEvents(sessionE)?.length ?? 0
    const arm = await view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionE,
      prompt: [{ type: 'text', text: 'po3b-never-setup arm' }],
    })
    expect(arm.stopReason, 'the never policy arming Turn ends').toBe('end_turn')
    await scene.waitForSessionEvent(sessionE, armBoundary,
      event => event.type === 'approval/policy' && event.data?.policy === 'never',
      'the official durable never policy')
    const neverBoundary = scene.sessionEvents(sessionE)?.length ?? 0
    const neverPrompt = view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionE,
      prompt: [{ type: 'text', text: 'po3b-approval po3b-never-ask' }],
    })
    const neverAsked = await scene.waitForSessionEvent(sessionE, neverBoundary,
      event => event.type === 'approval/asked', 'the never policy still writes its audit pair')
    const neverDecided = await scene.waitForSessionEvent(sessionE, neverBoundary,
      event => event.type === 'approval/decided' && event.data?.id === neverAsked.data?.id,
      'the official never policy decision')
    expect(neverDecided.data?.outcome, 'the never policy rejects the ask').toBe('rejected')
    const neverSettled = await neverPrompt
    expect(neverSettled.stopReason, 'the never-rejected Turn completes').toBe('end_turn')
    expect(view.permissionRequests(sessionE), 'the never policy asked the ACP connection').toHaveLength(0)
    const neverCall = await scene.waitForSessionEvent(sessionE, neverBoundary,
      event => event.type === 'tool/call' && event.data?.name === 'bash', 'never-rejected tool/call')
    const neverResult = await scene.waitForSessionEvent(sessionE, neverBoundary,
      event => event.type === 'tool/result'
        && String(event.data?.message?.toolCallId) === String(neverCall.data?.callId),
      'never-rejected tool/result')
    expect(Boolean(neverResult.data?.message?.isError), 'the never policy rejected the tool').toBe(true)
    expect(existsSync(join(host.workloadRoot!, `po3b-never-ask-${sessionE}.marker`)),
      'the never-rejected tool executed its marker').toBe(false)
    const neverEnd = await waitForTurnEnd(scene, sessionE, neverBoundary, undefined, 'never Turn end')
    expect(neverEnd.data?.reason?.kind, 'the never-rejected Turn completed').toBe('completed')

    // ── Reverse steer on a FRESH Session: a real TUI-origin held Turn takes
    //    the queued ACP occurrence as a steer; the TUI keeps the approval. ───
    const beforeNew = new Set(await scene.sessionIds())
    await client.submit('/new')
    const openedNew = await client.waitForSurfaceStatus(record => record.sessionOpen === true
      && typeof record.openSessionId === 'string' && !beforeNew.has(record.openSessionId),
    'the TUI opened the fresh reverse-steer Session')
    const sessionF = String(openedNew.openSessionId)
    expect(await scene.sessionIds(), 'the fresh reverse-steer Session was created').toContain(sessionF)
    await scene.waitForHostSessionHeader(sessionF, 'reverse-steer Session header')
    await resumeSession(view, sessionF, makeProjectRoot(join(scene.workDir, 'reverse-steer-cwd')))
    const steerBoundary = scene.sessionEvents(sessionF)?.length ?? 0
    const held = await beginHeldTurn(scene, host, sessionF, 'reverse-steer-held', 'reverse-steer held Turn',
      () => client!.submit('reverse-steer-held'))
    const queued = await queueAcpPrompt(scene, view, sessionF, 'po3b-acp-qsteer', 'reverse-steer queued ACP')
    const steerSpliceBoundary = scene.sessionEvents(sessionF)?.length ?? 0
    await client.press('Ctrl+S')
    const steered = await scene.waitForSessionEvent(sessionF, steerSpliceBoundary,
      event => event.type === 'agent/inbox/spliced' && event.data?.target === 'next-step'
        && (event.data.inserted ?? []).some((message: Record<string, any>) => message.id === queued.item.id),
      'the real TUI Ctrl+S steered the exact queued occurrence')
    expect(steered.data?.inserted, 'the TUI steer duplicated the occurrence').toHaveLength(1)
    releaseHold(host)
    await waitForWork(host,
      event => event.kind === 'reverse-steer-awaiting-approval' && event.sessionId === sessionF,
      'the steered occurrence drives the provider reverse-steer step')
    const steeredClaim = await scene.waitForSessionEvent(sessionF, held.boundary,
      event => event.type === 'user/message' && event.data?.id === queued.item.id,
      'the steered ACP occurrence is claimed in the TUI Turn')
    expect(claimedTurn(scene.sessionEvents(sessionF) ?? [], steeredClaim, 'reverse-steer claim').turn,
      'the steered occurrence joined another Turn').toBe(held.turn.turn)
    await view.notify(acp.methods.agent.session.cancel, { sessionId: sessionF })
    // The scoped cancel has no producer event on a TUI-owned Turn. The claimed
    // outcome is the final ownership only: the TUI decision and the completed
    // terminal below (an effective cancel would surface as aborted). The
    // mid-turn receipt/classification of this no-op notification is
    // NOT_VERIFIED here.
    // The flight's own later settlement is not this case's subject: the TUI
    // keeps the approval ownership of its steered Turn. queueAcpPrompt already
    // attached the rejection consumer; the finally close settles any remainder.
    releaseBarrier(barrier(host, 'reverse-approval.release'))
    const steerAsked = await scene.waitForSessionEvent(sessionF, steerBoundary,
      event => event.type === 'approval/asked', 'the TUI-owned reverse-steer approval/asked')
    await waitForFrame(client, frame => frame.includes('[y] Allow once'), 'the TUI-owned reverse-steer sheet is visible')
    await client.press('y')
    const steerDecided = await scene.waitForSessionEvent(sessionF, steerBoundary,
      event => event.type === 'approval/decided' && event.data?.id === steerAsked.data?.id,
      'the TUI-owned reverse-steer decision')
    expect(steerDecided.data?.outcome, 'the TUI-owned reverse steer is decided by the TUI').toBe('allowed-once')
    const steerEnd = await waitForTurnEnd(scene, sessionF, steerBoundary, undefined, 'reverse-steer Turn end')
    expect(steerEnd.data?.turn, 'the reverse-steer terminal belongs to the held Turn').toBe(held.turn.turn)
    expect(steerEnd.data?.reason?.kind, 'the scoped ACP cancel killed the TUI-owned Turn').toBe('completed')
    expect((scene.sessionEvents(sessionF) ?? []).slice(steerBoundary).some(event =>
      event.type === 'turn/end' && event.data?.turn === held.turn.turn && event.data?.reason?.kind === 'aborted'),
    'the scoped ACP cancel produced an aborted terminal').toBe(false)
    const steerCall = await scene.waitForSessionEvent(sessionF, steerBoundary,
      event => event.type === 'tool/call' && event.data?.name === 'bash', 'reverse-steer tool/call')
    const steerResult = await scene.waitForSessionEvent(sessionF, steerBoundary,
      event => event.type === 'tool/result'
        && String(event.data?.message?.toolCallId) === String(steerCall.data?.callId),
      'reverse-steer tool/result')
    expect(Boolean(steerResult.data?.message?.isError), 'the TUI-approved reverse-steer tool failed').toBe(false)
    expect(existsSync(join(host.workloadRoot!, `po3b-reverse-steer-${sessionF}.marker`)),
      'the TUI-approved reverse-steer marker was executed').toBe(true)
    expect(view.permissionRequests(sessionF), 'the TUI-owned reverse steer leaked to the ACP connection').toHaveLength(0)
    await expectSettledCode(await queued.pending, 'LOCAL_ACP_PROMPT_MIXED_TURN',
      'the steered ACP flight settles MIXED after the TUI terminal')
    await exitClient(client, 'approval TUI')
    client = undefined
    await scene.finishEntry(peer)
    peer = undefined
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    if (view !== undefined) await view.close().catch(() => undefined)
    if (carrier !== undefined) await carrier.close().catch(() => undefined)
    if (peer !== undefined) {
      try { await scene.finishEntry(peer) } catch { /* the Scene backstop owns the refuse path */ }
    }
    if (client !== undefined) {
      try { await exitClient(client, 'approval TUI') } catch { /* the Scene backstop owns the refuse path */ }
    }
    await disposeScene(scene, primary, 'ACP approval ownership')
  }
})
