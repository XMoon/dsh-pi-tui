import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import { readOfficialClientRecords } from '../../../support/split-process-client.ts'
import {
  clientCatalogAppliedEpoch,
  createSplitProcessScene,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
  type SessionEvent,
  waitForClientCatalogAppliedAfter,
} from '../../../support/split-process-fixture.ts'

type WorkEvent = Record<string, any>

const fixtureHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  readC1WorkEvents(root: string): WorkEvent[]
  waitForC1WorkEvent(root: string, predicate: (event: WorkEvent) => boolean, label: string, timeoutMs?: number): Promise<WorkEvent>
}

function clientDirectories(scene: SplitProcessScene, label: string): { home: string; cwd: string } {
  const root = join(scene.workDir, 'clients', label)
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  return { home, cwd }
}

async function waitFrame(client: SplitProcessClient, text: string, label: string, timeoutMs = 120_000): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text()
    if (frame.includes(text)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: ${JSON.stringify(text)} was not painted; frame=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(25)
  }
}

async function waitFrameGone(client: SplitProcessClient, text: string, label: string, timeoutMs = 120_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text()
    if (!frame.includes(text)) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: ${JSON.stringify(text)} remained painted; frame=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(25)
  }
}

function composerDraft(frame: string): string | undefined {
  const lines = frame.split('\n')
  const marker = lines.findLastIndex(line => line.includes('❯'))
  if (marker < 0) return undefined
  const at = lines[marker]!.indexOf('❯')
  return lines[marker]!.slice(at + '❯'.length).trim()
}

async function waitForComposerDraft(client: SplitProcessClient, expected: string, label: string, timeoutMs = 120_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    const draft = composerDraft(await client.text())
    if (draft === expected) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: composer draft was ${JSON.stringify(draft)}, expected ${JSON.stringify(expected)}`)
    }
    await sleep(25)
  }
}

function recordCount(client: SplitProcessClient): number {
  return readOfficialClientRecords(client.recordFile, client.label, { allowIncompleteTail: true }).length
}

function recordsAfter(client: SplitProcessClient, afterIndex: number): Record<string, any>[] {
  return readOfficialClientRecords(client.recordFile, client.label, { allowIncompleteTail: true }).slice(afterIndex)
}

async function waitForSurfaceStatusAfter(
  client: SplitProcessClient,
  afterIndex: number,
  predicate: (record: Record<string, any>) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const record = recordsAfter(client, afterIndex)
      .filter(candidate => candidate.m4b2s === 'surface-status')
      .find(predicate)
    if (record !== undefined) return record
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no fresh matching surface-status record within ${String(timeoutMs)}ms`)
    }
    await sleep(25)
  }
}

async function waitForWork(
  host: SplitProcessHostHandle,
  predicate: (event: WorkEvent) => boolean,
  label: string,
): Promise<WorkEvent> {
  expect(host.workloadRoot, 'the Host has no registered workload root').toBeTypeOf('string')
  return await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!, predicate, label)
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

async function exitClient(client: SplitProcessClient, label: string): Promise<void> {
  await client.exitGracefully()
  const exit = await client.close()
  expect(exit.code, `${label}: native exit code`).toBe(0)
  expect(exit.signal, `${label}: native exit signal`).toBeNull()
  expect(client.closed, `${label}: Supervisor close settlement`).toBe(true)
  const state = await client.state()
  expect(state.exited, `${label}: native terminal is not exited`).toBe(true)
  expect(state.businessPids.length, `${label}: no historical business identity was captured`).toBeGreaterThan(0)
  expect(state.businessStates, `${label}: historical business identity facts are missing`).toHaveLength(state.businessPids.length)
  for (const business of state.businessStates) {
    expect(['gone', 'reused'], `${label}: business PID ${String(business.pid)} is not terminal`).toContain(business.state)
  }
  expect(state.sessionListed, `${label}: native session remains listed`).toBe(false)
  const closed = readOfficialClientRecords(client.recordFile, client.label)
    .filter(record => record.m4b2s === 'client-closed').at(-1)
  expect(closed, `${label}: no official close record`).toBeDefined()
  expect(closed?.activeWrappers, `${label}: wrappers remain`).toBe(0)
  expect(closed?.liveSockets, `${label}: sockets remain`).toBe(0)
  expect(closed?.transport, `${label}: transport remains connected`).not.toBe('connected')
}

