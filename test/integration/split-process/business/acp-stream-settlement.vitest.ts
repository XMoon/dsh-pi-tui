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

interface StreamDecodedRecord {
  method?: string
  responseId?: string | number
  errored: boolean
  sessionId?: string
  sessionUpdate?: string
}

function streamDecodedRecord(message: Record<string, any>): StreamDecodedRecord {
  return {
    ...(typeof message.method === 'string' ? { method: message.method } : {}),
    ...(typeof message.id === 'string' || typeof message.id === 'number' ? { responseId: message.id } : {}),
    errored: message.error !== undefined,
    ...(typeof message.params?.sessionId === 'string' ? { sessionId: message.params.sessionId } : {}),
    ...(typeof message.params?.update?.sessionUpdate === 'string'
      ? { sessionUpdate: message.params.update.sessionUpdate } : {}),
  }
}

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
  try {
    const initialized = await view.initialize()
    expect(initialized.protocolVersion, `${label}: ACP v1`).toBe(1)
    return { carrier, view }
  } catch (error) {
    const cleanupErrors: Error[] = []
    try { await view.close() } catch (cleanupError) { cleanupErrors.push(cleanupError as Error) }
    try { await carrier.close() } catch (cleanupError) { cleanupErrors.push(cleanupError as Error) }
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], `${label}: ACP initialization and local cleanup failed`)
    }
    throw error
  }
}

interface ClaimedPrompt {
  readonly start: number
  readonly fromUpdates: number
  readonly fromDecoded: number
  readonly requestId: string
  readonly messageId: string
  readonly turn: number
  readonly pending: Promise<{ ok: true; value: Record<string, any> } | { ok: false; error: unknown }>
}

async function startPrompt(
  scene: SplitProcessScene,
  view: SplitAcpViewClient,
  decoded: StreamDecodedRecord[],
  sessionId: string,
  text: string,
  label: string,
): Promise<ClaimedPrompt> {
  const start = scene.sessionEvents(sessionId)?.length ?? 0
  const fromUpdates = view.updates().length
  const fromDecoded = decoded.length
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
  expect(durable.data?.id, `${label}: the committed message is the exact inserted occurrence`).toBe(admitted.id)
  expect(durable.data?.source?.kind, `${label}: the committed source is the authored user`).toBe('user')
  expect(durable.data?.source?.rpcId, `${label}: the committed rpc id is the inserted rpc id`).toBe(admitted.source.rpcId)
  const events = scene.sessionEvents(sessionId) ?? []
  const userIndex = events.findIndex((event, index) => index >= start
    && event.type === 'user/message' && event.data?.id === admitted.id)
  const turnStart = events.slice(start, userIndex).findLast(event => event.type === 'turn/start')
  expect(turnStart, `${label}: real claiming turn`).toBeDefined()
  return {
    start,
    fromUpdates,
    fromDecoded,
    requestId: String(admitted.source.rpcId),
    messageId: String(durable.data!.id),
    turn: Number(turnStart!.data?.turn),
    pending,
  }
}

interface StreamReplyCut {
  readonly response: StreamDecodedRecord
  readonly typedCut: number
}

function streamReplyCut(
  decoded: StreamDecodedRecord[],
  view: SplitAcpViewClient,
  fromDecoded: number,
  fromUpdates: number,
  label: string,
): StreamReplyCut {
  const responseIndex = decoded.findIndex((record, index) => index >= fromDecoded
    && record.method === undefined
    && (typeof record.responseId === 'string' || typeof record.responseId === 'number'))
  expect(responseIndex, `${label}: the actual request reply was decoded`).toBeGreaterThanOrEqual(fromDecoded)
  const response = decoded[responseIndex]!
  const notifications = decoded.slice(fromDecoded, responseIndex)
    .filter(record => typeof record.method === 'string')
  expect(notifications.every(record => record.method === acp.methods.client.session.update),
    `${label}: only standard session updates precede the reply`).toBe(true)
  const typedCut = fromUpdates + notifications.length
  const typedPrefix = view.updates().slice(fromUpdates, typedCut)
  expect(typedPrefix.length, `${label}: the typed prefix reaches the reply boundary`).toBe(notifications.length)
  for (let index = 0; index < notifications.length; index += 1) {
    const notification = notifications[index]!
    const typed = typedPrefix[index]!
    expect(typed.sessionId, `${label}: typed prefix Session agrees with the decoded prefix`)
      .toBe(notification.sessionId)
    expect(typed.update.sessionUpdate, `${label}: typed prefix update kind agrees with the decoded prefix`)
      .toBe(notification.sessionUpdate)
  }
  return { response, typedCut }
}

