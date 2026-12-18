import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import {
  createSplitProcessScene,
  composerDraft,
  matchesKnownDraft,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'

type WorkEvent = Record<string, any>

type ProbeRecord = Record<string, any>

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

function shortSessionId(id: string): string {
  return id.replace(/^session[-_]/i, '').slice(0, 8)
}

async function focusSearchResult(client: SplitProcessClient, sessionId: string, label: string): Promise<void> {
  await client.press('/')
  await waitFrame(client, 'Search all workspaces', `${label}: search entered`, 30_000)
  // The Search editor is its own owned single-line input. Clear it through
  // that editor before typing the new full id.
  await client.press('Ctrl+U')
  // The Search editor is the owned input; its own row proves the clear.
  await waitFramePredicate(client, frame => searchInputValue(frame) === '',
    `${label}: previous search query cleared`, 30_000)
  await client.type(sessionId)
  await client.press('Enter')
  // Session rows are title-first; the exact query plus the selected-result
  // action bar is the identity, not the retired ID-first prefix.
  await waitFramePredicate(client, frame => {
    const selected = frame.split('\n').find(line => line.startsWith('> '))
    return selected !== undefined && frame.includes(`Search: ${sessionId}`)
      && (frame.includes('Open [Enter]') || frame.includes('Return [Enter]'))
  }, `${label}: result row focused`, 60_000)
  // The selected result's own read-only Inspector names the same Session
  // identity. This is a positive target witness, not a generic selected row.
  await client.press('F2')
  await waitFrame(client, 'Session Inspector', `${label}: read-only Inspector opens`, 30_000)
  await waitFrame(client, shortSessionId(sessionId), `${label}: Inspector names the exact selected Session`, 30_000)
  await client.press('Escape')
  await waitFrameGone(client, 'Session Inspector', `${label}: Inspector closes back to the result`, 30_000)
}

function messageText(message: Record<string, any> | undefined): string {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part?.text === 'string' ? part.text : '').join('')
}

async function waitForComposerDraft(
  client: SplitProcessClient,
  expected: string,
  label: string,
  timeoutMs = 120_000,
): Promise<void> {
  const started = Date.now()
  let last: string | undefined
  for (;;) {
    last = composerDraft(await client.text())
    if (matchesKnownDraft(last, expected)) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the composer did not hold ${JSON.stringify(expected)} (observed ${JSON.stringify(last)})`)
    }
    await sleep(25)
  }
}

async function submitKnown(client: SplitProcessClient, text: string, label: string): Promise<void> {
  // The caller knows the editor is empty; do not infer it from a placeholder.
  // The exact target draft after typing is the positive witness.
  await client.type(text)
  await waitForComposerDraft(client, text, `${label}: full target draft`)
  await client.press('Enter')
}

function searchInputValue(frame: string): string | undefined {
  const row = frame.split('\n').find(line => line.startsWith('Search:'))
  if (row === undefined) return undefined
  return row.slice('Search:'.length).split(/\s{2,}/u)[0]?.trim()
}

async function waitFrame(client: SplitProcessClient, text: string, label: string, timeoutMs = 120_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if ((await client.text()).includes(text)) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: ${JSON.stringify(text)} was not painted`)
    }
    await sleep(25)
  }
}

async function waitFramePredicate(
  client: SplitProcessClient,
  predicate: (frame: string) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text()
    if (predicate(frame)) return frame
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: no matching painted frame`)
    await sleep(25)
  }
}

async function waitFrameAny(client: SplitProcessClient, markers: readonly string[], label: string, timeoutMs = 120_000): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text()
    if (markers.some(marker => frame.includes(marker))) return frame
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: ${JSON.stringify(markers)} not painted`)
    await sleep(25)
  }
}

