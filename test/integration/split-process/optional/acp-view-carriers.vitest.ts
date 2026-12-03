/**
 * Split-process optional anchors: the real ACP View carriers.
 *
 * One test drives the raw UDS carrier (one physical connection, two borrowed
 * Sessions, per-Slot model selection, approval/cancel isolation and runtime
 * Off/On); the other drives the public `acp stdio` command. Both reuse the one
 * narrow official SDK consumer; they never open a socket or spawn a process
 * themselves.
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import * as acp from '@agentclientprotocol/sdk'
import { expect, test } from 'vitest'

import { makeProjectRoot, waitForFrame } from '../../../support/split-process-skills-ui.ts'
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

function workEvents(host: SplitProcessHostHandle): WorkEvent[] {
  return fixtureHelpers.readC1WorkEvents(host.workloadRoot ?? '')
}

function holdPath(host: SplitProcessHostHandle): string {
  expect(host.holdReleasePath, 'the Host has no registered hold barrier').toBeTypeOf('string')
  return host.holdReleasePath!
}

function rehold(host: SplitProcessHostHandle): void {
  rmSync(holdPath(host), { force: true })
}

function releaseHold(host: SplitProcessHostHandle): void {
  writeFileSync(holdPath(host), 'release\n', { mode: 0o600, flag: 'wx' })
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

function requestHeaderModels(scene: SplitProcessScene, sessionId: string): string[] {
  return (scene.sessionEvents(sessionId) ?? [])
    .filter(event => event.type === 'request/header')
    .map(event => String(event.data?.header?.config?.model ?? ''))
}

function latestRequestHeaderModel(scene: SplitProcessScene, sessionId: string): string | undefined {
  return requestHeaderModels(scene, sessionId).at(-1)
}

interface HeldTurn {
  readonly attempt: number
  readonly boundary: number
  readonly turn: { turn: number; startIndex: number }
  readonly pending: Promise<{ ok: true; value: Record<string, any> } | { ok: false; error: unknown }>
}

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
  const attempt = workEvents(host)
    .filter(event => event.kind === 'long-turn-held' && event.sessionId === sessionId).length + 1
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
  expectPromptResponse = true,
): Promise<void> {
  releaseHold(host)
  await waitForWork(host,
    event => event.kind === 'long-turn-released' && event.sessionId === sessionId && event.attempt === held.attempt,
    `${label}: released Turn`)
  const end = await waitForTurnEnd(scene, sessionId, held.boundary, held.turn.turn, `${label}: Turn end`)
  expect(end.data?.reason?.kind, `${label}: completed Turn reason`).toBe('completed')
  const settled = await held.pending
  if (!settled.ok) throw settled.error
  if (expectPromptResponse) expect(settled.value.stopReason, `${label}: prompt stop reason`).toBe('end_turn')
}

async function expectRequestError(
  attempt: Promise<unknown>,
  dataCode: string,
  label: string,
  sessionId?: string,
): Promise<void> {
  try {
    const value = await attempt
    throw new Error(`${label}: the request unexpectedly succeeded: ${JSON.stringify(value)}`)
  } catch (error) {
    const failure = error as { code?: unknown; data?: Record<string, any> }
    const data = failure.data
    expect(data?.code, `${label}: stable business code`).toBe(dataCode)
    if (sessionId !== undefined) expect(data?.sessionId, `${label}: requested Session id`).toBe(sessionId)
  }
}

async function exitClient(client: SplitProcessClient, label: string): Promise<void> {
  await client.exitGracefully()
  const exit = await client.close()
  expect(exit.code, `${label}: native exit code`).toBe(0)
  expect(exit.signal, `${label}: native exit signal`).toBeNull()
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
  expect(initialized.protocolVersion, `${name}: ACP v1`).toBe(1)
  return { carrier, view }
}

const MODEL_PROVIDER = 'c1-qualification'
const MODEL_BASE = 'c1'
const MODEL_PRO = 'c1-pro'
const modelValue = (model: string): string => JSON.stringify([MODEL_PROVIDER, model])

test('one raw ACP connection keeps two Session Views model, approval and cancel ownership separate', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let peer: QualificationClientHandle | undefined
  let tuiA: SplitProcessClient | undefined
  let tuiB: SplitProcessClient | undefined
  const carriers: AcpCarrier[] = []
  const views: SplitAcpViewClient[] = []
  try {
    const host = await scene.startHost({ scenario: 'acp-interaction' })
    const hostIdentity = { ...host.ready.localHost }
    tuiA = await scene.startClient({ label: 'multi-tui-a', ...clientDirectories(scene, 'multi-tui-a') })
    await waitForFrame(tuiA, frame => frame.includes('❯'), 'TUI A composer')
    const beforeA = new Set(await scene.sessionIds())
    await tuiA.submit('c1-scene-seed')
    const sessionA = await scene.waitForNewSessionId(beforeA, 'multi Session A')
    await waitForUserMessage(scene, sessionA, 0, event => userText(event) === 'c1-scene-seed', 'multi A seed')
    await waitForTurnEnd(scene, sessionA, 0, undefined, 'multi A seed Turn end')
    const headerA = await scene.waitForHostSessionHeader(sessionA, 'multi A header')

    peer = await enableAcp(scene)
    const p = await openView(scene, host, 'multi-p')
    carriers.push(p.carrier)
    views.push(p.view)
    const otherCwd = makeProjectRoot(join(scene.workDir, 'multi-other-cwd'))
    const resumeA = await p.view.request(acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: otherCwd,
      mcpServers: [],
    })
    expect(resumeA, 'resume A is a legal object').not.toBeNull()
    expect(await scene.waitForHostSessionHeader(sessionA, 'multi A header after resume')).toEqual(headerA)

    const workspaceB = makeProjectRoot(join(scene.workDir, 'multi-workspace-b'))
    const createdB = await p.view.request(acp.methods.agent.session.new, { cwd: workspaceB, mcpServers: [] })
    const sessionB = String(createdB.sessionId)
    expect(sessionB, 'session B is distinct').not.toBe(sessionA)
    const headerB = await scene.waitForHostSessionHeader(sessionB, 'multi B header')
    tuiB = await scene.startClient({
      label: 'multi-tui-b',
      ...clientDirectories(scene, 'multi-tui-b'),
      sessionId: sessionB,
    })
    expect(tuiB.ready.openSessionId, 'TUI B attached to Session B').toBe(sessionB)
    await waitForFrame(tuiB, frame => frame.includes('❯'), 'TUI B composer')

    // ── Exact per-request route: each real request header names its own
    //    Session's model; the Host identity below stays one instance. ───────
    const routeA = await beginHeldTurn(scene, host, sessionA, 'multi-route-a', 'route A',
      () => p.view.request(acp.methods.agent.session.prompt, {
        sessionId: sessionA,
        prompt: [{ type: 'text', text: 'multi-route-a' }],
      }))
    await finishHeldTurn(scene, host, sessionA, routeA, 'route A')
    expect(latestRequestHeaderModel(scene, sessionA), 'Session A request header route').toBe(MODEL_BASE)
    expect(requestHeaderModels(scene, sessionA), 'Session A header was changed').not.toContain(MODEL_PRO)

    const routeB = await beginHeldTurn(scene, host, sessionB, 'multi-route-b', 'route B',
      () => p.view.request(acp.methods.agent.session.prompt, {
        sessionId: sessionB,
        prompt: [{ type: 'text', text: 'multi-route-b' }],
      }))
    await finishHeldTurn(scene, host, sessionB, routeB, 'route B')
    expect(latestRequestHeaderModel(scene, sessionB), 'Session B initial request header route').toBe(MODEL_BASE)

    // ── Per-slot model selection: only B changes; A and a new Session keep
    //    the real card default. ─────────────────────────────────────────────
    const modelOption = (createdB.configOptions ?? []).find((option: Record<string, any>) => option.id === 'model')
    expect(modelOption, 'Session B advertises the standard model option').toBeDefined()
    const selectionBoundary = scene.sessionEvents(sessionB)?.length ?? 0
    const setModel = await p.view.request(acp.methods.agent.session.setConfigOption, {
      sessionId: sessionB,
      configId: 'model',
      value: modelValue(MODEL_PRO),
    })
    expect(setModel, 'the model config write returned a legal object').not.toBeNull()
    const selection = await scene.waitForSessionEvent(sessionB, selectionBoundary,
      event => event.type === 'model/selection' && event.data?.model === MODEL_PRO,
      'Session B model/selection')
    expect(selection.data?.provider, 'Session B selected provider').toBe(MODEL_PROVIDER)
    const configUpdate = await p.view.waitForUpdate(sessionB,
      update => update.update?.sessionUpdate === 'config_option_update',
      'Session B config_option_update')
    const updatedOptions = Array.isArray(configUpdate.update?.configOptions)
      ? configUpdate.update.configOptions
      : []
    const updatedModel = updatedOptions.find((option: Record<string, any>) => option.id === 'model')
    expect(updatedModel?.currentValue, 'the full B config carries the selected model').toBe(modelValue(MODEL_PRO))
    expect(p.view.updates(sessionA).filter(update => update.update?.sessionUpdate === 'config_option_update'),
      'Session A received Session B config update').toHaveLength(0)

    const proTurn = await beginHeldTurn(scene, host, sessionB, 'multi-pro-turn', 'B pro Turn',
      () => p.view.request(acp.methods.agent.session.prompt, {
        sessionId: sessionB,
        prompt: [{ type: 'text', text: 'multi-pro-turn' }],
      }))
    await finishHeldTurn(scene, host, sessionB, proTurn, 'B pro Turn')
    expect(latestRequestHeaderModel(scene, sessionB), 'Session B next real request header route').toBe(MODEL_PRO)

    const a2 = await beginHeldTurn(scene, host, sessionA, 'multi-a-after-b', 'A after B model change',
      () => p.view.request(acp.methods.agent.session.prompt, {
        sessionId: sessionA,
        prompt: [{ type: 'text', text: 'multi-a-after-b' }],
      }))
    await finishHeldTurn(scene, host, sessionA, a2, 'A after B model change')
    expect(latestRequestHeaderModel(scene, sessionA), 'Session A route changed by Session B').toBe(MODEL_BASE)
    expect(requestHeaderModels(scene, sessionA), 'Session A header followed Session B').not.toContain(MODEL_PRO)

    // ── Approval isolation: B stays held while A completes, then B settles;
    //    each decision is bound to its own official asked pair and callId. ───
    const bApprovalBoundary = scene.sessionEvents(sessionB)?.length ?? 0
    const bApproval = p.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionB,
      prompt: [{ type: 'text', text: 'po3b-approval multi-b' }],
    }).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    )
    const bPermission = await p.view.waitForPermission(sessionB,
      request => !request.settled, 'B reverse approval')
    const bCall = await scene.waitForSessionEvent(sessionB, bApprovalBoundary,
      event => event.type === 'tool/call' && event.data?.name === 'bash', 'B approval tool/call')
    const bCallId = String(bCall.data?.callId)
    expect(bPermission.toolCallId, 'B reverse approval carries the exact call id').toBe(bCallId)
    const bAsked = await scene.waitForSessionEvent(sessionB, bApprovalBoundary,
      event => event.type === 'approval/asked', 'B approval/asked')

    const aApprovalBoundary = scene.sessionEvents(sessionA)?.length ?? 0
    const aApproval = p.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: 'po3b-approval multi-a' }],
    }).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    )
    const aPermission = await p.view.waitForPermission(sessionA,
      request => !request.settled, 'A reverse approval')
    const aCall = await scene.waitForSessionEvent(sessionA, aApprovalBoundary,
      event => event.type === 'tool/call' && event.data?.name === 'bash', 'A approval tool/call')
    const aCallId = String(aCall.data?.callId)
    expect(aPermission.toolCallId, 'A reverse approval carries the exact call id').toBe(aCallId)
    expect(aCallId, 'A and B shared one approval call id').not.toBe(bCallId)
    expect((await tuiA.text()).includes('[y] Allow once'), 'the ACP-owned A approval reached the TUI').toBe(false)
    aPermission.settle('allow-once')
    const aSettled = await aApproval
    expect(aSettled.ok && aSettled.value.stopReason, 'A allowed approval Turn completes').toBe('end_turn')
    const aResult = await scene.waitForSessionEvent(sessionA, aApprovalBoundary,
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === String(aCall.data?.callId),
      'A allowed tool/result')
    expect(Boolean(aResult.data?.message?.isError), 'A allow produced a successful tool').toBe(false)
    const aTurnEnd = await waitForTurnEnd(scene, sessionA, aApprovalBoundary, undefined, 'A approval Turn end')
    expect(aTurnEnd.data?.reason?.kind, 'A approval Turn completed').toBe('completed')
    const aAsked = await scene.waitForSessionEvent(sessionA, aApprovalBoundary,
      event => event.type === 'approval/asked', 'A approval/asked')
    const aDecided = await scene.waitForSessionEvent(sessionA, aApprovalBoundary,
      event => event.type === 'approval/decided' && event.data?.id === aAsked.data?.id,
      'A approval/decided')
    expect(aDecided.data?.outcome, 'A decision is allowed-once').toBe('allowed-once')
    const bEventsBeforeSettle = (scene.sessionEvents(sessionB) ?? []).slice(bApprovalBoundary)
    expect(bEventsBeforeSettle.some(event => event.type === 'tool/result'
      && String(event.data?.message?.toolCallId) === bCallId), 'B settled its tool before its own decision').toBe(false)
    expect(bEventsBeforeSettle.some(event => event.type === 'approval/decided'
      && event.data?.id === bAsked.data?.id), 'B received a decision before its answer').toBe(false)
    expect(bEventsBeforeSettle.some(event => event.type === 'turn/end'
      && event.data?.turn === bCall.data?.turn), 'B Turn ended before its answer').toBe(false)
    bPermission.settle('reject-once')
    const bSettled = await bApproval
    expect(bSettled.ok && bSettled.value.stopReason, 'B rejected approval Turn completes').toBe('end_turn')
    const bResult = await scene.waitForSessionEvent(sessionB, bApprovalBoundary,
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === String(bCall.data?.callId),
      'B rejected tool/result')
    expect(Boolean(bResult.data?.message?.isError), 'B reject produced a tool error').toBe(true)
    const bDecided = await scene.waitForSessionEvent(sessionB, bApprovalBoundary,
      event => event.type === 'approval/decided' && event.data?.id === bAsked.data?.id,
      'B approval/decided')
    expect(bDecided.data?.outcome, 'B decision is rejected').toBe('rejected')
    const bTurnEnd = await waitForTurnEnd(scene, sessionB, bApprovalBoundary, undefined, 'B approval Turn end')
    expect(bTurnEnd.data?.reason?.kind, 'B approval Turn completed').toBe('completed')
    const aAnswer = await scene.waitForSessionEvent(sessionA, aApprovalBoundary,
      event => event.type === 'assistant/message'
        && assistantText(event).includes(`po3b answer acp-po3b-${sessionA}`),
      'A approval answer')
    expect(assistantText(aAnswer), 'A answer isolated').toContain(`po3b answer acp-po3b-${sessionA}`)
    const bAnswer = await scene.waitForSessionEvent(sessionB, bApprovalBoundary,
      event => event.type === 'assistant/message'
        && assistantText(event).includes(`po3b answer acp-po3b-${sessionB}`),
      'B approval answer')
    expect(assistantText(bAnswer), 'B answer isolated').toContain(`po3b answer acp-po3b-${sessionB}`)
    expect(p.view.permissionRequests(sessionA), 'A approval count').toHaveLength(1)
    expect(p.view.permissionRequests(sessionB), 'B approval count').toHaveLength(1)
    const aChunks = p.view.updates(sessionA)
      .filter(update => update.update?.sessionUpdate === 'agent_message_chunk')
      .map(update => String(update.update?.content?.text ?? '')).join('')
    const bChunks = p.view.updates(sessionB)
      .filter(update => update.update?.sessionUpdate === 'agent_message_chunk')
      .map(update => String(update.update?.content?.text ?? '')).join('')
    expect(aChunks, 'A updates carry A output').toContain(`po3b answer acp-po3b-${sessionA}`)
    expect(aChunks, 'A updates leaked B output').not.toContain(sessionB)
    expect(bChunks, 'B updates carry B output').toContain(`po3b answer acp-po3b-${sessionB}`)
    expect(bChunks, 'B updates leaked A output').not.toContain(sessionA)
    // Cumulative installed routing after config, both actual approvals and both
    // outputs: the raw update and reverse-request sets may contain only A/B.
    const rawUpdateSessions = new Set(p.view.updates().map(update => update.sessionId))
    for (const sessionId of rawUpdateSessions) {
      expect([sessionA, sessionB].includes(sessionId), `unknown Session ${sessionId} received an update`).toBe(true)
    }
    expect(rawUpdateSessions, 'the raw update stream lost one real View').toEqual(new Set([sessionA, sessionB]))
    const rawPermissionSessions = new Set(p.view.permissionRequests().map(request => request.sessionId))
    for (const sessionId of rawPermissionSessions) {
      expect([sessionA, sessionB].includes(sessionId), `unknown Session ${sessionId} received a reverse request`).toBe(true)
    }
    expect(rawPermissionSessions, 'the reverse-request stream lost one real View').toEqual(new Set([sessionA, sessionB]))

    // ── B running cancel is scoped: A's durable facts are untouched and the
    //    real TUI A still runs a full Turn afterwards. ──────────────────────
    const cancelBoundary = scene.sessionEvents(sessionB)?.length ?? 0
    const aBeforeCancel = scene.sessionEvents(sessionA)
    const cancelTurn = await beginHeldTurn(scene, host, sessionB, 'multi-cancel-b', 'B cancel Turn',
      () => p.view.request(acp.methods.agent.session.prompt, {
        sessionId: sessionB,
        prompt: [{ type: 'text', text: 'multi-cancel-b' }],
      }))
    await p.view.notify(acp.methods.agent.session.cancel, { sessionId: sessionB })
    const cancelled = await cancelTurn.pending
    if (!cancelled.ok) throw cancelled.error
    expect(cancelled.value.stopReason, 'the scoped cancel answers cancelled').toBe('cancelled')
    const aborted = await waitForTurnEnd(scene, sessionB, cancelBoundary, cancelTurn.turn.turn, 'B cancelled Turn end')
    expect(aborted.data?.reason?.kind, 'the cancelled Turn is the official user aborted terminal').toBe('aborted')
    expect(aborted.data?.reason?.reason?.kind).toBe('user')
    expect(scene.sessionEvents(sessionA), 'B cancel mutated Session A').toEqual(aBeforeCancel)
    const tuiAfterCancel = await beginHeldTurn(scene, host, sessionA, 'multi-tui-after-b-cancel', 'TUI A after B cancel',
      () => tuiA!.submit('multi-tui-after-b-cancel'))
    await finishHeldTurn(scene, host, sessionA, tuiAfterCancel, 'TUI A after B cancel', false)
    await waitForFrame(tuiA, frame => frame.includes('po3b answer 3'), 'TUI A painted its own Turn after the B cancel')

    // ── Close A releases only its View; B keeps working; ownership is exact. ─
    const q = await openView(scene, host, 'multi-q')
    carriers.push(q.carrier)
    views.push(q.view)
    await expectRequestError(q.view.request(acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: otherCwd,
      mcpServers: [],
    }), 'LOCAL_ACP_VIEW_ALREADY_ATTACHED', 'Q conflicts with P on A')
    expect(await p.view.request(acp.methods.agent.session.close, { sessionId: sessionA }),
      'P closes only its A View').toEqual({})
    const reattached = await p.view.request(acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: otherCwd,
      mcpServers: [],
    })
    expect(reattached, 'P reattached A').not.toBeNull()
    await expectRequestError(q.view.request(acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: otherCwd,
      mcpServers: [],
    }), 'LOCAL_ACP_VIEW_ALREADY_ATTACHED', 'Q still conflicts after the A reattach')
    const bAfterClose = await beginHeldTurn(scene, host, sessionB, 'multi-b-after-a-close', 'B after A close',
      () => p.view.request(acp.methods.agent.session.prompt, {
        sessionId: sessionB,
        prompt: [{ type: 'text', text: 'multi-b-after-a-close' }],
      }))
    await finishHeldTurn(scene, host, sessionB, bAfterClose, 'B after A close')

    // ── Runtime Off: P and Q physical terminals; Host/TUI/Sessions survive. ─
    const bDurableBeforeOff = scene.sessionEvents(sessionB)
    expect(await scene.acpAccess(peer, false), 'runtime Off').toMatchObject({ ok: true, status: 'disabled' })
    const pTerminal = await p.carrier.waitTerminal(120_000)
    const qTerminal = await q.carrier.waitTerminal(120_000)
    expect(pTerminal.kind, 'the P socket reached its real terminal').toBe('socket-close')
    expect(qTerminal.kind, 'the Q socket reached its real terminal').toBe('socket-close')
    await p.view.connection.closed.catch(() => undefined)
    await q.view.connection.closed.catch(() => undefined)
    const status = await scene.hostStatus(host)
    expect(status.localHost.hostPid, 'Off replaced the Host').toBe(hostIdentity.hostPid)
    expect(scene.sessionEvents(sessionB), 'Off mutated the durable Session B').toEqual(bDurableBeforeOff)
    await waitForFrame(tuiA, frame => frame.includes('❯'), 'TUI A survived the runtime Off')
    await waitForFrame(tuiB, frame => frame.includes('❯'), 'TUI B survived the runtime Off')

    // ── On again: a fresh SDK connection resumes A/B and really prompts B. ──
    expect(await scene.acpAccess(peer, true), 'runtime On').toMatchObject({ ok: true, status: 'enabled' })
    const fresh = await openView(scene, host, 'multi-fresh')
    carriers.push(fresh.carrier)
    views.push(fresh.view)
    const freshA = await fresh.view.request(acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: otherCwd,
      mcpServers: [],
    })
    const freshB = await fresh.view.request(acp.methods.agent.session.resume, {
      sessionId: sessionB,
      cwd: workspaceB,
      mcpServers: [],
    })
    expect(freshA, 'fresh A resume is legal').not.toBeNull()
    expect(freshB, 'fresh B resume is legal').not.toBeNull()
    const bFinal = await beginHeldTurn(scene, host, sessionB, 'multi-b-final', 'fresh B Turn',
      () => fresh.view.request(acp.methods.agent.session.prompt, {
        sessionId: sessionB,
        prompt: [{ type: 'text', text: 'multi-b-final' }],
      }))
    await finishHeldTurn(scene, host, sessionB, bFinal, 'fresh B Turn')
    await fresh.view.waitForUpdate(sessionB,
      update => update.update?.sessionUpdate === 'agent_message_chunk',
      'the fresh B Turn projected its answer')
    expect(await fresh.view.request(acp.methods.agent.session.close, { sessionId: sessionA }),
      'fresh closes A').toEqual({})
    expect(await fresh.view.request(acp.methods.agent.session.close, { sessionId: sessionB }),
      'fresh closes B').toEqual({})

    await exitClient(tuiB, 'TUI B')
    tuiB = undefined
    await exitClient(tuiA, 'TUI A')
    tuiA = undefined
    for (const value of views.splice(0)) await value.close().catch(() => undefined)
    await scene.finishEntry(peer)
    peer = undefined
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    for (const view of views.splice(0)) await view.close().catch(() => undefined)
    for (const carrier of carriers.splice(0)) await carrier.close().catch(() => undefined)
    if (peer !== undefined) {
      try { await scene.finishEntry(peer) } catch { /* the Scene backstop owns the refuse path */ }
    }
    for (const client of [tuiB, tuiA]) {
      if (client === undefined) continue
      try { await exitClient(client, 'multi TUI') } catch { /* the Scene backstop owns the refuse path */ }
    }
    await disposeScene(scene, primary, 'ACP multi View')
  }
})