/**
 * Every business update in the actual response window must be a standard text
 * chunk under one real nonempty ACP message id.
 */
function businessChunks(
  view: SplitAcpViewClient,
  sessionId: string,
  from: number,
  to: number,
  label: string,
): readonly { update: Record<string, any> }[] {
  const fullWindow = view.updates().slice(from, to)
  for (const update of fullWindow) {
    expect(update.sessionId, `${label}: every window update belongs to the exact Session`).toBe(sessionId)
  }
  const content = fullWindow.filter(update => CONTENT_UPDATE_KINDS.has(String(update.update?.sessionUpdate)))
  for (const update of content) {
    expect(update.update.sessionUpdate, `${label}: only agent message chunks`).toBe('agent_message_chunk')
    expect(update.update.content?.type, `${label}: only text content`).toBe('text')
    expect(typeof update.update.messageId, `${label}: message id is a string`).toBe('string')
    expect(String(update.update.messageId).length, `${label}: message id is nonempty`).toBeGreaterThan(0)
  }
  if (content.length > 0) {
    expect(new Set(content.map(update => update.update.messageId)).size,
      `${label}: one stable attempt message id`).toBe(1)
  }
  return content
}

function assertStreamRawTyped(
  records: StreamDecodedRecord[],
  view: SplitAcpViewClient,
  label: string,
): void {
  const notifications = records.filter(record => record.method !== undefined)
  const typed = view.updates()
  expect(notifications.length, `${label}: every typed update has one decoded notification`).toBe(typed.length)
  for (let index = 0; index < notifications.length; index += 1) {
    const notification = notifications[index]!
    const update = typed[index]!
    expect(notification.method, `${label}: only standard session updates are decoded`)
      .toBe(acp.methods.client.session.update)
    expect(notification.sessionId, `${label}: raw and typed Session identities agree`).toBe(update.sessionId)
    expect(notification.sessionUpdate, `${label}: raw and typed update kinds agree`)
      .toBe(update.update.sessionUpdate)
  }
}