async function waitFrameGone(client: SplitProcessClient, text: string, label: string, timeoutMs = 120_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (!(await client.text()).includes(text)) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: ${JSON.stringify(text)} remained painted`)
    }
    await sleep(25)
  }
}

function workRoot(host: SplitProcessHostHandle, label: string): string {
  expect(host.workloadRoot, `${label}: the Host registered no workload root`).toBeTypeOf('string')
  return host.workloadRoot!
}

async function waitWork(
  host: SplitProcessHostHandle,
  predicate: (event: WorkEvent) => boolean,
  label: string,
): Promise<WorkEvent> {
  return await fixtureHelpers.waitForC1WorkEvent(workRoot(host, label), predicate, label)
}

function eventCount(scene: SplitProcessScene, sessionId: string): number {
  return scene.sessionEvents(sessionId)?.length ?? 0
}

async function sessionInventory(scene: SplitProcessScene): Promise<string[]> {
  return [...await scene.sessionIds()].sort()
}

function expectNoNewHostEvents(
  scene: SplitProcessScene,
  sessionId: string,
  boundary: number,
  label: string,
): void {
  const events = scene.sessionEvents(sessionId) ?? []
  expect(events.length, `${label}: the read wrote durable Host events ${JSON.stringify(events.slice(boundary).map(event => event.type))}`).toBe(boundary)
}

function factOf(record: ProbeRecord, sessionId: string, label: string): ProbeRecord {
  const fact = (record.facts ?? []).find((entry: ProbeRecord) => entry.sessionId === sessionId)
  expect(fact, `${label}: no read fact for the target Session`).toBeDefined()
  return fact
}

function rowOf(record: ProbeRecord, sessionId: string, label: string): ProbeRecord {
  const row = (record.rows ?? []).find((entry: ProbeRecord) => entry.id === sessionId)
  expect(row, `${label}: the listed roster has no row for the target Session`).toBeDefined()
  return row
}

function retentionCount(row: ProbeRecord, label: string): number {
  expect(row.retainedBy, `${label}: the official row has no retention authority`).toBeTypeOf('object')
  const value = (row.retainedBy as ProbeRecord).tuiMainView
  // `retainedBy` is a sparse count map: an absent key inside the authoritative
  // object means zero, while an absent object is unknown and must fail above.
  if (value !== undefined) expect(Number.isFinite(value), `${label}: tuiMainView is not finite`).toBe(true)
  return value ?? 0
}

function expectNotRetained(record: ProbeRecord, sessionId: string, label: string): void {
  expect(retentionCount(rowOf(record, sessionId, label), label),
    `${label}: the passive read retained another Session`).toBe(0)
}

async function waitProbe(
  client: SplitProcessClient,
  nonce: string,
  phase: string,
  label: string,
  predicate: (record: ProbeRecord) => boolean = () => true,
  timeoutMs = 120_000,
): Promise<ProbeRecord> {
  return await client.waitForRecord(record => record.m4b2s === 'qualification'
    && record.op === 'read-authority-proof'
    && record.nonce === nonce
    && record.phase === phase
    && predicate(record), label, timeoutMs)
}

async function waitProbePhases(
  client: SplitProcessClient,
  nonce: string,
  phases: readonly string[],
  label: string,
  timeoutMs = 120_000,
): Promise<ProbeRecord> {
  return await client.waitForRecord(record => record.m4b2s === 'qualification'
    && record.op === 'read-authority-proof'
    && record.nonce === nonce
    && phases.includes(String(record.phase)), label, timeoutMs)
}

async function probe(
  client: SplitProcessClient,
  request: Parameters<SplitProcessClient['readAuthority']>[0],
  phase: string,
  label: string,
  timeoutMs = 120_000,
): Promise<ProbeRecord> {
  const dispatched = await client.readAuthority(request)
  expect(dispatched.op, `${label}: the Supervisor dispatched another operation`).toBe(request.op)
  return await waitProbe(client, dispatched.nonce, phase, label, () => true, timeoutMs)
}

async function readFacts(client: SplitProcessClient, label: string): Promise<ProbeRecord> {
  return await probe(client, { op: 'read' }, 'facts', label)
}

async function readFactsUntil(
  client: SplitProcessClient,
  predicate: (record: ProbeRecord) => boolean,
  label: string,
  timeoutMs = 30_000,
): Promise<ProbeRecord> {
  const started = Date.now()
  let last: ProbeRecord | undefined
  while (Date.now() - started < timeoutMs) {
    last = await readFacts(client, label)
    if (predicate(last)) return last
    // The continued projection settles after the durable timed tool result;
    // each iteration is a real port read, not a readiness sleep.
    await sleep(200)
  }
  throw new Error(`${label}: no official read satisfied the predicate; last=${JSON.stringify(last?.facts)}`)
}

async function releaseOnce(path: string | null | undefined, label: string): Promise<void> {
  expect(path, `${label}: the Host registered no release barrier`).toBeTypeOf('string')
  writeFileSync(path!, 'release\n', { mode: 0o600, flag: 'wx' })
}

async function exitByDeclaredSignal(client: SplitProcessClient, label: string): Promise<void> {
  await client.signal('SIGTERM')
  const exit = await client.waitForExit(60_000)
  expect(exit, `${label}: native SIGTERM exit`).toMatchObject({ code: 0, signal: null })
  await client.close()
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

async function triggerQuestion(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  client: SplitProcessClient,
  label: string,
): Promise<{ sessionId: string; callId: string }> {
  const before = new Set(await scene.sessionIds())
  await submitKnown(client, `${label}-question-trigger`, label)
  const sessionId = await scene.waitForNewSessionId(before, `${label}: Session creation`)
  const call = await scene.waitForSessionEvent(sessionId, 0,
    event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
    `${label}: question tool/call`)
  const callId = call.data?.callId
  expect(callId, `${label}: the tool/call carries no callId`).toBeTypeOf('string')
  expect(callId, `${label}: the callId is empty`).not.toBe('')
  await waitWork(host,
    event => event.kind === 'question-request' && event.sessionId === sessionId,
    `${label}: fixture question request`)
  return { sessionId, callId: callId as string }
}

test('reads an unanswered continued Question after a clean Host restart without opening it', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'question', timedQuestion: true })
    const clientB = await scene.startClient({
      label: 'cold-continued-b', ...clientDirectories(scene, 'cold-continued-b'),
    })
    const { sessionId: sessionX, callId } = await triggerQuestion(scene, host, clientB, 'cold-continued-question')
    await waitWork(host,
      event => event.kind === 'after-timed-held' && event.sessionId === sessionX, 'continued Turn held before restart')
    await scene.waitForSessionEvent(sessionX, 0,
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === callId,
      'timed Question result')
    const beforeRelease = eventCount(scene, sessionX)
    await releaseOnce(host.timedAfterBarrierPath, 'continued Turn release before a clean restart')
    await scene.waitForSessionEvent(sessionX, beforeRelease,
      event => event.type === 'turn/end', 'continued Turn normal end')
    await exitByDeclaredSignal(clientB, 'B before the clean restart')
    const oldHostPid = host.ready.hostPid ?? host.ready.localHost?.hostPid
    const oldInstanceId = host.ready.localHost?.instanceId
    await scene.stopHost(host)
    const originalInventory = await sessionInventory(scene)
    const originalEvents = scene.sessionEvents(sessionX) ?? []
    const originalCall = originalEvents.find(event => event.type === 'tool/call'
      && String(event.data?.callId) === callId)
    expect(originalCall, 'the clean predecessor lost the original Question call').toBeDefined()
    const originalTurn = originalCall!.data?.turn
    expect(originalTurn, 'the original Question call has no Turn identity').toBeTypeOf('number')
    expect(originalEvents.filter(event => event.type === 'tool/result'
      && String(event.data?.message?.toolCallId) === callId), 'original Question result count').toHaveLength(1)
    expect(originalEvents.filter(event => event.type === 'turn/end'
      && event.data?.turn === originalTurn), 'original Question Turn end count').toHaveLength(1)

    const coldHost = await scene.startHost({ scenario: 'question', timedQuestion: true })
    expect(coldHost.ready.hostPid ?? coldHost.ready.localHost?.hostPid,
      'the clean restart reused the old Host PID').not.toBe(oldHostPid)
    expect(coldHost.ready.localHost?.instanceId, 'the clean restart reused the old Host instance').not.toBe(oldInstanceId)
    const cold = await scene.startClient({
      label: 'cold-continued-reader',
      ...clientDirectories(scene, 'cold-continued-reader'),
      readAuthorityProof: true,
    })
    expect(cold.ready.sessionOpen, 'the cold reader opened a Session at startup').toBe(false)
    // Locate the persisted Session through the restarted Host's real roster and
    // durable call identity, then require that its identity did not migrate.
    const started = Date.now()
    let persistedSessionId: string | undefined
    while (Date.now() - started < 30_000) {
      persistedSessionId = (await scene.sessionIds()).find(id => (scene.sessionEvents(id) ?? []).some(
        event => event.type === 'tool/call' && String(event.data?.callId) === callId))
      if (persistedSessionId !== undefined) break
      await sleep(200)
    }
    expect(persistedSessionId, 'the restarted Host did not list the persisted continued Session').toBeTypeOf('string')
    expect(persistedSessionId, 'the persisted Session identity changed across a clean Host restart').toBe(sessionX)
    const coldReadBoundary = eventCount(scene, sessionX)

    const read = await readFactsUntil(cold, record => {
      const fact = (record.facts ?? []).find((entry: ProbeRecord) => entry.sessionId === sessionX)
      return fact !== undefined && Array.isArray(fact.continuedQuestionCallIds)
        && fact.continuedQuestionCallIds.includes(callId)
    }, 'cold read of the persisted continued Question', 120_000)
    rowOf(read, sessionX, 'cold persisted Session row')
    const fact = factOf(read, sessionX, 'cold persisted continued fact')
    expect(fact.attention, 'cold continued attention').toBe('question')
    expect(fact.attentionSourceState, 'cold continued authority state').toBe('known')
    expect(fact.pendingKinds, 'the cold timed-out Question still reports a Gateway pending').not.toContain('question')
    expectNotRetained(read, sessionX, 'cold read of the persisted Question')

    expectNoNewHostEvents(scene, sessionX, coldReadBoundary, 'cold read')
    expect(await sessionInventory(scene), 'cold read created a Session').toEqual(originalInventory)
    const coldEvents = scene.sessionEvents(sessionX) ?? []
    expect(coldEvents, 'cold startup or read rewrote the original Session history').toEqual(originalEvents)
    expect(coldEvents.filter(event => event.type === 'tool/call'
      && String(event.data?.callId) === callId), 'the cold Session was migrated or re-triggered').toHaveLength(1)
    expect(coldEvents.filter(event => event.type === 'tool/result'
      && String(event.data?.message?.toolCallId) === callId), 'the cold Question result was rewritten').toHaveLength(1)
    expect(coldEvents.filter(event => event.type === 'turn/end'
      && event.data?.turn === originalTurn), 'the cold Question Turn terminal was rewritten').toHaveLength(1)

    // Explicit Browser Open is the positive control: selecting the persisted row
    // does not claim Needs or retain it; Enter creates the real current
    // binding, and the same original call becomes an exact continued candidate.
    await submitKnown(cold, '/sessions', 'cold reader opens the Browser')
    await waitFrame(cold, 'Sessions ·', 'cold Browser opened')
    await focusSearchResult(cold, sessionX, 'cold reader selects the persisted Session')
    expect((await cold.text()).includes('Needs attention'), 'cold unbound selection fabricated Needs').toBe(false)
    const selected = await readFacts(cold, 'cold reader reads the selected persisted row')
    expect(selected.openSessionId ?? undefined, 'cold Browser selection opened the Session').toBeUndefined()
    expectNotRetained(selected, sessionX, 'cold Browser selection stayed read-only')
    expectNoNewHostEvents(scene, sessionX, coldReadBoundary, 'cold Browser observation and selection')
    expect(await sessionInventory(scene), 'cold Browser observation created a Session').toEqual(originalInventory)
    const navigationBoundary = eventCount(scene, sessionX)
    await cold.press('Enter')
    await cold.waitForSurfaceStatus(record => record.sessionOpen === true && record.openSessionId === sessionX,
      'cold Browser committed the persisted Session')
    await scene.waitForSessionEvent(sessionX, navigationBoundary,
      event => event.type === 'session/end-seed', 'cold Open finishes official Session initialization')
    const openBoundary = eventCount(scene, sessionX)
    const bound = await readFactsUntil(cold, record => {
      const boundFact = (record.facts ?? []).find((entry: ProbeRecord) => entry.sessionId === sessionX)
      return boundFact !== undefined && Array.isArray(boundFact.continuedQuestionCallIds)
        && boundFact.continuedQuestionCallIds.includes(callId)
    }, 'the actual Open binding exposes the original continued candidate', 120_000)
    expect(retentionCount(rowOf(bound, sessionX, 'cold opened Session row'), 'cold opened Session row'),
      'the committed current Session has no main-view binding').toBeGreaterThanOrEqual(1)
    expectNoNewHostEvents(scene, sessionX, openBoundary, 'explicit Open and exact candidate publication')
    await submitKnown(cold, '/sessions', 'cold reader reopens the Browser after binding')
    await waitFrameAny(cold,
      ['Needs attention · Late answer', 'Needs: Late answer'],
      'the bound original continued row is visible with its exact subtype')
    expect((await cold.text()).includes('[1] Proceed'), 'the continued row opened a foreground answer modal').toBe(false)
    await cold.press('Escape')
    await waitFrameGone(cold, 'Sessions ·', 'cold Browser closes after the positive control')

    // Hold a plain follow-up turn so the original late answer is visibly queued
    // in next-step inbox before the Agent can claim it. No second scripted
    // Question is introduced, so withdrawal of THIS call is unambiguous.
    await submitKnown(cold, 'c1-nonblank-seed', 'cold reader holds the queued-reply turn')
    await waitWork(coldHost,
      event => event.kind === 'after-timed-held' && event.sessionId === sessionX,
      'the cold follow-up reaches its hold barrier')
    const answerBoundary = eventCount(scene, sessionX)
    const answerDispatched = await cold.readAuthority({ op: 'answer-continued', sessionId: sessionX, callId })
    const answer = await waitProbePhases(cold, answerDispatched.nonce,
      ['continued-answer', 'failed'], 'cold Browser original late answer')
    expect(answer.phase, 'the cold Browser late answer failed').toBe('continued-answer')
    expect(answer.outcome, 'the cold Browser late answer was not queued').toBe('queued')
    const withdrawn = await readFactsUntil(cold, record => {
      const withdrawnFact = (record.facts ?? []).find((entry: ProbeRecord) => entry.sessionId === sessionX)
      return withdrawnFact !== undefined
        && !(Array.isArray(withdrawnFact.continuedQuestionCallIds)
          && withdrawnFact.continuedQuestionCallIds.includes(callId))
        && withdrawnFact.attention !== 'question'
        && withdrawnFact.attention !== 'plan-review'
    }, 'the queued cold reply withdraws the original continued candidate', 120_000)
    expect(factOf(withdrawn, sessionX, 'withdrawn cold continued fact').attention,
      'the withdrawn cold candidate still claims answerability').not.toBe('question')
    await releaseOnce(coldHost.timedAfterBarrierPath, 'cold follow-up release')
    const reply = await scene.waitForSessionEvent(sessionX, answerBoundary,
      event => event.type === 'user/message'
        && event.data?.source?.kind === 'user-question-reply'
        && String(event.data?.source?.callId) === callId,
      'the original cold late reply becomes durable exactly once')
    expect(messageText(reply.data), 'the cold durable reply lost the original answer').toContain('Proceed')
    await scene.waitForSessionEvent(sessionX, answerBoundary, event => event.type === 'turn/end', 'cold follow-up Turn end')
    const replies = (scene.sessionEvents(sessionX) ?? []).filter(event => event.type === 'user/message'
      && event.data?.source?.kind === 'user-question-reply'
      && String(event.data?.source?.callId) === callId)
    expect(replies, 'the original cold late reply was not claimed exactly once').toHaveLength(1)

    await exitByDeclaredSignal(cold, 'cold reader')
    await scene.stopHost(coldHost)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'cold continued Question')
  }
})
