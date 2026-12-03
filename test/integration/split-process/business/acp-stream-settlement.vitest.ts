/**
 * Split-process business anchor: real ACP transient stream settlement.
 *
 * Two real ACP v1 SDK connections borrow two distinct Host Sessions from one
 * packed Host. The controlled provider streams its first delta and is then
 * held, so the test observes the exact pre-commit window, then the durable
 * commit and terminal; a rewritten attempt must fail closed, and the sibling
 * connection must never observe the other Session's content.
 */

import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
import { SplitAcpViewClient } from '../../../support/split-acp-view-client.ts'

type WorkEvent = Record<string, any>

const fixtureHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  waitForC1WorkEvent(
    root: string,
    predicate: (event: WorkEvent) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<WorkEvent>
}

const CONTENT_UPDATE_KINDS = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'user_message_chunk'])
const CONTENT_KINDS = new Set(['agent_message_chunk', 'agent_thought_chunk'])

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block: Record<string, any>) => block?.type === 'text' && typeof block.text === 'string')
    .map((block: Record<string, any>) => String(block.text))
    .join('')
}

function assistantText(events: SessionEvent[], turn: number): string {
  return events
    .filter(event => event.type === 'assistant/message' && event.data?.turn === turn)
    .map(event => contentText(event.data?.message?.content))
    .join('')
}

function userText(event: SessionEvent | undefined): string {
  return contentText(event?.data?.content)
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
  label: string,
  options: { observeIncoming?: (message: Record<string, any>) => void } = {},
): Promise<{ carrier: AcpCarrier; view: SplitAcpViewClient }> {
  const carrier = await scene.openAcpRaw(host)
  const view = new SplitAcpViewClient(carrier, { name: label, ...options })
  const initialized = await view.initialize()
  expect(initialized.protocolVersion, `${label}: ACP v1`).toBe(1)
  return { carrier, view }
}

interface ClaimedPrompt {
  readonly start: number
  readonly requestId: string
  readonly messageId: string
  readonly turn: number
  readonly pending: Promise<{ ok: true; value: Record<string, any> } | { ok: false; error: unknown }>
}

async function startPrompt(
  scene: SplitProcessScene,
  view: SplitAcpViewClient,
  sessionId: string,
  text: string,
  label: string,
): Promise<ClaimedPrompt> {
  const start = scene.sessionEvents(sessionId)?.length ?? 0
  const pending = view.request(acp.methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: 'text', text }],
  }).then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }))
  const inserted = await scene.waitForSessionEvent(sessionId, start, event => event.type === 'agent/inbox/spliced'
    && Array.isArray(event.data?.inserted)
    && event.data.inserted.some((message: Record<string, any>) => message?.source?.kind === 'user'
      && contentText(message.content) === text), `${label}: authored insertion`)
  const admitted = (inserted.data!.inserted as Record<string, any>[])
    .find(message => message.source?.kind === 'user' && contentText(message.content) === text)!
  expect(typeof admitted.source?.rpcId, `${label}: request id`).toBe('string')
  const durable = await scene.waitForSessionEvent(sessionId, start,
    event => event.type === 'user/message' && event.data?.source?.rpcId === admitted.source.rpcId,
    `${label}: durable user/message`)
  const events = scene.sessionEvents(sessionId) ?? []
  const userIndex = events.findIndex((event, index) => index >= start
    && event.type === 'user/message' && event.data?.id === admitted.id)
  const turnStart = events.slice(start, userIndex).findLast(event => event.type === 'turn/start')
  expect(turnStart, `${label}: real claiming turn`).toBeDefined()
  return {
    start,
    requestId: String(admitted.source.rpcId),
    messageId: String(durable.data!.id),
    turn: Number(turnStart!.data?.turn),
    pending,
  }
}

function chunkTexts(view: SplitAcpViewClient, sessionId: string, from = 0): string[] {
  return view.updates(sessionId).slice(from)
    .filter(update => update.update?.sessionUpdate === 'agent_message_chunk')
    .map(update => (update.update.content?.type === 'text' ? String(update.update.content.text) : ''))
}

function contentUpdates(view: SplitAcpViewClient, sessionId?: string): readonly { sessionId: string; update: Record<string, any> }[] {
  return view.updates(sessionId).filter(update => CONTENT_UPDATE_KINDS.has(String(update.update?.sessionUpdate)))
}

