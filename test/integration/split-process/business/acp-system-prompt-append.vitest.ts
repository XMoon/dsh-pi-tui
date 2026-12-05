/**
 * Split-process business anchor: the client system prompt append.
 *
 * One real packed Host, its official ACP v1 View and a real shared TUI. The
 * append is ONE ordinary official scoped section on the exact borrowed Agent's
 * Cordis context; the real model request is the sink. A sibling Session, a
 * delegated child, a retired View and a cold Host never receive it. The
 * controlled provider model and the run-owned workspace are the stand-ins.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import * as acp from '@agentclientprotocol/sdk'
import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  keepAndDisconnect,
  type AcpCarrier,
  type QualificationClientHandle,
  type SessionEvent,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { SplitAcpViewClient } from '../../../support/split-acp-view-client.ts'
import { makeProjectRoot, waitForFrame } from '../../../support/split-process-skills-ui.ts'

type WorkEvent = Record<string, any>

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

const MARKER_IDS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'] as const

function markerOf(id: string): string {
  return `ACP_SYSTEM_PROMPT_APPEND_${id}_MARKER`
}

function appendRequest(id: string, extraBlock?: string): Record<string, unknown> {
  return {
    mode: 'append',
    content: [
      { type: 'text', text: markerOf(id) },
      ...(extraBlock === undefined ? [] : [{ type: 'text', text: extraBlock }]),
    ],
  }
}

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

async function openRawView(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  label: string,
  capabilities: Record<string, unknown> = {},
): Promise<{ readonly carrier: AcpCarrier; readonly view: SplitAcpViewClient; readonly initialized: Record<string, any> }> {
  const carrier = await scene.openAcpRaw(host)
  const view = new SplitAcpViewClient(carrier, { name: label })
  let initialized: Record<string, any>
  try {
    initialized = await view.initialize(capabilities)
  } catch (error) {
    const cleanup: Error[] = []
    try { await view.close() } catch (failure) { cleanup.push(asError(failure)) }
    try { await carrier.close() } catch (failure) { cleanup.push(asError(failure)) }
    if (cleanup.length > 0) throw new AggregateError([error, ...cleanup], `${label}: ACP initialize and cleanup failed`)
    throw error
  }
  return { carrier, view, initialized }
}

function releaseFile(path: string): void {
  rmSync(path, { force: true })
  writeFileSync(path, 'release\n', { mode: 0o600 })
}

async function submitTuiLine(client: SplitProcessClient, text: string, label: string): Promise<void> {
  await client.press('Ctrl+U')
  await client.type(text)
  await waitForFrame(client, frame => frame.includes(text), `${label}: the exact draft is painted`)
  await client.press('Enter')
}

async function workEvent(
  host: SplitProcessHostHandle,
  fromIndex: number,
  predicate: (event: WorkEvent) => boolean,
  label: string,
  timeoutMs = 180_000,
): Promise<WorkEvent> {
  const root = host.workloadRoot
  if (typeof root !== 'string' || root === '') throw new Error('the system-prompt Host exposes no workload root')
  return await waitFor(label,
    () => fixtureHelpers.readC1WorkEvents(root).slice(fromIndex).find(predicate),
    record => record !== undefined, timeoutMs) as WorkEvent
}

function workEvents(host: SplitProcessHostHandle): WorkEvent[] {
  if (typeof host.workloadRoot !== 'string' || host.workloadRoot === '') return []
  return fixtureHelpers.readC1WorkEvents(host.workloadRoot)
}

function assertOnlyMarker(
  request: WorkEvent,
  expected: string | undefined,
  label: string,
  expectedLiteral = true,
  expectedHarness = true,
): void {
  const markers = request.markers
  const systemChannels = request.systemChannelMarkers
  const historyChannels = request.historyChannelMarkers
  if (markers === null || typeof markers !== 'object'
    || systemChannels === null || typeof systemChannels !== 'object'
    || historyChannels === null || typeof historyChannels !== 'object') {
    throw new Error(`${label}: the provider witness carries no real marker maps`)
  }
  for (const id of MARKER_IDS) {
    const count = markers[id]
    expect(typeof count, `${label}: marker ${id} is a real producer count`).toBe('number')
    expect(count, `${label}: marker ${id} count`).toBe(expected === id ? 1 : 0)
    const systemCount = systemChannels[id]
    const historyCount = historyChannels[id]
    expect(typeof systemCount, `${label}: system-channel ${id} is a real producer count`).toBe('number')
    expect(typeof historyCount, `${label}: history-channel ${id} is a real producer count`).toBe('number')
    expect(systemCount + historyCount,
      `${label}: the effective system channels carry marker ${id} ${expected === id ? 'once' : 'zero times'}`)
      .toBe(expected === id ? 1 : 0)
  }
  expect(request.literalPreserved, `${label}: the literal append presence is the real witness`).toBe(expectedLiteral)
  expect(request.harnessIdentity, `${label}: the default Host instructions are the real witness`).toBe(expectedHarness)
}

async function sendTuiPrompt(
  scene: SplitProcessScene,
  client: SplitProcessClient,
  sessionId: string,
  text: string,
  label: string,
): Promise<SessionEvent> {
  const mark = scene.sessionEvents(sessionId)?.length ?? 0
  await client.type(text)
  await waitForFrame(client, frame => frame.includes(text), `${label}: the exact draft is painted`)
  await client.press('Enter')
  await scene.waitForSessionEvent(sessionId, mark,
    event => event.type === 'user/message' && userText(event) === text, `${label}: durable user/message`)
  return await scene.waitForSessionEvent(sessionId, mark, event => event.type === 'turn/end',
    `${label}: exact turn/end`)
}

function hostIdentity(status: Record<string, any>): { readonly hostPid: number; readonly instanceId: string; readonly scopeId: string } {
  const localHost = status.localHost
  if (localHost === null || typeof localHost !== 'object') throw new Error('the Host status carries no live localHost identity')
  const hostPid = Number(localHost.hostPid)
  const instanceId = typeof localHost.instanceId === 'string' ? localHost.instanceId : ''
  const scopeId = typeof localHost.scopeId === 'string' ? localHost.scopeId : ''
  if (!Number.isInteger(hostPid) || hostPid <= 0 || instanceId === '' || scopeId === '') {
    throw new Error(`the Host status carries no real identity: ${JSON.stringify(localHost)}`)
  }
  return { hostPid, instanceId, scopeId }
}

test('a client system prompt append follows the exact Agent scope and retires at every detach boundary', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let peer: QualificationClientHandle | undefined
  let main: SplitAcpViewClient | undefined
  let mainCarrier: AcpCarrier | undefined
  let sibling: SplitAcpViewClient | undefined
  let siblingCarrier: AcpCarrier | undefined
  let tui: SplitProcessClient | undefined
  let primaryError: unknown
  let systemPromptHoldPath: string | undefined
  const cleanupErrors: Error[] = []
  const extraViews: SplitAcpViewClient[] = []
  const extraCarriers: AcpCarrier[] = []
  const releaseExtra = async (view: SplitAcpViewClient, ownedCarrier: AcpCarrier): Promise<void> => {
    await view.close()
    const viewIndex = extraViews.indexOf(view)
    if (viewIndex >= 0) extraViews.splice(viewIndex, 1)
    await ownedCarrier.close()
    const carrierIndex = extraCarriers.indexOf(ownedCarrier)
    if (carrierIndex >= 0) extraCarriers.splice(carrierIndex, 1)
  }
  try {
    host = await scene.startHost({ scenario: 'acp-system-prompt' })
    const hostHandle = host
    expect(hostHandle.ready.localHost?.scopeId, 'the started Host is this Scene scope').toBe(scene.scope.scopeId)
    const workspace = makeProjectRoot(join(scene.workDir, 'system-prompt-workspace'))
    const otherWorkspace = makeProjectRoot(join(scene.workDir, 'system-prompt-other-workspace'))
    const controlPath = join(hostHandle.workloadRoot!, 'acp-system-prompt-control.json')
    const holdBarrier = join(hostHandle.workloadRoot!, 'acp-system-prompt-hold.release')
    systemPromptHoldPath = holdBarrier
    const identityBefore = hostIdentity(await scene.hostStatus(hostHandle))
    peer = await enableAcp(scene)
    const openedMain = await openRawView(scene, hostHandle, 'system-prompt-main')
    main = openedMain.view
    mainCarrier = openedMain.carrier
    const mainInitialized = openedMain.initialized
    expect(mainInitialized.agentCapabilities?.sessionCapabilities?.systemPrompt,
      'the installed Host advertises the append-only systemPrompt capability').toBeDefined()
    expect(mainInitialized.agentCapabilities?.sessionCapabilities?.systemPrompt?.mode?.override,
      'override is never advertised').toBeUndefined()

    // ── A real blank TUI root; two text blocks become ONE ordinary section.
    const s1TuiHome = join(scene.workDir, 'system-prompt-tui-home')
    mkdirSync(s1TuiHome, { recursive: true, mode: 0o700 })
    tui = await scene.startClient({ label: 'system-prompt-tui', home: s1TuiHome, cwd: workspace })
    const tuiClient = tui
    await waitForFrame(tuiClient, frame => frame.includes('❯'), 'the system-prompt TUI composer')
    const beforeNew = new Set(await scene.sessionIds())
    await submitTuiLine(tuiClient, '/new', 'the system-prompt TUI /new')
    const sessionA = await scene.waitForNewSessionId(beforeNew, 'the system-prompt TUI blank root')
    await tuiClient.waitForSurfaceStatus(record => record.sessionOpen === true
      && record.openSessionId === sessionA && record.surfaceMounted === true
      && record.transport === 'connected', 'the system-prompt TUI mounted the exact blank root')
    const resumeA = await main.request(acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: workspace,
      systemPrompt: appendRequest('A', 'second block {{literal}}'),
    })
    expect(resumeA !== null && typeof resumeA === 'object', 'the append A attach settles').toBe(true)
    const witnessStart = workEvents(hostHandle).length
    await sendTuiPrompt(scene, tuiClient, sessionA, 'asp-tui-a', 'the shared TUI A turn')
    const tuiA = await workEvent(hostHandle, witnessStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionA
        && event.promptTag === 'asp-tui-a', 'the TUI A provider witness')
    assertOnlyMarker(tuiA, 'A', 'shared TUI A request')
    const acpStart = workEvents(hostHandle).length
    const acpA = await main.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: 'asp-acp-a' }],
    })
    expect(acpA.stopReason, 'the ACP-owned A prompt end_turn').toBe('end_turn')
    const acpAWitness = await workEvent(hostHandle, acpStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionA
        && event.promptTag === 'asp-acp-a', 'the ACP A provider witness')
    assertOnlyMarker(acpAWitness, 'A', 'ACP A request')

    // ── Second Session/connection isolation in both directions.
    const openedSibling = await openRawView(scene, hostHandle, 'system-prompt-sibling')
    sibling = openedSibling.view
    siblingCarrier = openedSibling.carrier
    const createdB = await sibling.request(acp.methods.agent.session.new, {
      cwd: otherWorkspace,
      mcpServers: [],
      systemPrompt: appendRequest('B'),
    })
    const sessionB = String(createdB.sessionId ?? '')
    expect(sessionB.length, 'the sibling root is real').toBeGreaterThan(0)
    const bStart = workEvents(hostHandle).length
    const bPrompt = await sibling.request(acp.methods.agent.session.prompt, {
      sessionId: sessionB,
      prompt: [{ type: 'text', text: 'asp-acp-b' }],
    })
    expect(bPrompt.stopReason, 'the sibling B prompt end_turn').toBe('end_turn')
    const bWitness = await workEvent(hostHandle, bStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionB
        && event.promptTag === 'asp-acp-b', 'the sibling B provider witness')
    assertOnlyMarker(bWitness, 'B', 'sibling B request', false, true)
    const a2Start = workEvents(hostHandle).length
    const a2 = await main.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: 'asp-acp-a2' }],
    })
    expect(a2.stopReason, 'A remains usable beside the sibling').toBe('end_turn')
    const a2Witness = await workEvent(hostHandle, a2Start,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionA
        && event.promptTag === 'asp-acp-a2', 'the A2 provider witness')
    assertOnlyMarker(a2Witness, 'A', 'A second turn request')

    // ── A real delegated child has its own Agent scope and never inherits the
    //    parent append.
    const childStart = workEvents(hostHandle).length
    const childTurnMark = scene.sessionEvents(sessionA)?.length ?? 0
    await tuiClient.submit('asp-child-parent')
    await scene.waitForSessionEvent(sessionA, childTurnMark,
      event => event.type === 'user/message' && userText(event) === 'asp-child-parent',
      'the parent child-delegation prompt')
    const parentWitness = await workEvent(hostHandle, childStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionA
        && event.promptTag === 'asp-child-parent', 'the parent provider witness')
    assertOnlyMarker(parentWitness, 'A', 'parent request')
    const formalChild = await fixtureHelpers.waitForC1WorkEvent(hostHandle.workloadRoot!,
      event => event.kind === 'subagent-start', 'the real formal child start', 120_000)
    const childId = String(formalChild.childId ?? '')
    expect(childId.length, 'the formal child has a real Session id').toBeGreaterThan(0)
    const childHeader = await scene.waitForHostSessionHeader(childId, 'the formal child header')
    expect((childHeader as Record<string, any>).origin).toBe('subagent')
    expect((childHeader as Record<string, any>).parentSession).toBe(sessionA)
    const childWitness = await workEvent(hostHandle, childStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === childId
        && event.promptTag === 'asp-child-task', 'the formal child provider witness')
    assertOnlyMarker(childWitness, undefined, 'child task request', false, true)
    await scene.waitForSessionEvent(sessionA, childTurnMark,
      event => event.type === 'turn/end', 'the parent child-delegation turn end')
    expect(scene.sessionEvents(childId)?.length ?? 0, 'the child Session has real durable events').toBeGreaterThan(0)

    // ── A held foreign TUI turn keeps its already-sampled append; close retires
    //    only the contribution, and the same turn's next step carries none.
    const systemBeforeClose = (scene.sessionEvents(sessionA) ?? [])
      .filter(event => event.type === 'system/message' && JSON.stringify(event).includes(markerOf('A')))
      .map(event => ({ seq: Number(event.seq), json: JSON.stringify(event) }))
    expect(systemBeforeClose.length, 'the append has real durable system/message snapshots').toBeGreaterThan(0)
    const heldStart = workEvents(hostHandle).length
    const heldTurnMark = scene.sessionEvents(sessionA)?.length ?? 0
    await tuiClient.submit('asp-hold-a')
    const heldWitness = await workEvent(hostHandle, heldStart,
      event => event.kind === 'acp-system-prompt-held' && event.sessionId === sessionA
        && event.promptTag === 'asp-hold-a', 'the held foreign request witness')
    assertOnlyMarker(heldWitness, 'A', 'held request')
    const heldUser = await scene.waitForSessionEvent(sessionA, heldTurnMark,
      event => event.type === 'user/message' && userText(event) === 'asp-hold-a',
      'the held turn exact durable user message')
    const heldUserIndex = (scene.sessionEvents(sessionA) ?? [])
      .findIndex(event => event.type === 'user/message' && eventData(event).id === eventData(heldUser).id)
    const heldTurnStart = (scene.sessionEvents(sessionA) ?? [])
      .slice(heldTurnMark, heldUserIndex).findLast(event => event.type === 'turn/start')
    const heldTurn = Number(eventData(heldTurnStart).turn)
    expect(Number.isInteger(heldTurn) && heldTurn > 0, 'the held prompt owns a real turn identity').toBe(true)
    expect(await main.request(acp.methods.agent.session.close, { sessionId: sessionA }),
      'close during the foreign turn detaches the contribution').toEqual({})
    expect((scene.sessionEvents(sessionA) ?? []).some(event => event.type === 'turn/end'
      && eventData(event).turn === heldTurn), 'the ACP close never cancels the foreign held turn').toBe(false)
    releaseFile(holdBarrier)
    // The already-sampled request is held while the View detaches. After the
    // barrier the SAME turn executes one real todo_write tool call; the next
    // provider request after that durable tool/result is the post-tool step.
    // The fixture's observational `afterTool` flag is not used as the join:
    // the official runtime context may be appended after the tool result.
    const heldToolCall = await scene.waitForSessionEvent(sessionA, heldTurnMark,
      event => event.type === 'tool/call' && eventData(event).name === 'todo_write',
      'the held turn real todo tool call')
    await scene.waitForSessionEvent(sessionA, heldTurnMark,
      event => event.type === 'tool/result'
        && eventData(event).message?.toolCallId === eventData(heldToolCall).callId,
      'the held turn real tool result')
    let postHold: WorkEvent
    try {
      postHold = await workEvent(hostHandle, heldStart,
        event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionA
          && event.promptTag === 'asp-hold-a',
        'the same held turn post-tool request witness')
    } catch (error) {
      const holdRecords = workEvents(hostHandle)
        .filter(event => event.promptTag === 'asp-hold-a')
        .map(event => ({ kind: event.kind, afterTool: event.afterTool }))
        .slice(-8)
      const turnTail = (scene.sessionEvents(sessionA) ?? []).slice(heldTurnMark)
        .map(event => ({ type: event.type, turn: eventData(event).turn, reason: eventData(event).reason }))
        .slice(-12)
      throw new Error(`${asError(error).message}; holdRecords=${JSON.stringify(holdRecords)}; turnTail=${JSON.stringify(turnTail)}`)
    }
    assertOnlyMarker(postHold, undefined, 'post-retirement step', false, true)
    const heldEnd = await scene.waitForSessionEvent(sessionA, heldTurnMark,
      event => event.type === 'turn/end' && eventData(event).turn === heldTurn,
      'the held foreign turn reaches its exact completed terminal')
    expect(eventData(heldEnd).reason?.kind, 'the held foreign turn completed normally').toBe('completed')
    expect((scene.sessionEvents(sessionA) ?? []).slice(heldTurnMark)
      .some(event => event.type === 'assistant/message' && eventData(event).turn === heldTurn),
    'the foreign turn still produced the real answer of that exact turn').toBe(true)
    expect(await main.request(acp.methods.agent.session.close, { sessionId: sessionA }),
      'a repeated close stays idempotent').toEqual({})
    const afterCloseStart = workEvents(hostHandle).length
    await sendTuiPrompt(scene, tuiClient, sessionA, 'asp-tui-after-close', 'the after-close TUI turn')
    const afterClose = await workEvent(hostHandle, afterCloseStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionA
        && event.promptTag === 'asp-tui-after-close', 'the after-close provider witness')
    assertOnlyMarker(afterClose, undefined, 'after-close request', false, true)
    const preserved = (scene.sessionEvents(sessionA) ?? [])
      .filter(event => event.type === 'system/message' && systemBeforeClose.some(entry => entry.seq === Number(event.seq)))
      .map(event => ({ seq: Number(event.seq), json: JSON.stringify(event) }))
    expect(preserved, 'retirement never rewrites the original durable system/message records')
      .toEqual(systemBeforeClose)
    expect(preserved.some(entry => entry.json.includes(markerOf('A'))),
      'the original durable system record still carries the A append').toBe(true)

    // ── Same-connection reattach replaces the value; null clears it.
    await main.request(acp.methods.agent.session.resume, {
      sessionId: sessionA, cwd: workspace, systemPrompt: appendRequest('C'),
    })
    const cStart = workEvents(hostHandle).length
    await sendTuiPrompt(scene, tuiClient, sessionA, 'asp-tui-c', 'the C TUI turn')
    const cWitness = await workEvent(hostHandle, cStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionA
        && event.promptTag === 'asp-tui-c', 'the C provider witness')
    assertOnlyMarker(cWitness, 'C', 'C replacement request', false, true)
    await main.request(acp.methods.agent.session.resume, {
      sessionId: sessionA, cwd: workspace, systemPrompt: appendRequest('H'),
    })
    const hStart = workEvents(hostHandle).length
    await sendTuiPrompt(scene, tuiClient, sessionA, 'asp-tui-h', 'the H TUI turn')
    const hWitness = await workEvent(hostHandle, hStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionA
        && event.promptTag === 'asp-tui-h', 'the H provider witness')
    assertOnlyMarker(hWitness, 'H', 'H replacement request', false, true)
    await main.request(acp.methods.agent.session.resume, {
      sessionId: sessionA, cwd: workspace, systemPrompt: null,
    })
    const clearedStart = workEvents(hostHandle).length
    await sendTuiPrompt(scene, tuiClient, sessionA, 'asp-tui-cleared', 'the cleared TUI turn')
    const cleared = await workEvent(hostHandle, clearedStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionA
        && event.promptTag === 'asp-tui-cleared', 'the cleared provider witness')
    assertOnlyMarker(cleared, undefined, 'null-reattach request', false, true)

    // ── A plain cold load carries no opaque value; an explicit resend applies.
    await main.request(acp.methods.agent.session.close, { sessionId: sessionA })
    await main.close()
    main = undefined
    await mainCarrier.close()
    mainCarrier = undefined
    const loaderOpened = await openRawView(scene, hostHandle, 'system-prompt-loader')
    const loader = loaderOpened.view
    const loaderCarrier = loaderOpened.carrier
    extraViews.push(loader)
    extraCarriers.push(loaderCarrier)
    const loaded = await loader.request(acp.methods.agent.session.load, {
      sessionId: sessionA, cwd: workspace, mcpServers: [],
    })
    expect(loaded !== null && typeof loaded === 'object', 'a plain load answer settles').toBe(true)
    const loadStart = workEvents(hostHandle).length
    const loadPrompt = await loader.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA, prompt: [{ type: 'text', text: 'asp-load-no-append' }],
    })
    expect(loadPrompt.stopReason, 'the plain-load prompt end_turn').toBe('end_turn')
    const loadWitness = await workEvent(hostHandle, loadStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionA
        && event.promptTag === 'asp-load-no-append', 'the plain-load provider witness')
    assertOnlyMarker(loadWitness, undefined, 'plain-load request', false, true)
    await loader.request(acp.methods.agent.session.close, { sessionId: sessionA })
    const resend = await loader.request(acp.methods.agent.session.load, {
      sessionId: sessionA, cwd: workspace, mcpServers: [], systemPrompt: appendRequest('D'),
    })
    expect(resend !== null && typeof resend === 'object', 'the explicit resend load settles').toBe(true)
    const dStart = workEvents(hostHandle).length
    const dPrompt = await loader.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA, prompt: [{ type: 'text', text: 'asp-load-resend' }],
    })
    expect(dPrompt.stopReason, 'the explicit resend prompt end_turn').toBe('end_turn')
    const dWitness = await workEvent(hostHandle, dStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionA
        && event.promptTag === 'asp-load-resend', 'the D provider witness')
    assertOnlyMarker(dWitness, 'D', 'resend request', false, true)

    // A real physical EOF retires the live D contribution; the next real TUI
    // turn on the same Session carries the Host default instructions only.
    await loaderCarrier.close()
    const loaderTerminal = await loaderCarrier.waitTerminal(120_000)
    expect(loaderTerminal.kind, 'the physical raw carrier reached its socket terminal').toBe('socket-close')
    await releaseExtra(loader, loaderCarrier)
    const eofStart = workEvents(hostHandle).length
    await sendTuiPrompt(scene, tuiClient, sessionA, 'asp-tui-after-eof', 'the after-EOF TUI turn')
    const eofWitness = await workEvent(hostHandle, eofStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionA
        && event.promptTag === 'asp-tui-after-eof', 'the after-EOF provider witness')
    assertOnlyMarker(eofWitness, undefined, 'after-EOF request', false, true)
    const freshAttach = await openRawView(scene, hostHandle, 'system-prompt-fresh-attach')
    extraViews.push(freshAttach.view)
    extraCarriers.push(freshAttach.carrier)
    const resumedA = await freshAttach.view.request(acp.methods.agent.session.resume, {
      sessionId: sessionA, cwd: workspace,
    })
    expect(resumedA !== null && typeof resumedA === 'object', 'a fresh attach succeeds after the EOF retirement').toBe(true)
    await freshAttach.view.request(acp.methods.agent.session.close, { sessionId: sessionA })
    await releaseExtra(freshAttach.view, freshAttach.carrier)

    // The sibling B View was never polluted by A's lifecycle.
    const bCheckStart = workEvents(hostHandle).length
    const bCheck = await sibling.request(acp.methods.agent.session.prompt, {
      sessionId: sessionB, prompt: [{ type: 'text', text: 'asp-acp-b2' }],
    })
    expect(bCheck.stopReason, 'the sibling B View keeps working').toBe('end_turn')
    const bCheckWitness = await workEvent(hostHandle, bCheckStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionB
        && event.promptTag === 'asp-acp-b2', 'the sibling B second witness')
    assertOnlyMarker(bCheckWitness, 'B', 'sibling B second request', false, true)

    // ── A complete preset keeps its final composition authority: no append is
    //    claimed to be applied (Owner-accepted conformance limitation).
    const beforeMinimal = new Set(await scene.sessionIds())
    await submitTuiLine(tuiClient, '/new', 'the system-prompt TUI /new for minimal')
    const minimalId = await scene.waitForNewSessionId(beforeMinimal, 'the blank minimal root')
    await tuiClient.waitForSurfaceStatus(record => record.sessionOpen === true && record.openSessionId === minimalId,
      'the TUI mounted the minimal candidate')
    const actionId = `asp-preset-${randomUUID()}`
    const presetTemporary = `${controlPath}.tmp-${actionId}`
    writeFileSync(presetTemporary, JSON.stringify({
      actionId, action: 'select-preset', sessionId: minimalId, preset: 'minimal',
    }), { mode: 0o600 })
    renameSync(presetTemporary, controlPath)
    const presetControl = await fixtureHelpers.waitForC1WorkEvent(hostHandle.workloadRoot!,
      event => event.kind === 'acp-system-prompt-control' && event.actionId === actionId,
      'the official complete-preset select', 120_000)
    expect(presetControl.ok, 'the official preset select commits').toBe(true)
    expect(presetControl.preset, 'the selected preset is minimal').toBe('minimal')
    await scene.waitForSessionEvent(minimalId, 0,
      event => event.type === 'agent-preset/selected' && eventData(event).agentPreset === 'minimal',
      'the durable minimal preset selection')
    const completeView = await openRawView(scene, hostHandle, 'system-prompt-complete')
    extraViews.push(completeView.view)
    extraCarriers.push(completeView.carrier)
    await completeView.view.request(acp.methods.agent.session.resume, {
      sessionId: minimalId, cwd: workspace, systemPrompt: appendRequest('E'),
    })
    const completeStart = workEvents(hostHandle).length
    const completePrompt = await completeView.view.request(acp.methods.agent.session.prompt, {
      sessionId: minimalId, prompt: [{ type: 'text', text: 'asp-complete' }],
    })
    expect(completePrompt.stopReason, 'the complete-preset prompt end_turn').toBe('end_turn')
    const complete = await workEvent(hostHandle, completeStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === minimalId
        && event.promptTag === 'asp-complete', 'the complete-preset provider witness')
    assertOnlyMarker(complete, undefined, 'complete-preset request', false, false)
    expect(complete.harnessIdentity, 'the complete preset owns the final persona authority').toBe(false)
    expect(typeof complete.systemLength === 'number' && complete.systemLength > 0,
      'the complete preset still produces a real system request').toBe(true)
    await completeView.view.request(acp.methods.agent.session.close, { sessionId: minimalId })
    await releaseExtra(completeView.view, completeView.carrier)
    rmSync(controlPath, { force: true })
    // The preset flow mounted the blank minimal Session in the TUI. The Off
    // leg needs a real TUI on A, so disconnect it and attach a fresh one.
    await keepAndDisconnect(tuiClient, 'the system-prompt TUI after the preset flow')
    tui = undefined
    const offTuiHome = join(scene.workDir, 'system-prompt-off-tui-home')
    mkdirSync(offTuiHome, { recursive: true, mode: 0o700 })
    const offTui = await scene.startClient({
      label: 'system-prompt-off-tui',
      home: offTuiHome,
      cwd: workspace,
      sessionId: sessionA,
    })
    tui = offTui
    await waitForFrame(offTui, frame => frame.includes('❯'), 'the system-prompt Off-leg TUI composer')

    // ── Off retires the live contribution without disturbing the Host or the
    //    TUI; On serves a fresh View whose explicit append applies.
    const freshF = await openRawView(scene, hostHandle, 'system-prompt-off')
    extraViews.push(freshF.view)
    extraCarriers.push(freshF.carrier)
    const fStart = workEvents(hostHandle).length
    await freshF.view.request(acp.methods.agent.session.resume, {
      sessionId: sessionA, cwd: workspace, systemPrompt: appendRequest('F'),
    })
    await sendTuiPrompt(scene, offTui, sessionA, 'asp-tui-f', 'the F TUI turn')
    const fWitness = await workEvent(hostHandle, fStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionA
        && event.promptTag === 'asp-tui-f', 'the F provider witness')
    assertOnlyMarker(fWitness, 'F', 'F positive control request', false, true)
    const acpFStart = workEvents(hostHandle).length
    const acpF = await freshF.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA, prompt: [{ type: 'text', text: 'asp-acp-f' }],
    })
    expect(acpF.stopReason, 'the ACP F prompt end_turn').toBe('end_turn')
    const acpFWitness = await workEvent(hostHandle, acpFStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionA
        && event.promptTag === 'asp-acp-f', 'the ACP F provider witness')
    assertOnlyMarker(acpFWitness, 'F', 'ACP F request', false, true)
    expect(await scene.acpAccess(peer, false), 'the runtime ACP listener is disabled').toMatchObject({
      ok: true,
      status: 'disabled',
    })
    const mainOffTerminal = await freshF.carrier.waitTerminal(120_000)
    expect(['socket-close', 'transport-error'], 'the old carrier reached its real terminal')
      .toContain(mainOffTerminal.kind)
    const siblingOffTerminal = await siblingCarrier.waitTerminal(120_000)
    expect(['socket-close', 'transport-error'], 'the sibling delivery closed with the listener')
      .toContain(siblingOffTerminal.kind)
    await freshF.view.close()
    await sibling.close()
    await siblingCarrier.close()
    sibling = undefined
    siblingCarrier = undefined
    const offStart = workEvents(hostHandle).length
    await sendTuiPrompt(scene, offTui, sessionA, 'asp-tui-after-off', 'the TUI turn while ACP is off')
    const offWitness = await workEvent(hostHandle, offStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionA
        && event.promptTag === 'asp-tui-after-off', 'the while-off provider witness')
    assertOnlyMarker(offWitness, undefined, 'while-Off request', false, true)
    expect(await scene.acpAccess(peer, true), 'the runtime ACP listener is enabled again').toMatchObject({
      ok: true,
      status: 'enabled',
    })
    const freshG = await openRawView(scene, hostHandle, 'system-prompt-on')
    extraViews.push(freshG.view)
    extraCarriers.push(freshG.carrier)
    await freshG.view.request(acp.methods.agent.session.resume, {
      sessionId: sessionA, cwd: workspace, systemPrompt: appendRequest('G'),
    })
    const gStart = workEvents(hostHandle).length
    const gPrompt = await freshG.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA, prompt: [{ type: 'text', text: 'asp-after-off' }],
    })
    expect(gPrompt.stopReason, 'the post-On View serves a real turn').toBe('end_turn')
    const gWitness = await workEvent(hostHandle, gStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionA
        && event.promptTag === 'asp-after-off', 'the post-On provider witness')
    assertOnlyMarker(gWitness, 'G', 'post-On request', false, true)
    await freshG.view.request(acp.methods.agent.session.close, { sessionId: sessionA })
    await releaseExtra(freshG.view, freshG.carrier)
    expect(hostIdentity(await scene.hostStatus(hostHandle)), 'the same Host identity survived Off/On').toEqual(identityBefore)

    // ── A genuine cold Host keeps the canonical record, applies no abandoned
    //    append on a plain load, and applies an explicit resend exactly once.
    const canonicalBefore = (scene.sessionEvents(sessionA) ?? [])
      .filter(event => event.type === 'system/message')
      .map(event => ({ seq: Number(event.seq), json: JSON.stringify(event) }))
    expect(canonicalBefore.some(entry => entry.json.includes(markerOf('A'))),
      'the original canonical A record is present').toBe(true)
    await offTui.exitGracefully()
    tui = undefined
    await scene.finishEntry(peer)
    peer = undefined
    await scene.stopHost(hostHandle)
    host = undefined
    const coldHost = await scene.startHost({ scenario: 'acp-system-prompt' })
    host = coldHost
    const coldIdentity = hostIdentity(await scene.hostStatus(coldHost))
    expect(coldIdentity.hostPid, 'the cold Host is a new process').not.toBe(identityBefore.hostPid)
    expect(coldIdentity.instanceId, 'the cold Host is a new instance').not.toBe(identityBefore.instanceId)
    expect(coldIdentity.scopeId, 'the cold Host keeps the profile scope').toBe(identityBefore.scopeId)
    peer = await enableAcp(scene)
    const coldView = await openRawView(scene, coldHost, 'system-prompt-cold')
    extraViews.push(coldView.view)
    extraCarriers.push(coldView.carrier)
    await coldView.view.request(acp.methods.agent.session.load, {
      sessionId: sessionA, cwd: workspace, mcpServers: [], systemPrompt: null,
    })
    const coldStart = workEvents(coldHost).length
    const coldPrompt = await coldView.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA, prompt: [{ type: 'text', text: 'asp-cold-resume' }],
    })
    expect(coldPrompt.stopReason, 'the cold null resume serves a real turn').toBe('end_turn')
    const coldWitness = await workEvent(coldHost, coldStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionA
        && event.promptTag === 'asp-cold-resume', 'the cold resume provider witness')
    assertOnlyMarker(coldWitness, undefined, 'cold-resume request', false, true)
    const canonicalCold = (scene.sessionEvents(sessionA) ?? [])
      .filter(event => event.type === 'system/message'
        && canonicalBefore.some(entry => entry.seq === Number(event.seq)))
      .map(event => ({ seq: Number(event.seq), json: JSON.stringify(event) }))
    expect(canonicalCold, 'the cold Host preserves the original canonical system/message records')
      .toEqual(canonicalBefore)
    await coldView.view.request(acp.methods.agent.session.close, { sessionId: sessionA })
    await coldView.view.request(acp.methods.agent.session.load, {
      sessionId: sessionA, cwd: workspace, mcpServers: [], systemPrompt: appendRequest('I'),
    })
    const iStart = workEvents(coldHost).length
    const iPrompt = await coldView.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA, prompt: [{ type: 'text', text: 'asp-cold-resend' }],
    })
    expect(iPrompt.stopReason, 'the explicit cold resend serves a real turn').toBe('end_turn')
    const iWitness = await workEvent(coldHost, iStart,
      event => event.kind === 'acp-system-prompt-request' && event.sessionId === sessionA
        && event.promptTag === 'asp-cold-resend', 'the cold resend provider witness')
    assertOnlyMarker(iWitness, 'I', 'cold-resend request', false, true)
    expect(iWitness.markers?.A, 'the pre-restart append is never resurrected').toBe(0)
    await coldView.view.request(acp.methods.agent.session.close, { sessionId: sessionA })
    await releaseExtra(coldView.view, coldView.carrier)
    expect(hostIdentity(await scene.hostStatus(coldHost)), 'the cold Host survives the whole cold proof')
      .toEqual(coldIdentity)
    await scene.finishEntry(peer)
    peer = undefined
    await scene.stopHost(coldHost)
    host = undefined
    expect(await scene.sessionIds()).toContain(sessionA)
  } catch (error) {
    primaryError = error
  } finally {
    if (systemPromptHoldPath !== undefined) {
      try { releaseFile(systemPromptHoldPath) } catch (error) { cleanupErrors.push(asError(error)) }
    }
    try { await tui?.exitGracefully() } catch (error) { cleanupErrors.push(asError(error)) }
    try { await main?.close() } catch (error) { cleanupErrors.push(asError(error)) }
    try { await sibling?.close() } catch (error) { cleanupErrors.push(asError(error)) }
    for (const carrier of [mainCarrier, siblingCarrier]) {
      if (carrier === undefined) continue
      try { await carrier.close() } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const ownedCarrier of extraCarriers) {
      if (ownedCarrier.kind !== 'stdio') continue
      try { await ownedCarrier.endInput() } catch (error) { cleanupErrors.push(asError(error)) }
      try { await ownedCarrier.waitTerminal(60_000) } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const view of extraViews) {
      try { await view.close() } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const ownedCarrier of extraCarriers) {
      try { await ownedCarrier.close() } catch (error) { cleanupErrors.push(asError(error)) }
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
    primaryError === undefined ? 'ACP system prompt append case cleanup failed'
      : 'ACP system prompt append case and cleanup failed',
  )
})
