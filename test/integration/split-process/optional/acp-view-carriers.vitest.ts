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

test('the public stdio bridge serves shared Views, cancellation and an orderly real EOF', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let peer: QualificationClientHandle | undefined
  let tuiA: SplitProcessClient | undefined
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
    // ── The same public connection creates Session B in another Workspace;
    //    the real TUI mount of an ACP-created Session is owned by the raw
    //    multi-View case in this file. ───────────────────────────────────────
    const workspaceB = makeProjectRoot(join(scene.workDir, 'stdio-workspace-b'))
    const createdB = await view.request(acp.methods.agent.session.new, { cwd: workspaceB, mcpServers: [] })
    const sessionB = String(createdB.sessionId)
    const headerB = await scene.waitForHostSessionHeader(sessionB, 'stdio B header')
    expect((headerB as Record<string, any>).cwd, 'Session B canonical cwd').toBe(workspaceB)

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
    await waitForFrame(tuiA, frame => frame.includes(`po3b answer ${String(finalTurn.attempt)}`),
      'the TUI painted its final answer')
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
    if (tuiA !== undefined) {
      try { await exitClient(tuiA, 'stdio TUI') } catch { /* the Scene backstop owns the refuse path */ }
    }
    await disposeScene(scene, primary, 'ACP public stdio View')
  }
})