test('real ACP streams settle only on the exact durable commit and reject a rewritten attempt without leaking to the sibling Session', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let peer: QualificationClientHandle | undefined
  let carrierA: AcpCarrier | undefined
  let carrierB: AcpCarrier | undefined
  let viewA: SplitAcpViewClient | undefined
  let viewB: SplitAcpViewClient | undefined
  try {
    const workspaceA = join(scene.workDir, 'acp-stream-workspace-a')
    const workspaceB = join(scene.workDir, 'acp-stream-workspace-b')
    mkdirSync(workspaceA, { recursive: true, mode: 0o700 })
    mkdirSync(workspaceB, { recursive: true, mode: 0o700 })
    const host = await scene.startHost({ scenario: 'acp-stream' })
    const hostIdentity = { ...host.ready.localHost }
    const hostPid = Number(hostIdentity.hostPid)
    expect(host.workloadRoot, 'the Host publishes its workload root').toBeTypeOf('string')
    const releasePath = join(host.workloadRoot!, 'stream.release')
    rmSync(releasePath, { force: true })
    peer = await enableAcp(scene)

    const incomingA: Record<string, any>[] = []
    const incomingB: Record<string, any>[] = []
    const a = await openView(scene, host, 'acp-stream-a', { observeIncoming: message => incomingA.push(message) })
    carrierA = a.carrier
    viewA = a.view
    const b = await openView(scene, host, 'acp-stream-b', { observeIncoming: message => incomingB.push(message) })
    carrierB = b.carrier
    viewB = b.view
    const sessionA = String((await viewA.request(acp.methods.agent.session.new, {
      cwd: realpathSync(workspaceA), mcpServers: [],
    })).sessionId)
    const sessionB = String((await viewB.request(acp.methods.agent.session.new, {
      cwd: realpathSync(workspaceB), mcpServers: [],
    })).sessionId)
    expect(sessionA, 'connection A owns its own Session').not.toBe('')
    expect(sessionB, 'connection B owns its own Session').not.toBe('')
    expect(sessionA, 'the two connections own distinct Sessions').not.toBe(sessionB)
    expect((await scene.waitForHostSessionHeader(sessionA, 'stream Session A header') as Record<string, any>).cwd,
      'Session A cwd is Host-canonical').toBe(realpathSync(workspaceA))
    expect((await scene.waitForHostSessionHeader(sessionB, 'stream Session B header') as Record<string, any>).cwd,
      'Session B cwd is Host-canonical').toBe(realpathSync(workspaceB))

    // ── S1: the first delta really precedes the durable commit ──────────────
    const streamText = 'ts-consistent stream'
    const flight = await startPrompt(scene, viewA, sessionA, streamText, 'streamed prompt')
    await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!, event => event.kind === 'acp-transient-held'
      && event.sessionId === sessionA, 'provider held between deltas')
    expect((await scene.sessionEvents(sessionA) ?? []).some(event => event.type === 'assistant/message'
      && event.data?.turn === flight.turn), 'the durable assistant append must not exist in the held window').toBe(false)
    const firstChunks = await waitForChunks(viewA, sessionA, chunks => chunks.join('').includes('acp-transient first '),
      'first transient chunk')
    expect(firstChunks.length, 'the first delta was delivered').toBeGreaterThan(0)
    expect(firstChunks.join(''), 'the first delta is the provider text').toContain('acp-transient first ')
    const attemptIds = new Set(viewA.updates(sessionA)
      .filter(update => CONTENT_KINDS.has(String(update.update?.sessionUpdate)))
      .map(update => update.update.messageId))
    expect(attemptIds.size, 'one attempt uses one ACP message id').toBe(1)
    const attemptId = String([...attemptIds][0])
    expect(attemptId.length, 'non-empty attempt message id').toBeGreaterThan(0)
    expect(contentUpdates(viewB, sessionA), 'the sibling connection never sees Session A content').toHaveLength(0)
    expect(viewB.permissionRequests(), 'no reverse request reached the sibling').toHaveLength(0)
    expect(incomingA.filter(message => typeof message.method === 'string')
      .every(message => message.method === acp.methods.client.session.update),
    'the raw decoded A stream carries only standard session updates').toBe(true)
    expect(incomingB.filter(message => typeof message.method === 'string')
      .every(message => message.method === acp.methods.client.session.update),
    'the raw decoded B stream carries only standard session updates').toBe(true)
    expect(contentUpdates(viewB), 'the sibling connection has no content at this cut').toHaveLength(0)
    expect(chunkTexts(viewA, sessionA).join(''), 'no byte before the hold belongs to another attempt')
      .not.toContain('acp-transient second ')

    // ── S2: release commits exactly the streamed canonical bytes ────────────
    writeFileSync(releasePath, 'release\n', { mode: 0o600 })
    await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!, event => event.kind === 'acp-transient-released'
      && event.sessionId === sessionA, 'provider released')
    const [end, settled] = await Promise.all([
      scene.waitForSessionEvent(sessionA, flight.start, event => event.type === 'turn/end'
        && event.data?.turn === flight.turn, 'streamed turn/end'),
      flight.pending,
    ])
    expect(end.data?.reason?.kind, 'real completed turn').toBe('completed')
    if (!settled.ok) throw settled.error
    expect(settled.value.stopReason, 'SDK end_turn').toBe('end_turn')
    const committed = assistantText(scene.sessionEvents(sessionA) ?? [], flight.turn)
    const delivered = chunkTexts(viewA, sessionA)
    expect(delivered.join(''), 'delivered text equals the committed bytes exactly').toBe(committed)
    expect(delivered.join(''), 'both provider deltas keep their order')
      .toContain('acp-transient first ')
    expect(delivered.join(''), 'the second delta is present').toContain('acp-transient second ')
    const settledChunkCount = chunkTexts(viewA, sessionA).length
    const settledAttemptId = String(viewA.updates(sessionA)
      .filter(update => update.update?.sessionUpdate === 'agent_message_chunk').at(0)!.update.messageId)
    expect(settledAttemptId, 'the committed attempt keeps its stable message id').toBe(attemptId)

    // ── S3: a provider rewrite fails closed on the real Host terminal ───────
    const inconsistentText = 'ts-inconsistent please'
    const inconsistent = await startPrompt(scene, viewA, sessionA, inconsistentText, 'divergent prompt')
    const [inconsistentEnd, inconsistentOutcome] = await Promise.all([
      scene.waitForSessionEvent(sessionA, inconsistent.start, event => event.type === 'turn/end'
        && event.data?.turn === inconsistent.turn, 'divergent turn/end'),
      inconsistent.pending,
    ])
    expect(inconsistentEnd.data?.reason?.kind, 'the Host turn keeps its real completed terminal').toBe('completed')
    expect(inconsistentOutcome.ok, 'the divergent request fails closed').toBe(false)
    const error = (inconsistentOutcome as { ok: false; error: any }).error
    expect(error, 'official SDK RequestError').toBeInstanceOf(acp.RequestError)
    expect(error.data?.code, 'stable divergence code').toBe('LOCAL_ACP_PROMPT_STREAM_DIVERGENCE')
    const inconsistentEvents = scene.sessionEvents(sessionA) ?? []
    const inconsistentCommitted = inconsistentEvents.filter(event => event.type === 'assistant/message'
      && event.data?.turn === inconsistent.turn)
    expect(inconsistentCommitted, 'the Host committed the rewritten block exactly once').toHaveLength(1)
    expect(assistantText(inconsistentEvents, inconsistent.turn), 'the durable rewritten bytes are real')
      .toContain('acp-transient committed')
    const divergentChunks = chunkTexts(viewA, sessionA).slice(settledChunkCount)
    expect(divergentChunks.length, 'the provisional delta was delivered before the failure').toBeGreaterThan(0)
    expect(divergentChunks.join(''), 'the provisional attempt streams its own bytes')
      .toContain('acp-transient provisional')
    expect(divergentChunks.join(''), 'the rewritten committed bytes are never appended as a chunk')
      .not.toContain('acp-transient committed')

    // ── S4: the authored marker recovers; each sibling sees only itself ─────
    const recoveryText = 'ts-consistent recovery'
    const recovery = await startPrompt(scene, viewA, sessionA, recoveryText, 'recovery prompt')
    const [recoveryEnd, recoverySettled] = await Promise.all([
      scene.waitForSessionEvent(sessionA, recovery.start, event => event.type === 'turn/end'
        && event.data?.turn === recovery.turn, 'recovery turn/end'),
      recovery.pending,
    ])
    expect(recoveryEnd.data?.reason?.kind, 'recovery turn completes').toBe('completed')
    if (!recoverySettled.ok) throw recoverySettled.error
    expect(recoverySettled.value.stopReason, 'recovery stop reason').toBe('end_turn')
    expect(assistantText(scene.sessionEvents(sessionA) ?? [], recovery.turn), 'recovered canonical bytes')
      .toContain('acp-transient first ')
    expect(assistantText(scene.sessionEvents(sessionA) ?? [], recovery.turn), 'no stale rewrite in recovery')
      .not.toContain('committed')

    const siblingText = 'ts-consistent sibling'
    const sibling = await startPrompt(scene, viewB, sessionB, siblingText, 'sibling prompt')
    const [siblingEnd, siblingSettled] = await Promise.all([
      scene.waitForSessionEvent(sessionB, sibling.start, event => event.type === 'turn/end'
        && event.data?.turn === sibling.turn, 'sibling turn/end'),
      sibling.pending,
    ])
    expect(siblingEnd.data?.reason?.kind, 'sibling turn completes').toBe('completed')
    if (!siblingSettled.ok) throw siblingSettled.error
    expect(siblingSettled.value.stopReason, 'sibling stop reason').toBe('end_turn')
    expect(viewA.updates(sessionB), 'connection A never receives Session B content').toHaveLength(0)
    expect(viewB.updates(sessionA), 'connection B never receives Session A content').toHaveLength(0)
    expect(viewA.permissionRequests(), 'no reverse request reached connection A').toHaveLength(0)
    expect(viewB.permissionRequests(), 'no reverse request reached connection B').toHaveLength(0)
    const rawAUpdates = incomingA.filter(message => message.method === acp.methods.client.session.update)
      .map(message => message.params as Record<string, any>)
    const rawBUpdates = incomingB.filter(message => message.method === acp.methods.client.session.update)
      .map(message => message.params as Record<string, any>)
    expect(rawAUpdates.every(params => params.sessionId === sessionA),
      'every raw decoded A update belongs to Session A').toBe(true)
    expect(rawBUpdates.every(params => params.sessionId === sessionB),
      'every raw decoded B update belongs to Session B').toBe(true)
    expect(viewA.updates(sessionA).filter(update => update.update?.sessionUpdate === 'agent_message_chunk'
      && update.update.messageId === settledAttemptId).length,
    'the settled committed attempt was never re-sent after its response').toBe(settledChunkCount)
    const finalStatus = await scene.hostStatus(host)
    expect(finalStatus.localHost?.hostPid, 'the Host process is unchanged').toBe(hostPid)
    expect(finalStatus.localHost?.instanceId, 'the Host instance is unchanged').toBe(hostIdentity.instanceId)
    expect((await scene.waitForHostSessionHeader(sessionA, 'final Session A header') as Record<string, any>).cwd,
      'Session A keeps its durable header').toBe(realpathSync(workspaceA))
  } catch (error) {
    primary = error
    throw error
  } finally {
    const cleanupErrors: Error[] = []
    const runCleanup = async (cleanupLabel: string, action: () => Promise<unknown>): Promise<void> => {
      try {
        await action()
      } catch (error) {
        cleanupErrors.push(new Error(`${cleanupLabel}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }))
      }
    }
    const currentA = viewA
    const currentB = viewB
    const currentCarrierA = carrierA
    const currentCarrierB = carrierB
    if (currentA !== undefined) await runCleanup('stream View A close', () => currentA.close())
    if (currentB !== undefined) await runCleanup('stream View B close', () => currentB.close())
    if (currentCarrierA !== undefined) await runCleanup('stream carrier A close', () => currentCarrierA.close())
    if (currentCarrierB !== undefined) await runCleanup('stream carrier B close', () => currentCarrierB.close())
    const currentPeer = peer
    if (currentPeer !== undefined) await runCleanup('stream peer finalize', () => scene.finishEntry(currentPeer))
    await runCleanup('stream Scene dispose', () => scene.dispose())
    if (primary !== undefined) {
      if (cleanupErrors.length > 0) {
        throw new AggregateError([primary, ...cleanupErrors], 'ACP stream failure and cleanup failures')
      }
    } else if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, 'ACP stream cleanup failures')
    }
  }
})

async function waitForChunks(
  view: SplitAcpViewClient,
  sessionId: string,
  predicate: (chunks: string[]) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<string[]> {
  const started = Date.now()
  for (;;) {
    const chunks = chunkTexts(view, sessionId)
    if (predicate(chunks)) return chunks
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no matching streamed chunk within ${String(timeoutMs)}ms`)
    }
    await sleep(20)
  }
}
