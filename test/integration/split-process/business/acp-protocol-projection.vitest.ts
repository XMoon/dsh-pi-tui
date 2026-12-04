/**
 * Split-process business anchor: official session facts on the stable ACP v1 wire.
 *
 * One real packed Host, its Host-owned local endpoint, two official SDK
 * connections (one capability-negotiated, one baseline), one real scripted
 * provider that produces the durable plan/child/usage/compaction facts, and a
 * genuine second Host on the same profile for the cold roster and history
 * proof. The controlled provider model and the run-owned workspace are the only
 * stand-ins; every projection, durable event and Host identity is real.
 */

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import * as acp from '@agentclientprotocol/sdk'
import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type AcpCarrier,
  type QualificationClientHandle,
  type SessionEvent,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { SplitAcpViewClient, type SplitAcpViewClientOptions } from '../../../support/split-acp-view-client.ts'
import { makeProjectRoot } from '../../../support/split-process-skills-ui.ts'

type WorkEvent = Record<string, any>

interface AcpFailure {
  readonly code?: number
  readonly data?: Record<string, any>
  readonly message?: string
}

interface AcpUpdateRecord {
  readonly sessionId: string
  readonly update: Record<string, any>
  readonly ordinal: number
}

const fixtureHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  readC1WorkEvents(root: string): WorkEvent[]
  waitForC1WorkEvent(
    root: string,
    predicate: (event: WorkEvent) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<WorkEvent>
}

const FIRST_PROMPT = 'acp-projection first'
const SECOND_PROMPT = 'acp-projection second'
const PROJECTION_CONTEXT_WINDOW = 200_000
const PROJECTION_PRESSURE_TOKENS = 150_000
const HISTORY_KINDS = new Set([
  'user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update',
  'session_message',
])
const SUPPLEMENTAL_KINDS = [
  'plan_update', 'plan_removed', 'compaction_update', 'subagent_update', 'session_message', 'notice',
] as const

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function eventData(event: SessionEvent | undefined): Record<string, any> {
  return event?.data ?? {}
}

function messageText(message: unknown): string {
  const content = (message as { readonly content?: unknown } | null | undefined)?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part: Record<string, any>) => part?.type === 'text' && typeof part.text === 'string')
    .map((part: Record<string, any>) => String(part.text))
    .join('')
}

function userText(event: SessionEvent | undefined): string {
  return messageText(eventData(event))
}

async function waitFor<T>(
  label: string,
  read: () => Promise<T> | T,
  predicate: (value: T) => boolean,
  timeoutMs = 120_000,
): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = await read()
    if (predicate(value)) return value
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: condition not met within ${String(timeoutMs)}ms`)
    await sleep(25)
  }
}

async function enableAcp(scene: SplitProcessScene): Promise<QualificationClientHandle> {
  const peer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
  expect(await scene.acpAccess(peer), 'the runtime ACP listener starts disabled')
    .toMatchObject({ ok: true, status: 'disabled' })
  expect(await scene.acpAccess(peer, true), 'the runtime ACP listener is enabled')
    .toMatchObject({ ok: true, status: 'enabled' })
  return peer
}

interface OpenedView {
  readonly carrier: AcpCarrier
  readonly view: SplitAcpViewClient
  readonly initialized: Record<string, any>
}

async function openView(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  label: string,
  clientCapabilities: Record<string, unknown> = {},
  options: SplitAcpViewClientOptions = {},
): Promise<OpenedView> {
  const carrier = await scene.openAcpRaw(host)
  const view = new SplitAcpViewClient(carrier, options)
  try {
    const initialized = await view.initialize(clientCapabilities)
    expect(initialized.protocolVersion, `${label}: ACP v1`).toBe(1)
    return { carrier, view, initialized }
  } catch (error) {
    const cleanup: Error[] = []
    try { await view.close() } catch (failure) { cleanup.push(asError(failure)) }
    try { await carrier.close() } catch (failure) { cleanup.push(asError(failure)) }
    if (cleanup.length > 0) throw new AggregateError([error, ...cleanup], `${label}: ACP initialization and cleanup failed`)
    throw error
  }
}

async function expectAcpFailure(
  request: Promise<unknown>,
  expected: { readonly rpcCode: number; readonly dataCode: string },
  label: string,
): Promise<AcpFailure> {
  try {
    await request
  } catch (error) {
    const failure = error as AcpFailure
    expect(failure.code, `${label}: JSON-RPC numeric code`).toBe(expected.rpcCode)
    expect(failure.data?.code, `${label}: stable data.code`).toBe(expected.dataCode)
    return failure
  }
  throw new Error(`${label}: the request unexpectedly succeeded`)
}

/**
 * Join one prompt's durable user message to its exact claiming turn and
 * terminal, rather than accepting any later `turn/end` in the suffix.
 */
async function waitForPromptTurn(
  scene: SplitProcessScene,
  sessionId: string,
  start: number,
  promptText: string,
  label: string,
): Promise<{ readonly turn: number; readonly end: SessionEvent }> {
  const user = await scene.waitForSessionEvent(sessionId, start,
    event => event.type === 'user/message' && userText(event) === promptText, `${label}: durable user/message`)
  const events = scene.sessionEvents(sessionId) ?? []
  const userIndex = events.findIndex(event => event.type === 'user/message' && eventData(event).id === eventData(user).id)
  expect(userIndex, `${label}: the durable user message belongs to this cut`).toBeGreaterThanOrEqual(start)
  const turnStart = events.slice(start, userIndex).findLast(event => event.type === 'turn/start')
  const turn = Number(eventData(turnStart).turn)
  expect(Number.isInteger(turn) && turn > 0, `${label}: the claiming turn is a real identity`).toBe(true)
  const end = await scene.waitForSessionEvent(sessionId, start,
    event => event.type === 'turn/end' && eventData(event).turn === turn, `${label}: exact turn/end`)
  return { turn, end }
}

/** The exact ACP text-block replacement of one durable compaction summary. */
function wireSummaryBlocks(summary: unknown): Array<{ readonly type: 'text'; readonly text: string }> {
  if (!Array.isArray(summary)) throw new Error('the durable compaction summary is not a block array')
  return summary
    .filter((block: Record<string, any>) => block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0)
    .map((block: Record<string, any>) => ({ type: 'text' as const, text: String(block.text) }))
}

/** The exact ordered wire frames one durable compaction bracket implies. */
function compactionWireFrames(
  events: readonly SessionEvent[],
  compactionId: string,
): Array<Record<string, any>> {
  const frames: Array<Record<string, any>> = []
  for (const event of events) {
    const data = eventData(event)
    if (data.compactionId !== compactionId) continue
    if (event.type === 'compaction/start') {
      frames.push({ sessionUpdate: 'compaction_update', compactionId, status: 'in_progress' })
      continue
    }
    if (event.type === 'compaction/summary') {
      frames.push({
        sessionUpdate: 'compaction_update',
        compactionId,
        status: 'in_progress',
        summary: wireSummaryBlocks(data.summary),
      })
      continue
    }
    if (event.type === 'compaction/end') {
      const error = data.error
      frames.push({
        sessionUpdate: 'compaction_update',
        compactionId,
        status: typeof error === 'string' && error.length > 0 ? 'failed' : 'completed',
        ...(typeof error === 'string' && error.length > 0 ? { error } : {}),
      })
    }
  }
  return frames
}

function updateKinds(records: readonly AcpUpdateRecord[]): string[] {
  return records.map(record => record.update.sessionUpdate)
}

function updatesOf(records: readonly AcpUpdateRecord[], sessionId: string): AcpUpdateRecord[] {
  return records.filter(record => record.sessionId === sessionId)
}

function hostIdentity(status: Record<string, any>): { readonly hostPid: number; readonly instanceId: string; readonly scopeId: string } {
  const localHost = status.localHost
  if (localHost === null || typeof localHost !== 'object') throw new Error('the Host status carries no live localHost identity')
  const hostPid = Number(localHost.hostPid)
  const instanceId = typeof localHost.instanceId === 'string' ? localHost.instanceId : ''
  const scopeId = typeof localHost.scopeId === 'string' ? localHost.scopeId : ''
  if (!Number.isInteger(hostPid) || hostPid <= 0) {
    throw new Error(`the Host status carries no real hostPid: ${JSON.stringify(localHost)}`)
  }
  if (instanceId === '' || scopeId === '') {
    throw new Error(`the Host status carries no real instanceId/scopeId: ${JSON.stringify(localHost)}`)
  }
  return { hostPid, instanceId, scopeId }
}

/** One real fixture proof record list (an absent file is simply empty). */
function workEvents(root: string): WorkEvent[] {
  return fixtureHelpers.readC1WorkEvents(root)
}

async function waitForWorkEvent(
  root: string,
  fromIndex: number,
  predicate: (event: WorkEvent) => boolean,
  label: string,
  timeoutMs = 180_000,
): Promise<WorkEvent> {
  const started = Date.now()
  for (;;) {
    const match = workEvents(root).slice(fromIndex).find(predicate)
    if (match !== undefined) return match
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: no matching fixture record within ${String(timeoutMs)}ms`)
    await sleep(25)
  }
}

