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

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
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

async function expectSettledCode(
  settled: { ok: true; value: Record<string, any> } | { ok: false; error: unknown },
  dataCode: string,
  label: string,
): Promise<void> {
  expect(settled.ok, `${label}: the request unexpectedly succeeded`).toBe(false)
  const data = (settled as { error?: { data?: Record<string, any> } }).error?.data
  expect(data?.code, `${label}: stable business code`).toBe(dataCode)
}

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
    const header = (await scene.waitForHostSessionHeader(sessionId, 'settle Session header')) as Record<string, any>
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

    // A TUI-origin physical EOF releases ONLY the idle View claim; the running
    // TUI Turn keeps its exact attempt and completes.
    const foreignHeld = await beginHeldTurn(scene, host, sessionId, 'acp-eof-held-tui', 'TUI-origin EOF held Turn',
      () => client!.submit('acp-eof-held-tui'))
    expect(existsSync(holdPath(host)), 'the EOF release file does not exist before the terminal').toBe(false)
    await q.carrier.close()
    await q.view.connection.closed.catch(() => undefined)
    const qTerminal = await q.carrier.waitTerminal(120_000)
    expect(qTerminal.kind, 'the TUI-origin EOF is a real socket terminal').toBe('socket-close')

    // A fresh connection attaches the SAME Session while that Turn is still
    // running: the EOF released only the View claim, never the Agent Turn.
    const r = await openView(scene, host, 'settle-r')
    spare.push(r.carrier)
    const deadline = Date.now() + 60_000
    for (;;) {
      try {
        const rResume = await r.view.request(acp.methods.agent.session.resume, {
          sessionId,
          cwd: header.cwd,
          mcpServers: [],
        })
        expectObjectResponse(rResume, 'post-EOF fresh resume')
        break
      } catch (error) {
        const data = (error as { data?: Record<string, any> }).data
        if (data?.code !== 'LOCAL_ACP_VIEW_ALREADY_ATTACHED') throw error
        if (Date.now() >= deadline) throw error
        await sleep(100)
      }
    }
    const beforeRelease = (scene.sessionEvents(sessionId) ?? []).slice(foreignHeld.boundary)
    expect(beforeRelease.some(event => event.type === 'turn/end'),
      'the physical EOF cancelled the running TUI Turn').toBe(false)
    const openedHeader = await scene.waitForHostSessionHeader(sessionId, 'Session header after TUI-origin EOF')
    expect(openedHeader, 'the EOF reattach changed the durable header').toEqual(header)

    // Only now the held Turn is released; the original exact attempt completes
    // and the TUI keeps its exact Session.
    await finishHeldTurn(scene, host, sessionId, foreignHeld, 'TUI-origin EOF held Turn')
    await waitForFrame(client, frame => frame.includes(`po3b answer ${String(foreignHeld.attempt)}`),
      'the TUI painted its completed Turn')
    await client.waitForSurfaceStatus(record => record.sessionOpen === true
      && record.openSessionId === sessionId && record.surfaceMounted === true,
    'the TUI still holds the original Session')

    // The recovered View's exact next prompt is the following Turn, not a
    // resurrected old generation.
    const nextHeld = await beginHeldTurn(scene, host, sessionId, 'acp-eof-after', 'post-EOF ACP prompt',
      () => r.view.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: 'acp-eof-after' }],
      }))
    await finishHeldTurn(scene, host, sessionId, nextHeld, 'post-EOF ACP prompt')
    const next = await expectPendingOk(nextHeld, 'post-EOF ACP prompt')
    expect(next.stopReason, 'post-EOF prompt stop reason').toBe('end_turn')
    expect(nextHeld.turn.turn, 'post-EOF Turn follows the original held Turn').toBe(foreignHeld.turn.turn + 1)
    const nextAnswer = await scene.waitForSessionEvent(sessionId, nextHeld.boundary,
      event => event.type === 'assistant/message'
        && assistantText(event).includes(`po3b answer ${String(nextHeld.attempt)}`),
      'post-EOF committed answer')
    expect(nextAnswer.data?.turn, 'post-EOF Turn identity').toBe(nextHeld.turn.turn)
    expect(r.view.updates(sessionId).some(update => update.update?.sessionUpdate === 'agent_message_chunk'),
      'the fresh ACP generation delivered the new Turn output').toBe(true)
    await waitForFrame(client, frame => !frame.includes('[y] Allow once'),
      'the EOF never painted an approval sheet for the dead View')
    expect(await r.view.request(acp.methods.agent.session.close, { sessionId }),
      'the recovered View closes').toEqual({})
    await r.view.close()
    await r.carrier.close()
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