async function expectHostIdentity(scene: SplitProcessScene, host: SplitProcessHostHandle, label: string): Promise<void> {
  const status = await scene.hostStatus(host)
  const initial = host.ready.localHost
  expect(status.localHost.hostPid, `${label}: Host PID changed`).toBe(initial.hostPid)
  expect(status.localHost.instanceId, `${label}: Host instance changed`).toBe(initial.instanceId)
  if (initial.hostStarttime !== undefined) {
    expect(status.localHost.hostStarttime, `${label}: Host birth changed`).toBe(initial.hostStarttime)
  } else {
    expect(initial.hostKernelIdentity, `${label}: initial native Host birth is missing`).toBeDefined()
    expect(status.localHost.hostKernelIdentity, `${label}: native Host birth changed`).toEqual(initial.hostKernelIdentity)
  }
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

async function runApprovalCase(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  outcome: 'allowed-once' | 'rejected',
): Promise<void> {
  const allow = outcome === 'allowed-once'
  const clientA = await scene.startClient({ label: `approval-${outcome}-a`, ...clientDirectories(scene, `approval-${outcome}-a`) })
  const before = new Set(await scene.sessionIds())
  const aOpenBoundary = recordCount(clientA)
  const priorCatalogEpoch = clientCatalogAppliedEpoch(scene, clientA)
  await clientA.submit('/new')
  const sessionId = await scene.waitForNewSessionId(before, `${outcome}: empty Session materialization`)
  const aOpen = await waitForSurfaceStatusAfter(clientA, aOpenBoundary,
    record => record.sessionOpen === true && record.openSessionId === sessionId
      && record.transport === 'connected' && record.surfaceMounted === true,
    `${outcome}: A opened exact Session`)
  expect(aOpen.openSessionId, 'A and B do not share one Session').toBe(sessionId)
  await waitForComposerDraft(clientA, '', `${outcome}: A new Session composer ready`)
  await waitForClientCatalogAppliedAfter(scene, clientA, priorCatalogEpoch,
    `${outcome}: A new Session transition catalog refresh settled`)
  const clientB = await scene.startClient({
    label: `approval-${outcome}-b`,
    ...clientDirectories(scene, `approval-${outcome}-b`),
    sessionId,
  })
  expect(clientB.ready.openSessionId, 'B attached to another Session').toBe(sessionId)
  const quiet = scene.sessionEvents(sessionId) ?? []
  expect(quiet.some(event => event.type === 'turn/start' || event.type === 'tool/call' || event.type === 'approval/asked'),
    `${outcome}: Host activity existed before the trigger`).toBe(false)
  expect(fixtureHelpers.readC1WorkEvents(host.workloadRoot!).every(event =>
    event.sessionId !== sessionId || (event.kind !== 'approval-request' && event.kind !== 'question-request')),
  `${outcome}: fixture interaction existed before the trigger`).toBe(true)

  const triggerBoundary = quiet.length
  await clientA.submit(`approval-${outcome}-trigger`)
  const call = await scene.waitForSessionEvent(sessionId, triggerBoundary,
    event => event.type === 'tool/call' && event.data?.name === 'bash', `${outcome}: bash tool/call`)
  const toolCallId = call.data?.callId
  expect(toolCallId, `${outcome}: tool call identity`).toBeTypeOf('string')
  const asked = await scene.waitForSessionEvent(sessionId, triggerBoundary,
    event => event.type === 'approval/asked', `${outcome}: approval/asked`)
  const requestId = asked.data?.id
  expect(requestId, `${outcome}: approval request identity`).toBeTypeOf('string')
  expect(asked.data?.callId === undefined || asked.data.callId === toolCallId,
    `${outcome}: approval/tool correlation`).toBe(true)
  const request = await waitForWork(host,
    event => event.kind === 'approval-request' && event.sessionId === sessionId,
    `${outcome}: fixture observed the official request`)
  expect(request.callId, `${outcome}: fixture call correlation`).toBe(toolCallId)

  await waitFrame(clientA, '[y] Allow once', `${outcome}: A approval sheet`)
  await waitFrame(clientB, '[y] Allow once', `${outcome}: B approval sheet`)
  await waitFrame(clientA, '[n] Reject', `${outcome}: A reject affordance`)
  await waitFrame(clientB, '[n] Reject', `${outcome}: B reject affordance`)
  const decisionBoundary = scene.sessionEvents(sessionId)?.length ?? 0
  const winner = allow ? clientA : clientB
  const loser = allow ? clientB : clientA
  await winner.press(allow ? 'y' : 'n')
  const decided = await scene.waitForSessionEvent(sessionId, decisionBoundary,
    event => event.type === 'approval/decided' && event.data?.id === requestId && event.data?.outcome === outcome,
    `${outcome}: exact approval decision`)
  expect(decided.data?.id, `${outcome}: decision identity`).toBe(requestId)
  const settled = await waitForWork(host,
    event => event.kind === 'approval-settled' && event.callId === toolCallId && event.outcome === outcome,
    `${outcome}: official fixture settlement`)
  expect(settled.callId, `${outcome}: settlement call identity`).toBe(toolCallId)
  const toolResult = await scene.waitForSessionEvent(sessionId, decisionBoundary,
    event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === toolCallId,
    `${outcome}: exact tool/result`)
  expect(Boolean(toolResult.data?.message?.isError), `${outcome}: tool error flag`).toBe(!allow)
  const approvalTurn = call.data?.turn
  expect(approvalTurn, `${outcome}: tool/call carries no authoritative Turn identity`).toBeTypeOf('number')
  await waitForTurnEnd(scene, sessionId, decisionBoundary,
    approvalTurn as number, `${outcome}: approval Turn end`)
  await waitFrame(winner, 'approval settled', `${outcome}: winner sheet settled`)
  await waitFrameGone(loser, '[y] Allow once', `${outcome}: loser sheet withdrawn`)

  const lateBoundary = scene.sessionEvents(sessionId)?.length ?? 0
  const lateKey = allow ? 'n' : 'y'
  await loser.press(lateKey)
  await loser.type('-late-editor')
  await waitFrame(loser, `${lateKey}-late-editor`, `${outcome}: loser key became ordinary editor input`)
  await loser.press('Ctrl+U')
  await waitFrameGone(loser, `${lateKey}-late-editor`, `${outcome}: late editor draft cleared`)
  const afterLate = scene.sessionEvents(sessionId) ?? []
  expect(afterLate.slice(lateBoundary).some(event => event.type === 'approval/asked' || event.type === 'approval/decided'),
    `${outcome}: late loser key produced another approval`).toBe(false)
  expect(afterLate.slice(lateBoundary).some(event => event.type === 'tool/result'
    && String(event.data?.message?.toolCallId) === toolCallId),
  `${outcome}: late loser key produced another tool result`).toBe(false)

  const marker = join(host.workloadRoot!, 'approval-allow.marker')
  expect(existsSync(marker), `${outcome}: allow marker presence`).toBe(allow)
  if (allow) expect(readFileSync(marker, 'utf8'), 'allow marker content').toBe('c1-approval-allow')
  await exitClient(loser, `${outcome} loser`)
  await expectHostIdentity(scene, host, `${outcome} Host after loser exit`)
  expect(winner.closed, `${outcome}: winner exited with loser`).toBe(false)
  await waitFrame(winner, `approval-${outcome}-trigger`, `${outcome}: winner kept its Session`)

  const finalEvents = scene.sessionEvents(sessionId) ?? []
  expect(finalEvents.filter(event => event.type === 'approval/asked' && event.data?.id === requestId),
    `${outcome}: asked count`).toHaveLength(1)
  expect(finalEvents.filter(event => event.type === 'approval/decided' && event.data?.id === requestId),
    `${outcome}: decision count`).toHaveLength(1)
  expect(finalEvents.filter(event => event.type === 'tool/result'
    && String(event.data?.message?.toolCallId) === toolCallId),
  `${outcome}: tool result count`).toHaveLength(1)
  const proofs = fixtureHelpers.readC1WorkEvents(host.workloadRoot!)
  expect(proofs.filter(event => event.kind === 'approval-settled' && event.callId === toolCallId),
    `${outcome}: fixture settlement count`).toHaveLength(1)
  expect(proofs.filter(event => event.kind === 'approval-failed' && event.callId === toolCallId),
    `${outcome}: fixture failure count`).toHaveLength(0)

  await exitClient(winner, `${outcome} winner`)
}

test('settles shared Approval once in both directions and withdraws the losing Client sheet', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'approval-allow' })
    // Reject first so the harmless marker cannot survive from an earlier allow.
    // Each outcome still owns a new Session and two real Client lifetimes.
    await runApprovalCase(scene, host, 'rejected')
    await runApprovalCase(scene, host, 'allowed-once')
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'shared Approval')
  }
})
