import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import { readOfficialClientRecords } from '../../../support/split-process-client.ts'
import {
  createSplitProcessScene,
  keepAndDisconnect,
  type SessionEvent,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'

type WorkEvent = Record<string, any>

type ClientRecord = Record<string, any>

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

function clientDirectories(scene: SplitProcessScene, label: string): { home: string; cwd: string } {
  const root = join(scene.workDir, 'clients', label)
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  return { home, cwd }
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

async function waitFrame(client: SplitProcessClient, text: string, label: string): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text()
    if (frame.includes(text)) return frame
    if (Date.now() - started >= 120_000) {
      throw new Error(`${label}: ${JSON.stringify(text)} was not painted; frame=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(25)
  }
}

function clientRecords(client: SplitProcessClient, streaming = false): ClientRecord[] {
  return readOfficialClientRecords(client.recordFile, client.label, { allowIncompleteTail: streaming })
}

function recordCount(client: SplitProcessClient): number {
  return clientRecords(client, true).length
}

function recordsAfter(client: SplitProcessClient, afterIndex: number): ClientRecord[] {
  return clientRecords(client, true).slice(afterIndex)
}

async function waitForSurfaceStatusAfter(
  client: SplitProcessClient,
  afterIndex: number,
  predicate: (record: ClientRecord) => boolean,
  label: string,
): Promise<ClientRecord> {
  const started = Date.now()
  for (;;) {
    const record = recordsAfter(client, afterIndex)
      .filter(candidate => candidate.m4b2s === 'surface-status')
      .find(predicate)
    if (record !== undefined) return record
    if (Date.now() - started >= 120_000) {
      throw new Error(`${label}: no fresh surface-status record within 120000ms`)
    }
    await sleep(25)
  }
}

function holdPath(host: SplitProcessHostHandle): string {
  expect(host.holdReleasePath, 'the Host has no registered hold barrier').toBeTypeOf('string')
  return host.holdReleasePath!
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
  const messageId = claim.data?.id
  expect(messageId, `${label}: claimed message identity`).toBeTypeOf('string')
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
  turn: number,
  label: string,
): Promise<SessionEvent> {
  return await scene.waitForSessionEvent(sessionId, afterIndex,
    event => event.type === 'turn/end' && event.data?.turn === turn, label)
}

async function expectHostIdentity(scene: SplitProcessScene, host: SplitProcessHostHandle, label: string): Promise<void> {
  const status = await scene.hostStatus(host)
  expect(status.localHost.hostPid, `${label}: Host PID changed`).toBe(host.ready.localHost.hostPid)
  expect(status.localHost.instanceId, `${label}: Host instance changed`).toBe(host.ready.localHost.instanceId)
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

async function startHeldSession(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  client: SplitProcessClient,
  prompt: string,
  label: string,
): Promise<{ sessionId: string; seed: SessionEvent }> {
  const before = new Set(await scene.sessionIds())
  const workBoundary = fixtureHelpers.readC1WorkEvents(host.workloadRoot!).length
  await client.submit(prompt)
  const sessionId = await scene.waitForNewSessionId(before, `${label}: Session creation`)
  await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
    event => event.kind === 'long-turn-held' && event.sessionId === sessionId, `${label}: held Turn`)
  const seed = await waitForUserMessage(scene, sessionId, 0,
    event => userText(event) === prompt, `${label}: accepted occurrence`)
  expect(seed.data?.id, `${label}: occurrence identity`).toBeTypeOf('string')
  await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'turn/start', `${label}: turn/start`)
  return { sessionId, seed }
}

test('keeps a peer and its held Turn across a Client carrier replacement', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'long-turn' })
    const clientA = await scene.startClient({
      label: 'carrier-source',
      ...clientDirectories(scene, 'carrier-source'),
    })
    const prompt = 'carrier held source prompt'
    const { sessionId, seed } = await startHeldSession(scene, host, clientA, prompt, 'carrier source')
    const clientB = await scene.startClient({
      label: 'carrier-peer',
      ...clientDirectories(scene, 'carrier-peer'),
      sessionId,
    })
    expect(clientB.ready.openSessionId, 'peer did not attach to the held Session').toBe(sessionId)
    await waitFrame(clientB, prompt, 'peer read the held occurrence')
    const aBefore = await clientA.waitForSurfaceStatus(
      record => record.sessionOpen === true && record.openSessionId === sessionId
        && record.transport === 'connected' && record.surfaceMounted === true,
      'source surface before carrier replacement')
    const bBefore = await clientB.waitForSurfaceStatus(
      record => record.sessionOpen === true && record.openSessionId === sessionId
        && record.transport === 'connected' && record.surfaceMounted === true,
      'peer surface before carrier replacement')
    const aBoundary = recordCount(clientA)
    const bBoundary = recordCount(clientB)
    const turn = claimedTurn(scene.sessionEvents(sessionId) ?? [], seed, 'carrier held Turn')

    await clientA.signal('SIGUSR1')
    const lost = await waitForSurfaceStatusAfter(clientA, aBoundary,
      record => record.transport !== 'connected' && record.generationId === undefined,
      'source observed the dropped carrier generation')
    expect(lost.host?.instanceId, 'the old Host identity was dropped before a replacement').toBe(aBefore.host?.instanceId)
    const replaced = await waitForSurfaceStatusAfter(clientA, aBoundary,
      record => record.transport === 'connected' && record.sessionOpen === true
        && record.openSessionId === sessionId && typeof record.generationId === 'number'
        && record.generationId > (aBefore.generationId ?? 0),
      'source published a newer connected generation')
    expect(replaced.pid, 'carrier replacement changed the business process').toBe(aBefore.pid)
    expect(replaced.rootFiberUid, 'carrier replacement remounted the root fiber').toBe(aBefore.rootFiberUid)
    expect(replaced.surfaceRevision, 'carrier replacement changed the surface revision').toBe(aBefore.surfaceRevision)
    expect(replaced.host?.instanceId, 'carrier replacement changed the Host').toBe(aBefore.host?.instanceId)

    const peerRecords = recordsAfter(clientB, bBoundary)
    expect(peerRecords.some(record => record.m4b2s === 'qualification' && record.op === 'drop-websocket'),
      'peer dropped its own carrier').toBe(false)
    expect(peerRecords.some(record => record.m4b2s === 'surface-status'
      && record.generationId !== bBefore.generationId), 'peer generation changed').toBe(false)
    expect(peerRecords.some(record => record.m4b2s === 'surface-status'
      && record.openSessionId !== sessionId), 'peer left the held Session').toBe(false)
    expect(peerRecords.some(record => record.m4b2s === 'surface-status'
      && record.host?.instanceId !== bBefore.host?.instanceId), 'peer Host identity changed').toBe(false)
    expect(peerRecords.some(record => record.m4b2s === 'client-closed'), 'peer closed during replacement').toBe(false)
    expect(peerRecords.some(record => record.m4b2s === 'qualification'
      && String(record.op ?? '').startsWith('hmr-revision')), 'peer remounted its surface').toBe(false)
    const peerAfter = await clientB.waitForSurfaceStatus(
      record => record.sessionOpen === true && record.openSessionId === sessionId
        && record.transport === 'connected' && record.surfaceMounted === true,
      'peer still serves the held Session')
    expect(peerAfter.pid, 'peer business PID changed').toBe(bBefore.pid)
    expect((await clientB.state()).exited, 'peer exited during carrier replacement').toBe(false)
    expect((scene.sessionEvents(sessionId) ?? []).some(event => event.type === 'turn/end'),
      'carrier replacement cancelled the held Turn').toBe(false)
    expect(existsSync(holdPath(host)), 'carrier replacement released the held Turn').toBe(false)

    const releaseIndex = scene.sessionEvents(sessionId)?.length ?? 0
    releaseHold(host)
    const ended = await waitForTurnEnd(scene, sessionId, releaseIndex, turn.turn,
      'held Turn completed through the surviving peer')
    expect(ended.data?.reason?.kind, 'held Turn did not complete normally').toBe('completed')
    await waitFrame(clientB, 'long-turn answer 1', 'peer read the completed Turn')

    const nextBoundary = scene.sessionEvents(sessionId)?.length ?? 0
    await clientB.submit('carrier peer follow-up prompt')
    const followUp = await waitForUserMessage(scene, sessionId, nextBoundary,
      event => userText(event) === 'carrier peer follow-up prompt', 'peer wrote after carrier replacement')
    const followUpTurn = claimedTurn(scene.sessionEvents(sessionId) ?? [], followUp, 'peer follow-up Turn')
    await waitForTurnEnd(scene, sessionId, nextBoundary, followUpTurn.turn, 'peer follow-up completed')
    await waitFrame(clientB, 'long-turn answer 2', 'peer painted its follow-up answer')
    await expectHostIdentity(scene, host, 'Host after carrier replacement')
    await keepAndDisconnect(clientA, 'carrier source Client')
    await keepAndDisconnect(clientB, 'carrier peer Client')
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'Client carrier replacement')
  }
})