interface ExpectedText {
  readonly kind: 'user_message_chunk' | 'agent_message_chunk'
  readonly messageId: string
  readonly text: string
}

/** The canonical human/assistant text identities of one durable cut. */
function canonicalTexts(events: readonly SessionEvent[]): ExpectedText[] {
  const result: ExpectedText[] = []
  for (const event of events) {
    const data = eventData(event)
    if (event.type === 'user/message' && data.source?.kind === 'user') {
      const text = messageText(data)
      if (text.length > 0) result.push({ kind: 'user_message_chunk', messageId: String(data.id), text })
      continue
    }
    if (event.type === 'assistant/message') {
      const message = data.message
      const text = messageText(message)
      if (text.length > 0) result.push({ kind: 'agent_message_chunk', messageId: String(message?.id), text })
    }
  }
  return result
}

test('official session facts project on the stable v1 wire and survive a cold Host restart', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let peer: QualificationClientHandle | undefined
  const views: SplitAcpViewClient[] = []
  const carriers: AcpCarrier[] = []
  let primaryError: unknown
  const cleanupErrors: Error[] = []
  try {
    host = await scene.startHost({ scenario: 'acp-projection' })
    expect(host.ready.localHost?.scopeId, 'the started Host is this Scene scope').toBe(scene.scope.scopeId)
    const workRoot = host.workloadRoot
    expect(workRoot, 'the projection Host exposes its workload root').toBeTypeOf('string')
    const identityBefore = hostIdentity(await scene.hostStatus(host))
    peer = await enableAcp(scene)

    const workspace = makeProjectRoot(join(scene.workDir, 'projection-workspace'))
    const capable = await openView(scene, host, 'projection-capable', {
      plan: {},
      subagents: {},
      session: { compaction: {}, notices: {} },
    })
    views.push(capable.view)
    carriers.push(capable.carrier)
    expect(capable.initialized.agentCapabilities?.loadSession, 'the projection Host advertises load').toBe(true)
    expect(capable.initialized.agentCapabilities?.sessionCapabilities?.list, 'the projection Host advertises list')
      .toBeDefined()
    const baseline = await openView(scene, host, 'projection-baseline')
    views.push(baseline.view)
    carriers.push(baseline.carrier)

    // ── P: first real turn — plan, child, usage and title projections.
    const sessionP = String((await capable.view.request(acp.methods.agent.session.new, {
      cwd: workspace,
      mcpServers: [],
    })).sessionId)
    expect(sessionP.length, 'P is a real root Session').toBeGreaterThan(0)
    const pHeader = await scene.waitForHostSessionHeader(sessionP, 'P Session header')
    expect((pHeader as Record<string, any>).cwd, 'P keeps its canonical workspace cwd').toBe(workspace)
    const promptP = await capable.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionP,
      prompt: [{ type: 'text', text: FIRST_PROMPT }],
    })
    expect(promptP.stopReason, 'the first projection turn end_turn').toBe('end_turn')
    await waitForPromptTurn(scene, sessionP, 0, FIRST_PROMPT, 'P first turn')
    // The real step-pressure sample of this turn is what makes the official
    // maintenance run before the next prompt; keep the exact durable cut HERE,
    // before the child's message turn can advance the log.
    const pressureMark = scene.sessionEvents(sessionP)?.length ?? 0

    const planUpdate = await capable.view.waitForUpdate(sessionP,
      entry => entry.update.sessionUpdate === 'plan_update', 'P live plan_update')
    expect(planUpdate.update.plan, 'the official whole-list todo becomes a stable plan').toMatchObject({
      type: 'items',
      planId: `dsh-todos:${sessionP}`,
    })
    expect(planUpdate.update.plan.entries.map((entry: Record<string, any>) => entry.content))
      .toEqual(['inspect the projection', 'prove the replay'])
    expect(planUpdate.update.plan.entries.every((entry: Record<string, any>) => entry.priority === 'medium'),
      'the presentation priority is the documented default').toBe(true)

    const usageUpdate = await capable.view.waitForUpdate(sessionP,
      entry => entry.update.sessionUpdate === 'usage_update', 'P live usage_update')
    expect(Number.isFinite(usageUpdate.update.used) && usageUpdate.update.used > 0,
      'the provider occupancy is projected as a real used value').toBe(true)
    expect(usageUpdate.update.used, 'the projected occupancy reflects the real provider sample')
      .toBeGreaterThanOrEqual(PROJECTION_PRESSURE_TOKENS)
    expect(usageUpdate.update.size, 'the capacity is the official route context window').toBe(PROJECTION_CONTEXT_WINDOW)
    expect(usageUpdate.update.cost, 'no cost is ever fabricated').toBeUndefined()

    const titleUpdate = await capable.view.waitForUpdate(sessionP,
      entry => entry.update.sessionUpdate === 'session_info_update', 'P live session_info_update')
    expect(typeof titleUpdate.update.title === 'string' && titleUpdate.update.title.length > 0,
      'the durable title is projected').toBe(true)
    const durableTitle = (scene.sessionEvents(sessionP) ?? []).find(event => event.type === 'session/title')
    expect(durableTitle, 'the title has a real durable source').toBeDefined()
    expect(titleUpdate.update.title, 'the projected title equals the durable title')
      .toBe(eventData(durableTitle).title)
    expect(titleUpdate.update.updatedAt, 'the projected activity time equals the durable event time')
      .toBe(new Date(Number(durableTitle?.time)).toISOString())

    const childUpdate = await capable.view.waitForUpdate(sessionP,
      entry => entry.update.sessionUpdate === 'subagent_update' && entry.update.state?.state === 'running',
      'P live child start')
    const childId = String(childUpdate.update.sessionId)
    expect(childId.length, 'the announcement names a real child Session').toBeGreaterThan(0)
    expect(childUpdate.update.capabilities, 'no child mutation capability is advertised').toBeUndefined()
    const childHeader = await scene.waitForHostSessionHeader(childId, 'P child header')
    expect((childHeader as Record<string, any>).origin, 'the child header proves origin=subagent').toBe('subagent')
    expect((childHeader as Record<string, any>).parentSession, 'the child parent is P').toBe(sessionP)
    await capable.view.waitForUpdate(sessionP,
      entry => entry.update.sessionUpdate === 'subagent_update'
        && entry.update.sessionId === childId && entry.update.state?.state === 'idle',
      'P live child idle')

    const childRunStart = await waitForWorkEvent(workRoot!, 0,
      event => event.kind === 'subagent-start' && event.childId === childId,
      'the real official child run start')
    const runId = String(childRunStart.runId ?? '')
    expect(runId.length, 'the official run carries a real identity').toBeGreaterThan(0)
    const childRunEnd = await waitForWorkEvent(workRoot!, 0,
      event => event.kind === 'subagent-end' && event.childId === childId,
      'the real official child run end')
    expect(childRunEnd.runId, 'the child end joins the exact official run id').toBe(runId)

    const agentMessage = await scene.waitForSessionEvent(sessionP, 0,
      event => event.type === 'user/message' && eventData(event).source?.kind === 'agent-message',
      'P durable child authored message')
    expect(eventData(agentMessage).source?.senderSessionId, 'the durable message names the exact child author')
      .toBe(childId)
    const agentMessageText = messageText(eventData(agentMessage))
    expect(agentMessageText).toContain('projection child message')
    const agentMessageBlocks = (eventData(agentMessage).content ?? [])
      .filter((part: Record<string, any>) => part?.type === 'text' && typeof part.text === 'string')
      .map((part: Record<string, any>) => ({ type: 'text', text: String(part.text) }))
    expect(agentMessageBlocks.length, 'the durable child message carries real text blocks').toBeGreaterThan(0)
    const sessionMessage = await capable.view.waitForUpdate(sessionP,
      entry => entry.update.sessionUpdate === 'session_message', 'P live session_message')
    expect(sessionMessage.update.senderSessionId, 'the projected author is the child Session').toBe(childId)
    expect(sessionMessage.update.recipientSessionId, 'the projected recipient is P').toBe(sessionP)
    expect(sessionMessage.update.content, 'the live child message content equals its durable blocks')
      .toEqual(agentMessageBlocks)

    const durableUser = (scene.sessionEvents(sessionP) ?? [])
      .find(event => event.type === 'user/message' && userText(event) === FIRST_PROMPT)
    expect(durableUser, 'the exact human prompt has a durable message').toBeDefined()
    expect(userText(durableUser), 'the durable human prompt is the exact request').toBe(FIRST_PROMPT)
    const pressureAssistant = (scene.sessionEvents(sessionP) ?? [])
      .find(event => event.type === 'assistant/message'
        && Number(eventData(event).usage?.inputTokens) === PROJECTION_PRESSURE_TOKENS)
    expect(pressureAssistant, 'the closing answer carries the scripted provider occupancy').toBeDefined()

    // ── P: the accumulated provider occupancy runs ONE real official
    //    step-pressure compaction; its durable lifecycle is the source the
    //    negotiated wire and the canonical replay must both carry.
    const compactionStart = await scene.waitForSessionEvent(sessionP, pressureMark,
      event => event.type === 'compaction/start', 'P durable compaction/start')
    const compactionId = String(eventData(compactionStart).compactionId)
    expect(compactionId.length, 'the official engine owns a real compaction id').toBeGreaterThan(0)
    const compactionSummary = await scene.waitForSessionEvent(sessionP, pressureMark,
      event => event.type === 'compaction/summary' && eventData(event).compactionId === compactionId,
      'P durable compaction/summary')
    const compactionEnd = await scene.waitForSessionEvent(sessionP, pressureMark,
      event => event.type === 'compaction/end' && eventData(event).compactionId === compactionId,
      'P durable compaction/end')
    expect(eventData(compactionEnd).error, 'the official compaction ends cleanly').toBeUndefined()
    const expectedLiveCompaction = compactionWireFrames(
      [compactionStart, compactionSummary, compactionEnd], compactionId)
    expect(expectedLiveCompaction, 'the durable bracket has an exact start/summary/end wire mapping')
      .toHaveLength(3)
    expect(expectedLiveCompaction[1].summary.length,
      'the durable summary carries canonical text content').toBeGreaterThan(0)
    await capable.view.waitForUpdate(sessionP,
      entry => entry.update.sessionUpdate === 'compaction_update'
        && entry.update.compactionId === compactionId && entry.update.status === 'completed',
      'P live compaction completed')
    const liveCompactionFrames = capable.view.updates(sessionP)
      .map(entry => entry.update)
      .filter(update => update.sessionUpdate === 'compaction_update' && update.compactionId === compactionId)
    expect(liveCompactionFrames, 'the live wire carries exactly the durable start/summary/completed frames')
      .toEqual(expectedLiveCompaction)
    const removed = await capable.view.waitForUpdate(sessionP,
      entry => entry.update.sessionUpdate === 'plan_removed', 'P live plan reset')
    expect(removed.update.planId, 'the plan reset names the announced plan id').toBe(`dsh-todos:${sessionP}`)

    // The following ordinary second prompt is a real new turn on the same
    // Session after that committed maintenance.
    const second = await capable.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionP,
      prompt: [{ type: 'text', text: SECOND_PROMPT }],
    })
    expect(second.stopReason, 'the second projection turn end_turn').toBe('end_turn')
    await waitForPromptTurn(scene, sessionP, pressureMark, SECOND_PROMPT, 'P second turn')

    // ── Baseline: the same real facts without negotiated supplemental frames.
    const baselineSession = String((await baseline.view.request(acp.methods.agent.session.new, {
      cwd: workspace,
      mcpServers: [],
    })).sessionId)
    expect(baselineSession).not.toBe(sessionP)
    const baselineWorkMark = workEvents(workRoot!).length
    const baselineFirst = await baseline.view.request(acp.methods.agent.session.prompt, {
      sessionId: baselineSession,
      prompt: [{ type: 'text', text: FIRST_PROMPT }],
    })
    expect(baselineFirst.stopReason, 'the baseline first turn end_turn').toBe('end_turn')
    await waitForPromptTurn(scene, baselineSession, 0, FIRST_PROMPT, 'baseline first turn')
    await baseline.view.waitForUpdate(baselineSession,
      entry => entry.update.sessionUpdate === 'plan', 'baseline legacy plan')
    const baselineEvents = scene.sessionEvents(baselineSession) ?? []
    expect(baselineEvents.some(event => event.type === 'todo/write'), 'the baseline turn owns the same todo fact').toBe(true)
    const baselineChildRun = await waitForWorkEvent(workRoot!, baselineWorkMark,
      event => event.kind === 'subagent-start', 'the baseline real child run start')
    const baselineChildId = String(baselineChildRun.childId ?? '')
    expect(baselineChildId.length, 'the baseline owns a real delegated child').toBeGreaterThan(0)
    const baselineChildHeader = await scene.waitForHostSessionHeader(baselineChildId, 'the baseline child header')
    expect((baselineChildHeader as Record<string, any>).origin).toBe('subagent')
    expect((baselineChildHeader as Record<string, any>).parentSession).toBe(baselineSession)
    const baselineSecond = await baseline.view.request(acp.methods.agent.session.prompt, {
      sessionId: baselineSession,
      prompt: [{ type: 'text', text: SECOND_PROMPT }],
    })
    expect(baselineSecond.stopReason, 'the baseline second turn end_turn').toBe('end_turn')
    const baselineCompaction = await scene.waitForSessionEvent(baselineSession, 0,
      event => event.type === 'compaction/start', 'baseline durable compaction')
    expect(eventData(baselineCompaction).compactionId, 'the baseline owns a real compaction source').toBeTruthy()
    const baselineLive = baseline.view.updates(baselineSession).map(entry => entry.update)
    const baselineLoadCut = baseline.view.updates().length
    const baselineLoaded = await baseline.view.request(acp.methods.agent.session.load, {
      sessionId: baselineSession,
      cwd: workspace,
      mcpServers: [],
    })
    expect(baselineLoaded !== null && typeof baselineLoaded === 'object', 'the baseline repeat load answers').toBe(true)
    const baselineLoadUpdates = baseline.view.updates().slice(baselineLoadCut)
      .filter(entry => entry.sessionId === baselineSession)
      .map(entry => entry.update)
    const baselineAllKinds = [...baselineLive, ...baselineLoadUpdates].map(update => String(update.sessionUpdate))
    expect(baselineAllKinds.includes('plan'), 'the baseline receives the legacy plan').toBe(true)
    expect(baselineAllKinds.includes('plan_removed'), 'the baseline never receives plan_removed').toBe(false)
    for (const forbidden of SUPPLEMENTAL_KINDS) {
      expect(baselineAllKinds.includes(forbidden), `the baseline never receives ${forbidden}`).toBe(false)
    }
    expect(baselineLoadUpdates.some(update => update.sessionUpdate === 'plan'
      && Array.isArray(update.entries)), 'the baseline load replays a complete legacy plan').toBe(true)

    // ── Warm list: P plus one normally closed root C, child hidden.
    const controlConn = await openView(scene, host, 'projection-control')
    views.push(controlConn.view)
    carriers.push(controlConn.carrier)
    const sessionC = String((await controlConn.view.request(acp.methods.agent.session.new, {
      cwd: workspace,
      mcpServers: [],
    })).sessionId)
    expect(await controlConn.view.request(acp.methods.agent.session.close, { sessionId: sessionC }),
      'the isolated control Session detaches normally').toEqual({})
    await scene.waitForHostSessionHeader(sessionC, 'the closed control root durable header')
    const pCutBeforeList = scene.sessionEvents(sessionP)?.length ?? 0
    const cCutBeforeList = scene.sessionEvents(sessionC)?.length ?? 0
    const firstPage = await capable.view.request(acp.methods.agent.session.list, {})
    const listedIds = (firstPage.sessions ?? []).map((row: Record<string, any>) => row.sessionId)
    expect(listedIds, 'the authorized roster contains P').toContain(sessionP)
    expect(listedIds, 'the authorized roster contains the closed control root').toContain(sessionC)
    expect(listedIds, 'the subagent child is never a top-level row').not.toContain(childId)
    const rowP = (firstPage.sessions ?? []).find((row: Record<string, any>) => row.sessionId === sessionP)
    const rowC = (firstPage.sessions ?? []).find((row: Record<string, any>) => row.sessionId === sessionC)
    expect(rowP?.cwd, 'P carries its canonical absolute cwd').toBe(workspace)
    expect(rowC?.cwd, 'C carries its canonical absolute cwd').toBe(workspace)
    expect(typeof rowP?.title === 'string' && rowP.title.length > 0, 'P carries its durable title').toBe(true)
    expect(rowC?.title === undefined || (typeof rowC.title === 'string' && rowC.title.length > 0),
      'C carries no fabricated title when it never had a titled turn').toBe(true)
    for (const row of [rowP, rowC]) {
      expect(typeof row?.updatedAt === 'string' && !Number.isNaN(Date.parse(row.updatedAt)),
        'the activity is an ISO 8601 durable time').toBe(true)
    }
    const filtered = await capable.view.request(acp.methods.agent.session.list, { cwd: workspace })
    expect((filtered.sessions ?? []).map((row: Record<string, any>) => row.sessionId).sort())
      .toEqual([...listedIds].sort())
    const unrelated = await capable.view.request(acp.methods.agent.session.list, { cwd: join(workspace, 'no-such-workspace') })
    expect(unrelated.sessions, 'an unrelated cwd lists nothing').toEqual([])
    const repeatPage = await capable.view.request(acp.methods.agent.session.list, {})
    expect((repeatPage.sessions ?? []).map((row: Record<string, any>) => row.sessionId),
      'the roster read is deterministic at a static cut').toEqual(listedIds)
    expect(scene.sessionEvents(sessionP)?.length ?? 0, 'listing appends no event to P').toBe(pCutBeforeList)
    expect(scene.sessionEvents(sessionC)?.length ?? 0, 'listing appends no event to C').toBe(cCutBeforeList)
    const cLoader = await openView(scene, host, 'projection-c-loader')
    views.push(cLoader.view)
    carriers.push(cLoader.carrier)
    const cLoaded = await cLoader.view.request(acp.methods.agent.session.load, {
      sessionId: sessionC,
      cwd: workspace,
      mcpServers: [],
    })
    expect(cLoaded !== null && typeof cLoaded === 'object', 'the closed control root still loads on a fresh connection')
      .toBe(true)
    expect(await cLoader.view.request(acp.methods.agent.session.close, { sessionId: sessionC }),
      'the fresh control loader detaches').toEqual({})
    await cLoader.view.close()
    await cLoader.carrier.close()

    // ── Same-connection P reattach: resume replays nothing, repeat load
    //    replays exactly the canonical durable facts before its response.
    expect(childRunEnd.runId, 'the real child already settled before the reattach').toBe(runId)
    const canonicalCut = scene.sessionEvents(sessionP)?.length ?? 0
    const canonicalEvents = (scene.sessionEvents(sessionP) ?? []).slice(0, canonicalCut)
    const expectedTexts = canonicalTexts(canonicalEvents)
    expect(expectedTexts.filter(expected => expected.kind === 'user_message_chunk').length,
      'the canonical cut owns both real human prompts').toBeGreaterThanOrEqual(2)
    expect(expectedTexts.some(expected => expected.kind === 'agent_message_chunk'),
      'the canonical cut owns at least one assistant answer').toBe(true)
    const canonicalToolStatus = new Map<string, 'completed' | 'failed'>()
    for (const event of canonicalEvents) {
      if (event.type === 'tool/call') {
        const callId = String(eventData(event).callId ?? '')
        expect(callId.length, 'every durable tool call carries its id').toBeGreaterThan(0)
        canonicalToolStatus.set(callId, 'completed')
      }
      if (event.type === 'tool/result') {
        const callId = String(eventData(event).message?.toolCallId ?? '')
        expect(callId.length, 'every durable tool result joins its call').toBeGreaterThan(0)
        canonicalToolStatus.set(callId, eventData(event).message?.isError === true ? 'failed' : 'completed')
      }
    }
    expect(canonicalToolStatus.size, 'the canonical cut owns the real tool calls').toBeGreaterThan(0)
    const canonicalCompactions = new Map<string, Array<Record<string, any>>>()
    for (const event of canonicalEvents) {
      const id = String(eventData(event).compactionId ?? '')
      if (id === '') continue
      if (!canonicalCompactions.has(id)) canonicalCompactions.set(id, compactionWireFrames(canonicalEvents, id))
    }
    expect(canonicalCompactions.size, 'the canonical cut owns the real compaction').toBeGreaterThan(0)

    const resumeCut = capable.view.updates().length
    const reattached = await capable.view.request(acp.methods.agent.session.resume, {
      sessionId: sessionP,
      cwd: workspace,
    })
    expect(reattached !== null && typeof reattached === 'object', 'the settled View reattaches in place').toBe(true)
    const resumeUpdates = capable.view.updates().slice(resumeCut)
      .filter(entry => entry.sessionId === sessionP)
    expect(resumeUpdates.filter(entry => HISTORY_KINDS.has(String(entry.update.sessionUpdate))),
      'resume replays no conversation history').toEqual([])

    const loadCut = capable.view.updates().length
    const reloaded = await capable.view.request(acp.methods.agent.session.load, {
      sessionId: sessionP,
      cwd: workspace,
      mcpServers: [],
    })
    expect(reloaded !== null && typeof reloaded === 'object', 'the same connection loads its settled View again').toBe(true)
    const replay = capable.view.updates().slice(loadCut)
      .filter(entry => entry.sessionId === sessionP)
      .map(entry => entry.update)
    const replayTexts = replay.filter(update => update.sessionUpdate === 'user_message_chunk'
      || update.sessionUpdate === 'agent_message_chunk')
    const mergedText = new Map<string, string>()
    const replayOrder: string[] = []
    for (const update of replayTexts) {
      expect(typeof update.messageId === 'string' && update.messageId.length > 0,
        'every replayed text frame carries its durable message id').toBe(true)
      expect(update.content?.type, 'every replayed text frame is a standard text chunk').toBe('text')
      const key = `${String(update.sessionUpdate)}:${String(update.messageId)}`
      if (!mergedText.has(key)) replayOrder.push(key)
      mergedText.set(key, (mergedText.get(key) ?? '') + String(update.content.text))
    }
    expect(replayOrder, 'the replay preserves the canonical message identity order')
      .toEqual(expectedTexts.map(expected => `${expected.kind}:${expected.messageId}`))
    for (const expected of expectedTexts) {
      expect(mergedText.get(`${expected.kind}:${expected.messageId}`),
        `the replay merges the complete canonical text of ${expected.messageId}`).toBe(expected.text)
    }
    const replayedCalls = replay.filter(update => update.sessionUpdate === 'tool_call')
    expect(replayedCalls.map(update => update.toolCallId).sort(), 'the replay covers every real tool call id')
      .toEqual([...canonicalToolStatus.keys()].sort())
    for (const [callId, status] of canonicalToolStatus) {
      const terminals = replay.filter(update => update.sessionUpdate === 'tool_call_update'
        && update.toolCallId === callId && (update.status === 'completed' || update.status === 'failed'))
      expect(terminals.map(update => update.status), `tool ${callId} replays exactly one true terminal`)
        .toEqual([status])
    }
    const replayedMessages = replay.filter(update => update.sessionUpdate === 'session_message')
    expect(replayedMessages.length, 'the known child message is replayed once').toBe(1)
    expect(replayedMessages[0]?.senderSessionId).toBe(childId)
    expect(replayedMessages[0]?.recipientSessionId).toBe(sessionP)
    expect(replayedMessages[0]?.messageId).toBe(eventData(agentMessage).id)
    expect(replayedMessages[0]?.content, 'the replayed child message content equals its durable blocks')
      .toEqual(agentMessageBlocks)
    for (const [id, expectedFrames] of canonicalCompactions) {
      const frames = replay.filter(update => update.sessionUpdate === 'compaction_update' && update.compactionId === id)
      expect(frames, `compaction ${id} replays exactly the canonical start/summary/end frames`).toEqual(expectedFrames)
    }
    // A following independent prompt must not be needed to fill any history.
    const followupText = `projection reattach follow-up ${randomUUID().slice(0, 8)}`
    const followup = await capable.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionP,
      prompt: [{ type: 'text', text: followupText }],
    })
    expect(followup.stopReason, 'the reattached View still serves a real turn').toBe('end_turn')
    await waitForPromptTurn(scene, sessionP, canonicalCut, followupText, 'P reattached follow-up')
    expect(await capable.view.request(acp.methods.agent.session.close, { sessionId: sessionP }),
      'the reattached P detaches').toEqual({})

    // A fresh baseline loader receives the same canonical history with the
    // legacy plan only and no negotiated supplemental frame.
    const reloadCut = baseline.view.updates().length
    const baselineFresh = await baseline.view.request(acp.methods.agent.session.load, {
      sessionId: sessionP,
      cwd: workspace,
      mcpServers: [],
    })
    expect(baselineFresh !== null && typeof baselineFresh === 'object', 'a fresh baseline load answers').toBe(true)
    const baselinePHistory = baseline.view.updates().slice(reloadCut)
      .filter(entry => entry.sessionId === sessionP)
      .map(entry => entry.update)
    const baselinePKindList = baselinePHistory.map(update => String(update.sessionUpdate))
    expect(baselinePKindList.includes('user_message_chunk'), 'the fresh baseline load replays the human prompt').toBe(true)
    expect(baselinePKindList.includes('tool_call') && baselinePKindList.includes('tool_call_update'),
      'the fresh baseline load replays the real tool pair').toBe(true)
    expect(baselinePKindList.includes('plan') && !baselinePKindList.includes('plan_update'),
      'the fresh baseline load carries only the legacy plan').toBe(true)
    for (const forbidden of SUPPLEMENTAL_KINDS) {
      expect(baselinePKindList.includes(forbidden), `the fresh baseline load carries no ${forbidden}`).toBe(false)
    }
    const baselinePromptText = `projection baseline follow-up ${randomUUID().slice(0, 8)}`
    const baselinePrompt = await baseline.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionP,
      prompt: [{ type: 'text', text: baselinePromptText }],
    })
    expect(baselinePrompt.stopReason, 'the fresh baseline View serves a real prompt on P').toBe('end_turn')
    await waitForPromptTurn(scene, sessionP, 0, baselinePromptText, 'baseline P prompt')
    expect(await baseline.view.request(acp.methods.agent.session.close, { sessionId: sessionP }),
      'the fresh baseline View detaches').toEqual({})
    await baseline.view.close()
    await baseline.carrier.close()
    await capable.view.close()
    await capable.carrier.close()

    await controlConn.view.close()
    await controlConn.carrier.close()

    // ── Cold proof: stop the first Host normally, save P's canonical cut and
    //    title, and boot a genuine second Host on the same profile scope.
    const restartCwd = workspace
    const restartTitle = String(rowP.title)
    const pCanonicalCut = scene.sessionEvents(sessionP)?.length ?? 0
    const pCanonicalEvents = (scene.sessionEvents(sessionP) ?? []).slice(0, pCanonicalCut)
    const pCanonicalJson = JSON.stringify(pCanonicalEvents)
    const pExpectedTexts = canonicalTexts(pCanonicalEvents)
    const pCanonicalCompactions = new Map<string, Array<Record<string, any>>>()
    for (const event of pCanonicalEvents) {
      const id = String(eventData(event).compactionId ?? '')
      if (id !== '' && !pCanonicalCompactions.has(id)) {
        pCanonicalCompactions.set(id, compactionWireFrames(pCanonicalEvents, id))
      }
    }
    await scene.finishEntry(peer)
    peer = undefined
    await scene.stopHost(host)
    expect(host.exited, 'the old Host reached its normal terminal').toBe(true)
    host = undefined

    const secondHost = await scene.startHost({ scenario: 'acp-projection', watchSessionId: sessionP })
    host = secondHost
    const coldIdentity = hostIdentity(await scene.hostStatus(host))
    expect(coldIdentity.hostPid, 'the cold read runs on a new Host process').not.toBe(identityBefore.hostPid)
    expect(coldIdentity.instanceId, 'the cold read runs on a new Host instance').not.toBe(identityBefore.instanceId)
    expect(coldIdentity.scopeId, 'the cold Host keeps the profile scope').toBe(identityBefore.scopeId)
    peer = await enableAcp(scene)
    const coldWorkRoot = host.workloadRoot
    expect(coldWorkRoot, 'the cold Host exposes its own workload root').toBeTypeOf('string')

    const coldWorkspace = makeProjectRoot(join(scene.workDir, 'projection-cold-probe'))
    const coldConn = await openView(scene, host, 'projection-cold', { plan: {}, subagents: {} })
    views.push(coldConn.view)
    carriers.push(coldConn.carrier)
    const watchSession = String((await coldConn.view.request(acp.methods.agent.session.new, {
      cwd: coldWorkspace,
      mcpServers: [],
    })).sessionId)
    const beforeIndex = workEvents(coldWorkRoot!).length
    const beforeTurn = await coldConn.view.request(acp.methods.agent.session.prompt, {
      sessionId: watchSession,
      prompt: [{ type: 'text', text: `${FIRST_PROMPT} projection-registry-marker:before` }],
    })
    expect(beforeTurn.stopReason, 'the pre-roster registry turn completes').toBe('end_turn')
    const beforeSample = await waitFor('the final live-registry sample of the before probe',
      () => workEvents(coldWorkRoot!).slice(beforeIndex)
        .filter(event => event.kind === 'live-registry' && event.phase === 'before').at(-1),
      sample => sample !== undefined, 120_000) as WorkEvent
    expect(beforeSample.watched, 'the registry watches the exact cold Session').toBe(sessionP)
    expect(beforeSample.selfSessionLive, 'the positive control Session is really live').toBe(true)
    expect(beforeSample.selfAgentLive, 'the positive control Agent is really live').toBe(true)
    expect(beforeSample.watchedSessionLive, 'the cold Session is not live on the new Host').toBe(false)
    expect(beforeSample.watchedAgentLive, 'the cold Agent is not live on the new Host').toBe(false)
    expect(Number(beforeSample.sessionCount) > 0 && Number(beforeSample.agentCount) > 0,
      'the official registries are populated before the roster read').toBe(true)

    const coldCut = scene.sessionEvents(sessionP)?.length ?? 0
    const coldPage = await coldConn.view.request(acp.methods.agent.session.list, {})
    const coldRow = (coldPage.sessions ?? []).find((row: Record<string, any>) => row.sessionId === sessionP)
    expect(coldRow, 'the cold Session appears in the new Host roster').toBeDefined()
    expect(coldRow?.cwd, 'the cold row keeps its canonical cwd').toBe(restartCwd)
    expect(coldRow?.title, 'the cold row keeps its durable title').toBe(restartTitle)
    expect((coldPage.sessions ?? []).some((row: Record<string, any>) => row.sessionId === childId),
      'the subagent child is hidden from the cold roster').toBe(false)
    expect(scene.sessionEvents(sessionP)?.length ?? 0, 'the cold roster read appends no event to P').toBe(coldCut)

    const afterIndex = workEvents(coldWorkRoot!).length
    const afterTurn = await coldConn.view.request(acp.methods.agent.session.prompt, {
      sessionId: watchSession,
      prompt: [{ type: 'text', text: `${SECOND_PROMPT} projection-registry-marker:after` }],
    })
    expect(afterTurn.stopReason, 'the post-roster registry turn completes').toBe('end_turn')
    const afterSample = await waitFor('the final live-registry sample of the after probe',
      () => workEvents(coldWorkRoot!).slice(afterIndex)
        .filter(event => event.kind === 'live-registry' && event.phase === 'after').at(-1),
      sample => sample !== undefined, 120_000) as WorkEvent
    expect(afterSample.watched).toBe(sessionP)
    expect(afterSample.selfSessionLive, 'the positive control Session stays live').toBe(true)
    expect(afterSample.selfAgentLive, 'the positive control Agent stays live').toBe(true)
    expect(afterSample.watchedSessionLive, 'the roster read never activated the cold Session').toBe(false)
    expect(afterSample.watchedAgentLive, 'the roster read never activated the cold Agent').toBe(false)
    expect(Number(afterSample.sessionCount), 'the cold roster read did not raise the Session count')
      .toBeLessThanOrEqual(Number(beforeSample.sessionCount))
    expect(Number(afterSample.agentCount), 'the cold roster read did not raise the Agent count')
      .toBeLessThanOrEqual(Number(beforeSample.agentCount))

    // The cold load replays the complete canonical history on a fresh View, and
    // a real prompt on the same cold Session works afterwards. The physical
    // Writer lease has no side-effect-free count: it stays NOT_VERIFIED here and
    // the cold id's absence from both official live registries is the witness.
    const coldLoader = await openView(scene, host, 'projection-cold-loader', {
      plan: {},
      subagents: {},
      session: { compaction: {} },
    })
    views.push(coldLoader.view)
    carriers.push(coldLoader.carrier)
    const coldLoad = await coldLoader.view.request(acp.methods.agent.session.load, {
      sessionId: sessionP,
      cwd: restartCwd,
      mcpServers: [],
    })
    expect(coldLoad !== null && typeof coldLoad === 'object', 'the cold Session loads through the official Query').toBe(true)
    const coldHistory = coldLoader.view.updates(sessionP).map(entry => entry.update)
    expect(coldHistory.some(update => update.sessionUpdate === 'subagent_update'),
      'the cold load replays the verified child association').toBe(true)
    const coldTextUpdates = coldHistory.filter(update => update.sessionUpdate === 'user_message_chunk'
      || update.sessionUpdate === 'agent_message_chunk')
    const coldMerged = new Map<string, string>()
    const coldOrder: string[] = []
    for (const update of coldTextUpdates) {
      const key = `${String(update.sessionUpdate)}:${String(update.messageId)}`
      if (!coldMerged.has(key)) coldOrder.push(key)
      coldMerged.set(key, (coldMerged.get(key) ?? '') + String(update.content?.text ?? ''))
    }
    expect(coldOrder, 'the cold load preserves the complete canonical text identity order')
      .toEqual(pExpectedTexts.map(expected => `${expected.kind}:${expected.messageId}`))
    for (const expected of pExpectedTexts) {
      expect(coldMerged.get(`${expected.kind}:${expected.messageId}`),
        `the cold load carries the complete canonical text of ${expected.messageId}`).toBe(expected.text)
    }
    const coldMessages = coldHistory.filter(update => update.sessionUpdate === 'session_message')
    expect(coldMessages, 'the cold load replays exactly the known child message').toHaveLength(1)
    expect(coldMessages[0]?.senderSessionId).toBe(childId)
    expect(coldMessages[0]?.recipientSessionId).toBe(sessionP)
    expect(coldMessages[0]?.messageId).toBe(eventData(agentMessage).id)
    expect(coldMessages[0]?.content).toEqual(agentMessageBlocks)
    for (const [id, expectedFrames] of pCanonicalCompactions) {
      const frames = coldHistory.filter(update => update.sessionUpdate === 'compaction_update'
        && update.compactionId === id)
      expect(frames, `the cold load replays the exact canonical compaction ${id} frames`).toEqual(expectedFrames)
    }
    const coldPromptText = `projection cold healthy ${randomUUID().slice(0, 8)}`
    const coldPrompt = await coldLoader.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionP,
      prompt: [{ type: 'text', text: coldPromptText }],
    })
    expect(coldPrompt.stopReason, 'the cold Session serves a real prompt').toBe('end_turn')
    await waitForPromptTurn(scene, sessionP, 0, coldPromptText, 'cold healthy prompt')
    expect(await coldLoader.view.request(acp.methods.agent.session.close, { sessionId: sessionP }),
      'the cold Session detaches cleanly').toEqual({})
    await coldLoader.view.close()
    await coldLoader.carrier.close()
    expect(JSON.stringify((scene.sessionEvents(sessionP) ?? []).slice(0, pCanonicalCut)),
      'the cold Host preserved the original canonical history at the saved cut').toBe(pCanonicalJson)
    await coldConn.view.close()
    await coldConn.carrier.close()

    expect(hostIdentity(await scene.hostStatus(host)), 'the cold Host identity stayed stable through the proof')
      .toEqual(coldIdentity)
  } catch (error) {
    primaryError = error
  } finally {
    for (const view of views) {
      try { await view.close() } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const carrier of carriers) {
      try { await carrier.close() } catch (error) { cleanupErrors.push(asError(error)) }
    }
    if (peer !== undefined) {
      try { await scene.finishEntry(peer) } catch (error) { cleanupErrors.push(asError(error)) }
    }
    try { await scene.dispose() } catch (error) { cleanupErrors.push(asError(error)) }
  }
  if (cleanupErrors.length === 0) {
    if (primaryError !== undefined) throw primaryError
    return
  }
  throw new AggregateError(
    primaryError === undefined ? cleanupErrors : [primaryError, ...cleanupErrors],
    primaryError === undefined ? 'ACP protocol projection case cleanup failed' : 'ACP protocol projection case and cleanup failed',
  )
})