test('real ACP streams settle only on the exact durable commit and reject a rewritten attempt without leaking to the sibling Session', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let peer: QualificationClientHandle | undefined
  let carrierA: AcpCarrier | undefined
  let carrierB: AcpCarrier | undefined
  let viewA: SplitAcpViewClient | undefined
  let viewB: SplitAcpViewClient | undefined
  let releasePath: string | undefined
  try {
    const workspaceA = join(scene.workDir, 'acp-stream-workspace-a')
    const workspaceB = join(scene.workDir, 'acp-stream-workspace-b')
    mkdirSync(workspaceA, { recursive: true, mode: 0o700 })
    mkdirSync(workspaceB, { recursive: true, mode: 0o700 })
    const host = await scene.startHost({ scenario: 'acp-stream' })
    const hostIdentity = { ...host.ready.localHost }
    const hostPid = Number(hostIdentity.hostPid)
    expect(host.workloadRoot, 'the Host publishes its workload root').toBeTypeOf('string')
    releasePath = join(host.workloadRoot!, 'stream.release')
    rmSync(releasePath, { force: true })
    peer = await enableAcp(scene)

    const incomingA: StreamDecodedRecord[] = []
    const incomingB: StreamDecodedRecord[] = []
    const a = await openView(scene, host, 'acp-stream-a', {
      observeIncoming: message => incomingA.push(streamDecodedRecord(message)),
    })
    carrierA = a.carrier
    viewA = a.view
    const b = await openView(scene, host, 'acp-stream-b', {
      observeIncoming: message => incomingB.push(streamDecodedRecord(message)),
    })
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
    const flight = await startPrompt(scene, viewA, incomingA, sessionA, streamText, 'streamed prompt')
    let flightSettled = false
    void flight.pending.then(() => { flightSettled = true }, () => { flightSettled = true })
    await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!, event => event.kind === 'acp-transient-held'
      && event.sessionId === sessionA, 'provider held between deltas')
    expect((await scene.sessionEvents(sessionA) ?? []).some(event => event.type === 'assistant/message'
      && event.data?.turn === flight.turn), 'the durable assistant append must not exist in the held window').toBe(false)
    const firstChunks = await waitForFirstDelta(viewA, sessionA, flight.fromUpdates,
      chunks => chunks.join('').includes('acp-transient first '), 'first transient chunk')
    expect(firstChunks.length, 'the first delta was delivered').toBeGreaterThan(0)
    expect(firstChunks.map(chunk => String(chunk.update.content.text)).join(''),
      'the first delta is the provider text').toContain('acp-transient first ')
    await Promise.resolve()
    expect(flightSettled, 'the owned prompt is not settled at the real held cut').toBe(false)
    const heldChunks = businessChunks(viewA, sessionA, flight.fromUpdates, viewA.updates().length, 'held attempt')
    const attemptIds = new Set(heldChunks.map(update => update.update.messageId))
    expect(attemptIds.size, 'the held attempt uses one ACP message id').toBe(1)
    const attemptId = String([...attemptIds][0])
    expect(attemptId.length, 'non-empty attempt message id').toBeGreaterThan(0)
    expect(viewB.updates().filter(update => CONTENT_UPDATE_KINDS.has(String(update.update?.sessionUpdate))),
      'the sibling connection never sees Session A content').toHaveLength(0)
    expect(viewB.permissionRequests(), 'no reverse request reached the sibling').toHaveLength(0)
    expect(incomingA.every(record => record.method === undefined
      || record.method === acp.methods.client.session.update),
    'the raw decoded A stream carries only standard session updates').toBe(true)
    expect(incomingB.every(record => record.method === undefined
      || record.method === acp.methods.client.session.update),
    'the raw decoded B stream carries only standard session updates').toBe(true)
    expect(heldChunks.map(update => String(update.update.content.text)).join(''),
      'no byte before the hold belongs to another attempt').not.toContain('acp-transient second ')

    // ── S2: release commits exactly the streamed canonical bytes ────────────
    writeFileSync(releasePath, 'release\n', { mode: 0o600 })
    await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!, event => event.kind === 'acp-transient-released'
      && event.sessionId === sessionA, 'provider released')
    const settled = await flight.pending
    const settledCut = streamReplyCut(incomingA, viewA, flight.fromDecoded, flight.fromUpdates, 'streamed prompt')
    expect(settled.ok, 'the streamed request outcome agrees with the actual reply').toBe(!settledCut.response.errored)
    if (!settled.ok) throw settled.error
    expect(settled.value.stopReason, 'SDK end_turn').toBe('end_turn')
    const end = await scene.waitForSessionEvent(sessionA, flight.start, event => event.type === 'turn/end'
      && event.data?.turn === flight.turn, 'streamed turn/end')
    expect(end.data?.reason?.kind, 'real completed turn').toBe('completed')
    const committed = assistantText(scene.sessionEvents(sessionA) ?? [], flight.turn)
    const settledChunks = businessChunks(viewA, sessionA, flight.fromUpdates, settledCut.typedCut, 'streamed attempt')
    for (const chunk of settledChunks) {
      expect(chunk.update.messageId, 'the settled attempt keeps its stable message id').toBe(attemptId)
    }
    const delivered = settledChunks.map(chunk => String(chunk.update.content.text))
    expect(delivered.join(''), 'delivered text equals the committed bytes exactly').toBe(committed)
    expect(delivered.join(''), 'both provider deltas keep their order').toContain('acp-transient first ')
    expect(delivered.join(''), 'the second delta is present').toContain('acp-transient second ')
    const settledChunkCount = settledChunks.length

    // ── S3: a provider rewrite fails closed on the real Host terminal ───────
    const inconsistentText = 'ts-inconsistent please'
    const inconsistent = await startPrompt(scene, viewA, incomingA, sessionA, inconsistentText, 'divergent prompt')
    const inconsistentOutcome = await inconsistent.pending
    const divergentCut = streamReplyCut(incomingA, viewA, inconsistent.fromDecoded, inconsistent.fromUpdates,
      'divergent prompt')
    expect(inconsistentOutcome.ok, 'the divergent request fails closed').toBe(false)
    expect(divergentCut.response.errored, 'the actual divergent reply carries the error').toBe(true)
    const error = (inconsistentOutcome as { ok: false; error: any }).error
    expect(error, 'official SDK RequestError').toBeInstanceOf(acp.RequestError)
    expect(error.data?.code, 'stable divergence code').toBe('LOCAL_ACP_PROMPT_STREAM_DIVERGENCE')
    const inconsistentEnd = await scene.waitForSessionEvent(sessionA, inconsistent.start,
      event => event.type === 'turn/end' && event.data?.turn === inconsistent.turn, 'divergent turn/end')
    expect(inconsistentEnd.data?.reason?.kind, 'the Host turn keeps its real completed terminal').toBe('completed')
    const inconsistentEvents = scene.sessionEvents(sessionA) ?? []
    const inconsistentCommitted = inconsistentEvents.filter(event => event.type === 'assistant/message'
      && event.data?.turn === inconsistent.turn)
    expect(inconsistentCommitted, 'the Host committed the rewritten block exactly once').toHaveLength(1)
    const divergentDurable = assistantText(inconsistentEvents, inconsistent.turn)
    expect(divergentDurable, 'the controlled provider actually committed the rewritten block')
      .toContain('acp-transient committed ')
    const divergentChunks = businessChunks(viewA, sessionA, inconsistent.fromUpdates, divergentCut.typedCut,
      'divergent provisional')
    expect(divergentChunks.length, 'the provisional delta was delivered before the failure').toBeGreaterThan(0)
    const expectedProvisional = divergentDurable.replace('acp-transient committed ', 'acp-transient provisional ')
    expect(divergentChunks.map(chunk => String(chunk.update.content.text)).join(''),
      'the complete provisional bytes match the only known prefix substitution').toBe(expectedProvisional)

    // ── S4: the authored marker recovers; each sibling sees only itself ─────
    const recoveryText = 'ts-consistent recovery'
    const recovery = await startPrompt(scene, viewA, incomingA, sessionA, recoveryText, 'recovery prompt')
    const recoverySettled = await recovery.pending
    const recoveryCut = streamReplyCut(incomingA, viewA, recovery.fromDecoded, recovery.fromUpdates, 'recovery prompt')
    expect(recoverySettled.ok, 'the recovery request succeeds').toBe(true)
    if (!recoverySettled.ok) throw recoverySettled.error
    expect(recoverySettled.value.stopReason, 'recovery stop reason').toBe('end_turn')
    const recoveryEnd = await scene.waitForSessionEvent(sessionA, recovery.start, event => event.type === 'turn/end'
      && event.data?.turn === recovery.turn, 'recovery turn/end')
    expect(recoveryEnd.data?.reason?.kind, 'recovery turn completes').toBe('completed')
    const recoveredDurable = assistantText(scene.sessionEvents(sessionA) ?? [], recovery.turn)
    expect(recoveredDurable, 'recovered canonical bytes').toContain('acp-transient first ')
    expect(recoveredDurable, 'no stale rewrite in recovery').not.toContain('committed')
    const recoveredChunks = businessChunks(viewA, sessionA, recovery.fromUpdates, recoveryCut.typedCut,
      'recovery attempt')
    expect(recoveredChunks.map(chunk => String(chunk.update.content.text)).join(''),
      'recovery SDK text equals its own durable bytes').toBe(recoveredDurable)

    const siblingText = 'ts-consistent sibling'
    const sibling = await startPrompt(scene, viewB, incomingB, sessionB, siblingText, 'sibling prompt')
    const siblingSettled = await sibling.pending
    const siblingCut = streamReplyCut(incomingB, viewB, sibling.fromDecoded, sibling.fromUpdates, 'sibling prompt')
    expect(siblingSettled.ok, 'the sibling request succeeds').toBe(true)
    if (!siblingSettled.ok) throw siblingSettled.error
    expect(siblingSettled.value.stopReason, 'sibling stop reason').toBe('end_turn')
    const siblingEnd = await scene.waitForSessionEvent(sessionB, sibling.start, event => event.type === 'turn/end'
      && event.data?.turn === sibling.turn, 'sibling turn/end')
    expect(siblingEnd.data?.reason?.kind, 'sibling turn completes').toBe('completed')
    const siblingDurable = assistantText(scene.sessionEvents(sessionB) ?? [], sibling.turn)
    expect(siblingDurable, 'the sibling turn committed its own canonical bytes').toContain('acp-transient first ')
    const siblingChunks = businessChunks(viewB, sessionB, sibling.fromUpdates, siblingCut.typedCut, 'sibling attempt')
    expect(siblingChunks.map(chunk => String(chunk.update.content.text)).join(''),
      'sibling SDK text equals its own durable bytes').toBe(siblingDurable)

    assertStreamRawTyped(incomingA, viewA, 'stream A')
    assertStreamRawTyped(incomingB, viewB, 'stream B')
    expect(viewA.updates().every(update => update.sessionId === sessionA),
      'every raw decoded A update belongs to Session A').toBe(true)
    expect(viewB.updates().every(update => update.sessionId === sessionB),
      'every raw decoded B update belongs to Session B').toBe(true)
    expect(viewA.permissionRequests(), 'no reverse request reached connection A').toHaveLength(0)
    expect(viewB.permissionRequests(), 'no reverse request reached connection B').toHaveLength(0)
    const observedABusiness = viewA.updates()
      .filter(update => CONTENT_UPDATE_KINDS.has(String(update.update?.sessionUpdate)))
    const attributedABusiness = settledChunks.length + divergentChunks.length + recoveredChunks.length
    expect(observedABusiness.length,
      'every observed Session A business update belongs to exactly one validated response window')
      .toBe(attributedABusiness)
    const observedBBusiness = viewB.updates()
      .filter(update => CONTENT_UPDATE_KINDS.has(String(update.update?.sessionUpdate)))
    expect(observedBBusiness.length,
      'every observed Session B business update belongs to exactly one validated response window')
      .toBe(siblingChunks.length)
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
    if (releasePath !== undefined) {
      try {
        writeFileSync(releasePath, 'release\n', { mode: 0o600 })
      } catch (error) {
        cleanupErrors.push(new Error(`stream provider release: ${error instanceof Error ? error.message : String(error)}`, { cause: error }))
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

async function waitForFirstDelta(
  view: SplitAcpViewClient,
  sessionId: string,
  from: number,
  predicate: (chunks: string[]) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<readonly { update: Record<string, any> }[]> {
  const started = Date.now()
  for (;;) {
    const chunks = businessChunks(view, sessionId, from, view.updates().length, label)
    if (predicate(chunks.map(chunk => String(chunk.update.content.text)))) return chunks
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no matching streamed chunk within ${String(timeoutMs)}ms`)
    }
    await sleep(20)
  }
}