test('the public stdio bridge serves shared Views, cancellation and an orderly real EOF', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let peer: QualificationClientHandle | undefined
  let tuiA: SplitProcessClient | undefined
  let tuiB: SplitProcessClient | undefined
  let bridge: AcpCarrier | undefined
  let view: SplitAcpViewClient | undefined
  try {
    const host = await scene.startHost({ scenario: 'acp-interaction' })
    const hostIdentity = { ...host.ready.localHost }
    peer = await enableAcp(scene)
    tuiA = await scene.startClient({ label: 'stdio-tui-a', ...clientDirectories(scene, 'stdio-tui-a') })
    await waitForFrame(tuiA, frame => frame.includes('❯'), 'TUI A composer')
    const beforeA = new Set(await scene.sessionIds())
    await tuiA.submit('c1-scene-seed')
    const sessionA = await scene.waitForNewSessionId(beforeA, 'stdio Session A')
    await waitForUserMessage(scene, sessionA, 0, event => userText(event) === 'c1-scene-seed', 'stdio A seed')
    await scene.waitForSessionEvent(sessionA, 0, event => event.type === 'turn/end', 'stdio A seed Turn end')
    const headerA = await scene.waitForHostSessionHeader(sessionA, 'stdio A header')

    // The Scene's own Darwin ACP-root cleanup proof is captured from the real
    // endpoint observation used by every ACP Scene; this short-lived raw carrier
    // claims no business fact and is closed immediately.
    const endpointObservation = await scene.openAcpRaw(host)
    await endpointObservation.close()

    // ── The public `dsh --profile pi-tui acp stdio` child is the real carrier. ─
    bridge = await scene.openAcpStdio(host)
    view = new SplitAcpViewClient(bridge, { name: 'acp-stdio-view' })
    const initialized = await view.initialize()
    expect(initialized.protocolVersion, 'the public bridge speaks ACP v1').toBe(1)
    expect(initialized.agentInfo?.name, 'the installed agentInfo name').toBe('dsh-pi-tui')
    expect(initialized.agentInfo?.version, 'the installed agentInfo version').toBe(scene.scope.bundleVersion)
    const otherCwd = makeProjectRoot(join(scene.workDir, 'stdio-other-cwd'))
    const resumeA = await view.request(acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: otherCwd,
      mcpServers: [],
    })
    expect(resumeA, 'the public View resumes a legal object').not.toBeNull()
    expect(view.updates(sessionA).filter(update =>
      ['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update']
        .includes(String(update.update?.sessionUpdate))), 'resume replayed history over the public bridge').toHaveLength(0)
    expect(await scene.waitForHostSessionHeader(sessionA, 'stdio A header after resume')).toEqual(headerA)

    // ── A real bash approval is answered ONLY through the public connection. ─
    const approvalBoundary = scene.sessionEvents(sessionA)?.length ?? 0
    const approvalPrompt = view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: 'po3b-approval stdio-a' }],
    }).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    )
    const permission = await view.waitForPermission(sessionA, request => !request.settled, 'stdio A approval')
    expect(permission.options.map(option => option.kind).sort(), 'the public approval options are the fixed one-shots')
      .toEqual(['allow_once', 'reject_once'])
    const call = await scene.waitForSessionEvent(sessionA, approvalBoundary,
      event => event.type === 'tool/call' && event.data?.name === 'bash', 'stdio A approval tool/call')
    expect(permission.toolCallId, 'the reverse approval is keyed by the exact call id').toBe(String(call.data?.callId))
    expect((await tuiA.text()).includes('[y] Allow once'), 'the ACP-owned approval reached the TUI').toBe(false)
    permission.settle('allow-once')
    const approvalSettled = await approvalPrompt
    if (!approvalSettled.ok) throw approvalSettled.error
    expect(approvalSettled.value.stopReason, 'the public approval Turn stop reason').toBe('end_turn')
    const result = await scene.waitForSessionEvent(sessionA, approvalBoundary,
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === String(call.data?.callId),
      'stdio A approval tool/result')
    expect(Boolean(result.data?.message?.isError), 'the allowed tool succeeded').toBe(false)
    const callArguments = String(call.data?.arguments ?? '')
    expect(callArguments, 'the approval command targets the exact marker').toContain(`po3b-ask-${sessionA}.marker`)
    await scene.waitForSessionEvent(sessionA, approvalBoundary,
      event => event.type === 'turn/end', 'stdio A approval Turn end')
    expect(existsSync(join(host.workloadRoot!, `po3b-ask-${sessionA}.marker`)),
      'the allowed harmless command was executed once').toBe(true)
    const ordered = view.updates()
    expect(ordered.every(update => update.sessionId === sessionA), 'every public update at this cut belongs to Session A').toBe(true)
    expect(ordered.filter(update => update.update?.sessionUpdate === 'agent_message_chunk').length,
      'the public bridge delivered the answer as standard chunks').toBeGreaterThan(0)

    // ── Closing only A's View leaves the TUI writing the same Session. ───────
    expect(await view.request(acp.methods.agent.session.close, { sessionId: sessionA }),
      'the public View close is the standard empty object').toEqual({})
    const tuiTurn = await beginHeldTurn(scene, host, sessionA, 'stdio-tui-after-close', 'TUI after public close',
      () => tuiA!.submit('stdio-tui-after-close'))
    await finishHeldTurn(scene, host, sessionA, tuiTurn, 'TUI after public close', false)
    await waitForFrame(tuiA, frame => frame.includes('po3b answer 1'), 'TUI painted its answer after the public View close')

    // ── The same public connection creates Session B in another Workspace,
    //    and a real TUI mounts that exact id. ───────────────────────────────
    const workspaceB = makeProjectRoot(join(scene.workDir, 'stdio-workspace-b'))
    const createdB = await view.request(acp.methods.agent.session.new, { cwd: workspaceB, mcpServers: [] })
    const sessionB = String(createdB.sessionId)
    const headerB = await scene.waitForHostSessionHeader(sessionB, 'stdio B header')
    expect((headerB as Record<string, any>).cwd, 'Session B canonical cwd').toBe(workspaceB)
    tuiB = await scene.startClient({
      label: 'stdio-tui-b',
      ...clientDirectories(scene, 'stdio-tui-b'),
      sessionId: sessionB,
    })
    expect(tuiB.ready.openSessionId, 'TUI B mounted the public-created Session').toBe(sessionB)
    await waitForFrame(tuiB, frame => frame.includes('❯'), 'TUI B composer')

    // ── A fresh held prompt on B, cancelled through the real stdin, reaches
    //    the exact user-aborted terminal over the same public connection. ───
    const bTurn = await beginHeldTurn(scene, host, sessionB, 'stdio-cancel-b', 'public B cancel',
      () => view!.request(acp.methods.agent.session.prompt, {
        sessionId: sessionB,
        prompt: [{ type: 'text', text: 'stdio-cancel-b' }],
      }))
    await view.notify(acp.methods.agent.session.cancel, { sessionId: sessionB })
    const cancelled = await bTurn.pending
    if (!cancelled.ok) throw cancelled.error
    expect(cancelled.value.stopReason, 'the public cancel answers cancelled').toBe('cancelled')
    const aborted = await scene.waitForSessionEvent(sessionB, bTurn.boundary,
      event => event.type === 'turn/end' && event.data?.turn === bTurn.turn.turn, 'public B cancelled Turn end')
    expect(aborted.data?.reason?.kind, 'the public cancel reached the user-aborted terminal').toBe('aborted')
    expect(aborted.data?.reason?.reason?.kind).toBe('user')
    expect(await view.request(acp.methods.agent.session.close, { sessionId: sessionB }),
      'Session B public View close').toEqual({})
    // The same public connection still holds A; a resumed metadata reply is a
    // legal object, never a history replay.
    const keepA = await view.request(acp.methods.agent.session.resume, {
      sessionId: sessionA,
      cwd: otherCwd,
      mcpServers: [],
    })
    expect(keepA, 'a reattach reply is a legal object').not.toBeNull()

    // ── Public stdin EOF: the single reader drains to the real child exit. ──
    await bridge.endInput()
    const terminal = await bridge.waitTerminal(180_000)
    expect(terminal.kind, 'the public command reaches its real exit terminal').toBe('exit')
    expect(terminal.code, 'the orderly public EOF exits 0').toBe(0)
    expect(terminal.signal, 'the orderly public EOF has no signal').toBeNull()
    const wire = terminal.facts?.wire
    expect(wire?.complete, 'the public stdout drained to EOF').toBe(true)
    expect(wire?.valid, 'the public stdout is complete NDJSON JSON-RPC').toBe(true)
    expect(wire?.frames, 'the public stdout carried real ACP frames').toBeGreaterThan(0)
    await view.connection.closed.catch(() => undefined)

    // ── The Host and the TUI survive the public terminal and still work. ────
    const status = await scene.hostStatus(host)
    expect(status.localHost.hostPid, 'the public EOF replaced the Host').toBe(hostIdentity.hostPid)
    expect(status.localHost.instanceId, 'the public EOF changed the Host instance').toBe(hostIdentity.instanceId)
    const finalTurn = await beginHeldTurn(scene, host, sessionA, 'stdio-final-tui', 'final TUI work',
      () => tuiA!.submit('stdio-final-tui'))
    await finishHeldTurn(scene, host, sessionA, finalTurn, 'final TUI work', false)
    await waitForFrame(tuiA, frame => frame.includes('po3b answer 2'), 'the TUI painted its final answer')
    await waitForFrame(tuiB, frame => frame.includes('❯'), 'TUI B survived the public terminal')
    await exitClient(tuiB, 'stdio TUI B')
    tuiB = undefined
    await exitClient(tuiA, 'stdio TUI A')
    tuiA = undefined
    await scene.finishEntry(peer)
    peer = undefined
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    if (view !== undefined) await view.close().catch(() => undefined)
    if (bridge !== undefined) {
      await bridge.close().catch(() => undefined)
      await bridge.waitTerminal(180_000).catch(() => undefined)
    }
    if (peer !== undefined) {
      try { await scene.finishEntry(peer) } catch { /* the Scene backstop owns the refuse path */ }
    }
    for (const client of [tuiB, tuiA]) {
      if (client === undefined) continue
      try { await exitClient(client, 'stdio TUI') } catch { /* the Scene backstop owns the refuse path */ }
    }
    await disposeScene(scene, primary, 'ACP public stdio View')
  }
})
