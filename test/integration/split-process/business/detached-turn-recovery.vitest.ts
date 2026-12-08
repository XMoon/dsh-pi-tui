import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type QualificationClientHandle,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { readOfficialClientRecords } from '../../../support/split-process-client.ts'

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

function releaseFile(path: string | null | undefined, label: string): void {
  if (typeof path !== 'string' || path === '') throw new Error(`${label}: no Supervisor-owned release path`)
  writeFileSync(path, 'release\n', { mode: 0o600, flag: 'wx' })
}

function expectMarker(path: string, expected: string): void {
  expect(readFileSync(path, 'utf8')).toBe(expected)
}

async function waitFrame(client: SplitProcessClient, text: string, label: string, timeoutMs = 120_000): Promise<string> {
  const started = Date.now()
  for (;;) {
    const current = await client.text()
    if (current.includes(text)) return current
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: frame never showed ${JSON.stringify(text)}; frame=${JSON.stringify(current.slice(-2000))}`)
    }
    await sleep(50)
  }
}

async function waitFrameGone(client: SplitProcessClient, text: string, label: string, timeoutMs = 30_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (!(await client.text()).includes(text)) return
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: ${JSON.stringify(text)} stayed on the frame`)
    await sleep(50)
  }
}

function composerDraft(frame: string): string | undefined {
  const lines = frame.split('\n')
  const marker = lines.findLastIndex(line => line.includes('❯'))
  if (marker < 0) return undefined
  const at = lines[marker]!.indexOf('❯')
  return lines[marker]!.slice(at + '❯'.length).trim()
}

async function waitForComposerDraft(
  client: SplitProcessClient,
  expected: string,
  label: string,
  timeoutMs = 30_000,
): Promise<void> {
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

async function waitRecordAfter(
  client: SplitProcessClient,
  afterIndex: number,
  predicate: (record: Record<string, any>) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const record = readOfficialClientRecords(client.recordFile, client.label, { allowIncompleteTail: true })
      .slice(afterIndex).find(predicate)
    if (record !== undefined) return record
    const state = await client.state()
    if (state.exited) throw new Error(`${label}: the Client exited before the required record`)
    if (Date.now() - started >= timeoutMs) {
      const late = readOfficialClientRecords(client.recordFile, client.label).slice(afterIndex).find(predicate)
      if (late !== undefined) return late
      throw new Error(`${label}: no after-boundary record within ${String(timeoutMs)}ms`)
    }
    await sleep(25)
  }
}

async function openSession(
  scene: SplitProcessScene,
  client: SplitProcessClient,
  prompt: string,
  label: string,
): Promise<string> {
  const before = new Set(await scene.sessionIds())
  await client.submit(prompt)
  const sessionId = await scene.waitForNewSessionId(before, `${label} Session`)
  await scene.waitForHostSessionHeader(sessionId, `${label} Session header`)
  await client.waitForSurfaceStatus(
    record => record.sessionOpen === true && record.openSessionId === sessionId,
    `${label} exact Session surface`,
  )
  return sessionId
}

async function waitLiveClient(
  workRoot: string,
  value: boolean,
  afterSequence: number,
  label: string,
): Promise<number> {
  const event = await fixtureHelpers.waitForC1WorkEvent(
    workRoot,
    candidate => candidate.kind === 'has-live-client' && candidate.value === value && candidate.sequence > afterSequence,
    label,
  )
  return event.sequence as number
}

async function hostIdentity(scene: SplitProcessScene, host: SplitProcessHostHandle): Promise<Record<string, any>> {
  return (await scene.hostStatus(host)).localHost as Record<string, any>
}

async function expectHostIdentityKept(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  before: Record<string, any>,
  label: string,
): Promise<void> {
  const after = await hostIdentity(scene, host)
  expect(after.hostPid, `${label}: Host PID`).toBe(before.hostPid)
  expect(after.instanceId, `${label}: Host instance`).toBe(before.instanceId)
  expect(after.hostStarttime, `${label}: Linux Host birth`).toBe(before.hostStarttime)
  expect(after.hostKernelIdentity, `${label}: native Host birth`).toEqual(before.hostKernelIdentity)
}

function expectNativeBusinessKill(exit: { code: number | null; signal: string | null }, label: string): void {
  expect(
    exit.code === null && exit.signal === 'SIGKILL' || exit.code === 137 && exit.signal === null,
    `${label}: unexpected native business-kill terminal ${JSON.stringify(exit)}`,
  ).toBe(true)
}

async function killBusinessClient(scene: SplitProcessScene, client: SplitProcessClient, label: string): Promise<void> {
  const before = await client.state()
  expect(before.exited, `${label}: Client exited before the declared kill`).toBe(false)
  expect(before.businessStates.length, `${label}: no captured business identity`).toBeGreaterThan(0)
  const sent = await client.killBusiness()
  expect(sent.signal).toBe('SIGKILL')
  expect(before.businessStates.map(value => value.pid)).toContain(sent.pid)
  expectNativeBusinessKill(await client.waitForExit(), `${label} waitForExit`)
  const closed = await client.close()
  expectNativeBusinessKill(closed, `${label} close`)
  const receipt = await scene.readSupervisorReceipt()
  const row = (receipt.processClients ?? []).find(value => value.clientId === client.clientId) as Record<string, any> | undefined
  expect(row, `${label}: Supervisor Client receipt`).toBeDefined()
  expect(row?.businessKillSent, `${label}: successful business-kill dispatch`).toBe(true)
  expect(row?.exited, `${label}: Supervisor terminal state`).toBe(true)
  expect(row?.verifiedTerminal?.kind, `${label}: verified native terminal kind`).toBe('native')
  expectNativeBusinessKill(
    { code: row?.verifiedTerminal?.code ?? null, signal: row?.verifiedTerminal?.signal ?? null },
    `${label} verified native terminal`,
  )
  expect(row?.businessIdentities).toContainEqual(expect.objectContaining({ pid: sent.pid, birth: sent.birth }))
}

async function exitClientNormally(client: SplitProcessClient, label: string): Promise<void> {
  await client.exitGracefully()
  const exit = await client.close()
  expect(exit.code, `${label}: exit code`).toBe(0)
  expect(exit.signal, `${label}: exit signal`).toBeNull()
}

async function stopPeer(scene: SplitProcessScene, peer: QualificationClientHandle): Promise<void> {
  await scene.signalEntry(peer, 'SIGTERM')
  const terminal = await scene.finishEntry(peer)
  expect(terminal.exit, 'peer terminal').toEqual({ code: 0, signal: null })
  expect(terminal.outcome, 'peer terminal outcome').toBe('signal')
}

async function startOldPeer(
  scene: SplitProcessScene,
  kind: 'question' | 'approval',
  label: string,
): Promise<QualificationClientHandle> {
  const [peer] = await scene.startQualificationClients({
    mode: kind === 'question' ? 'peer-stale-question' : 'peer-stale-approval',
  })
  const ready = await scene.waitEntryRecord(peer, { m4a0: 'ready', phase: 'peer-ready' }, 120_000)
  expect(ready.phase, `${label}: peer ready phase`).toBe('peer-ready')
  const interaction = await scene.waitEntryRecord(peer, { m4a0: 'peer-interaction' }, 120_000)
  expect(interaction.kind, `${label}: peer interaction kind`).toBe(kind)
  return peer
}

test('reserves and blocks one real automatic Goal round at its round limit', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'goal-round' })
    const drivers = host.ready.entries.filter((entry: Record<string, any>) => entry.id === 'goal-round-driver')
    expect(drivers).toHaveLength(1)
    expect(drivers[0]).toMatchObject({ state: 'active', name: '@deepseek-ai/dsh-goal-round-driver' })
    client = await scene.startClient({ label: 'goal-round-c1', ...clientDirectories(scene, 'goal-round-c1') })
    const sessionId = await openSession(scene, client, 'goal-round prompt', 'goal-round')
    const created = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'goal-created',
      'Goal creation',
    )
    expect(created).toMatchObject({ goalPhase: 'active', activation: 'armed' })
    const round = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'goal-round-observed',
      'automatic Goal reservation',
    )
    expect(round.goalId).toBe(created.goalId)
    expect(round.revision).toBe(created.revision)
    expect(round.round).toBe(1)
    expect(round.agentStatus).toBe('idle')
    const admitted = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'user/message' && event.data?.source?.kind === 'goal',
      'durable Goal round',
    )
    expect(admitted.data?.source).toMatchObject({
      goalId: created.goalId,
      revision: created.revision,
      round: round.round,
    })
    const blocked = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'goal-changed' && event.operation === 'block',
      'Goal round-limit block',
    )
    expect(blocked).toMatchObject({
      goalId: created.goalId,
      blockCode: 'round-limit',
      goalPhase: 'blocked',
      activation: 'disarmed',
    })
    await exitClientNormally(client, 'goal-round-c1')
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'Goal round failed and Scene cleanup also failed')
      throw cleanupError
    }
  }
})

test('keeps a held foreground Tool running after the Client business process dies', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'foreground-tool', holdTool: true })
    client = await scene.startClient({ label: 'foreground-tool-c1', ...clientDirectories(scene, 'foreground-tool-c1'), terminal: 'business-kill' })
    const sessionId = await openSession(scene, client, 'foreground-tool prompt', 'foreground-tool')
    const started = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'tool-started' && String(event.token).includes(sessionId),
      'foreground-tool real Host tool start',
    )
    const call = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'tool/call' && event.data?.name === 'c1_foreground_tool',
      'foreground-tool durable tool/call',
    )
    expect(String(call.data?.callId)).toBe(started.callId)
    const before = await hostIdentity(scene, host)
    const cut = scene.sessionEvents(sessionId)?.length ?? 0
    await killBusinessClient(scene, client, 'foreground-tool-c1')
    await expectHostIdentityKept(scene, host, before, 'foreground-tool after business kill')
    expect((scene.sessionEvents(sessionId) ?? []).slice(cut).some(
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === started.callId,
    )).toBe(false)
    releaseFile(host.toolReleasePath, 'foreground-tool tool release')
    const result = await scene.waitForSessionEvent(
      sessionId,
      cut,
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === started.callId,
      'foreground-tool tool/result',
    )
    expect(result.data?.message?.isError).not.toBe(true)
    await scene.waitForSessionEvent(sessionId, cut, event => event.type === 'turn/end', 'foreground-tool turn/end')
    const settledEvents = scene.sessionEvents(sessionId) ?? []
    expect(settledEvents.filter(
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === started.callId,
    )).toHaveLength(1)
    expect(settledEvents.filter(
      event => event.type === 'tool/call' && event.data?.name === 'c1_foreground_tool',
    )).toHaveLength(1)

    const fresh = await scene.startClient({
      label: 'foreground-tool-c2',
      ...clientDirectories(scene, 'foreground-tool-c2'),
      sessionId,
    })
    await waitFrame(fresh, 'foreground answer', 'foreground-tool-c2 readback')
    await exitClientNormally(fresh, 'foreground-tool-c2')
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'foreground-tool failed and Scene cleanup also failed')
      throw cleanupError
    }
  }
})

test('keeps an owned background Job alive and observable without its Client', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'job' })
    client = await scene.startClient({ label: 'background-job-c1', ...clientDirectories(scene, 'background-job-c1'), terminal: 'business-kill' })
    const sessionId = await openSession(scene, client, 'background-job prompt', 'background-job')
    const registered = await fixtureHelpers.waitForC1WorkEvent(
      host.jobWorkRoot!,
      event => event.kind === 'job-event' && event.event === 'registered',
      'background-job running Job',
    )
    expect(registered.status).toBe('running')
    expect(registered.owner).toBe(sessionId)
    const before = await hostIdentity(scene, host)
    await killBusinessClient(scene, client, 'background-job-c1')
    await expectHostIdentityKept(scene, host, before, 'background-job after business kill')
    expect(fixtureHelpers.readC1WorkEvents(host.jobWorkRoot!).filter(
      event => event.kind === 'job-event' && event.jobId === registered.jobId && event.event === 'settled',
    )).toHaveLength(0)
    releaseFile(join(host.jobWorkRoot!, 'job.release'), 'background-job Job release')
    const settled = await fixtureHelpers.waitForC1WorkEvent(
      host.jobWorkRoot!,
      event => event.kind === 'job-event' && event.jobId === registered.jobId && event.event === 'settled',
      'background-job Job settlement',
    )
    expect(settled.status).toBe('completed')
    expect(settled.output).toContain('c1-job-done')
    const fresh = await scene.startClient({
      label: 'background-job-c2',
      ...clientDirectories(scene, 'background-job-c2'),
      sessionId,
    })
    await waitFrame(fresh, 'job accepted', 'background-job-c2 readback')
    await exitClientNormally(fresh, 'background-job-c2')
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'background-job failed and Scene cleanup also failed')
      throw cleanupError
    }
  }
})

test('keeps a continuable Child alive after the Client business process dies', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'child', holdChild: true })
    client = await scene.startClient({ label: 'child-continuity-c1', ...clientDirectories(scene, 'child-continuity-c1'), terminal: 'business-kill' })
    const sessionId = await openSession(scene, client, 'child-continuity prompt', 'child-continuity')
    const started = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'subagent-start',
      'child-continuity subagent/start',
    )
    expect(started.childId).not.toBe(sessionId)
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'child-stream-held' && event.sessionId === started.childId,
      'child-continuity held Child stream',
    )
    const before = await hostIdentity(scene, host)
    await killBusinessClient(scene, client, 'child-continuity-c1')
    await expectHostIdentityKept(scene, host, before, 'child-continuity after business kill')
    releaseFile(host.childReleasePath, 'child-continuity Child release')
    const ended = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'subagent-end' && event.childId === started.childId,
      'child-continuity subagent/end',
    )
    expect(ended.runId).toBe(started.runId)
    await expect.poll(async () => (scene.sessionEvents(started.childId) ?? []).filter(
      event => event.type === 'assistant/message' && JSON.stringify(event).includes('child answer'),
    ).length, { timeout: 60_000 }).toBe(1)

    const fresh = await scene.startClient({
      label: 'child-continuity-c2',
      ...clientDirectories(scene, 'child-continuity-c2'),
      sessionId,
    })
    await waitFrame(fresh, 'child delegated', 'child-continuity parent readback')
    await exitClientNormally(fresh, 'child-continuity-c2')
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'child-continuity failed and Scene cleanup also failed')
      throw cleanupError
    }
  }
})

test('reoffers a pending Question after a Client clean exit', async () => {
  const mode = 'clean'
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  let fresh: SplitProcessClient | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'question' })
    client = await scene.startClient({
      label: `${mode}-question-c1`,
      ...clientDirectories(scene, `${mode}-question-c1`),
      terminal: 'normal',
    })
    const sessionId = await openSession(scene, client, `${mode} question prompt`, mode)
    const call = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
      `${mode} question tool/call`,
    )
    const callId = String(call.data?.callId)
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'question-request' && event.sessionId === sessionId,
      `${mode} pending Question`,
    )
    await waitFrame(client, '[1] Proceed', `${mode}-c1 Question modal`)
    const before = await hostIdentity(scene, host)
    await client.signal('SIGTERM')
    const exit = await client.waitForExit()
    expect(exit).toMatchObject({ code: 0, signal: null })
    await client.close()
    await expectHostIdentityKept(scene, host, before, `${mode} after detach`)
    expect(fixtureHelpers.readC1WorkEvents(host.workloadRoot!).some(
      event => event.kind === 'question-failed' && event.sessionId === sessionId,
    )).toBe(false)

    fresh = await scene.startClient({
      label: `${mode}-question-c2`,
      ...clientDirectories(scene, `${mode}-question-c2`),
      sessionId,
    })
    await waitFrame(fresh, '[1] Proceed', `${mode}-c2 redelivered Question modal`)
    await fresh.type('1')
    await waitFrame(fresh, 'Review your answer before submit', `${mode}-c2 Question review`, 30_000)
    await fresh.press('Enter')
    const settled = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'question-settled' && event.sessionId === sessionId,
      `${mode} Question settlement`,
    )
    expect(settled.answers?.[0]?.selected?.[0]).toBe('Proceed')
    const result = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === callId,
      `${mode} Question result`,
    )
    expect(result.data?.message?.isError).not.toBe(true)
    await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'turn/end', `${mode} Question turn/end`)
    const work = fixtureHelpers.readC1WorkEvents(host.workloadRoot!)
    expect(work.filter(event => event.kind === 'question-request' && event.sessionId === sessionId)).toHaveLength(1)
    expect(work.filter(event => event.kind === 'question-settled' && event.sessionId === sessionId)).toHaveLength(1)
    await exitClientNormally(fresh, `${mode}-question-c2`)
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], `${mode} Question failed and Scene cleanup also failed`)
      throw cleanupError
    }
  }
})

test('queues one continued timed Question reply after a clean Client exit', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  let fresh: SplitProcessClient | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'question', timedQuestion: true })
    client = await scene.startClient({ label: 'timed-question-c1', ...clientDirectories(scene, 'timed-question-c1') })
    const sessionId = await openSession(scene, client, 'timed-question prompt', 'timed-question')
    const call = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
      'timed-question timed Question tool/call',
    )
    const callId = String(call.data?.callId)
    const request = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'question-request' && event.sessionId === sessionId,
      'timed-question timed Question request',
    )
    expect(request.timed).toBe(true)
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'question-failed' && event.sessionId === sessionId,
      'timed-question timed foreground end',
    )
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'question-projection' && event.callId === callId
        && Array.isArray(event.active) && event.active.some((item: Record<string, any>) => item?.callId === callId && item?.state === 'continued'),
      'timed-question continued projection',
    )
    await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === callId,
      'timed-question timed pending tool result',
    )
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'after-timed-held' && event.sessionId === sessionId,
      'timed-question held after timed Question',
    )
    const before = await hostIdentity(scene, host)
    await client.signal('SIGTERM')
    expect(await client.waitForExit()).toMatchObject({ code: 0, signal: null })
    await client.close()
    await expectHostIdentityKept(scene, host, before, 'timed-question after clean detach')

    fresh = await scene.startClient({ label: 'timed-question-c2', ...clientDirectories(scene, 'timed-question-c2'), sessionId })
    await waitFrame(fresh, 'timed-question prompt', 'timed-question-c2 history')
    await fresh.press('Down')
    await waitFrame(fresh, 'Task Quick', 'timed-question Task Quick')
    await waitFrame(fresh, 'Continue the C1 test?', 'timed-question continued row')
    await fresh.press('Enter')
    await waitFrame(fresh, '[1] Proceed', 'timed-question continued Question modal')
    await fresh.type('1')
    await waitFrame(fresh, 'Review your answer before submit', 'timed-question continued review', 30_000)
    const boundary = fresh.readRecords().length
    await fresh.press('Enter')
    await waitRecordAfter(
      fresh,
      boundary,
      record => record.m4b2s === 'qualification' && record.op === 'question-answer-continued' && record.result === 'queued',
      'timed-question queued continued answer',
    )
    releaseFile(host.timedDuplicateBarrierPath, 'timed-question duplicate answer probe')
    const duplicate = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'answer-probe' && event.phase === 'duplicate',
      'timed-question duplicate answer probe',
    )
    expect(duplicate.code).toBe('REPLY_QUEUED')
    releaseFile(host.timedAfterBarrierPath, 'timed-question after-timed release')
    await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'turn/end', 'timed-question queued reply turn/end')
    await expect.poll(async () => (scene.sessionEvents(sessionId) ?? []).filter(
      event => event.type === 'user/message' && event.data?.source?.kind === 'user-question-reply'
        && event.data?.source?.callId === callId,
    ).length, { timeout: 60_000 }).toBe(1)
    const replies = (scene.sessionEvents(sessionId) ?? []).filter(
      event => event.type === 'user/message' && event.data?.source?.kind === 'user-question-reply'
        && event.data?.source?.callId === callId,
    )
    expect(replies).toHaveLength(1)
    releaseFile(host.timedExpiredBarrierPath, 'timed-question expired answer probe')
    const expired = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'answer-probe' && event.phase === 'expired',
      'timed-question expired answer probe',
    )
    expect(expired.value).toBe(false)
    await exitClientNormally(fresh, 'timed-question-c2')
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'timed-question failed and Scene cleanup also failed')
      throw cleanupError
    }
  }
})

test('ignores a stale authenticated question peer result', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  let fresh: SplitProcessClient | undefined
  let readback: SplitProcessClient | undefined
  let peer: QualificationClientHandle | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'question', questionEligibility: true })
    let liveSequence = await waitLiveClient(host.workloadRoot!, false, 0, 'stale-question initial Gateway eligibility')
    releaseFile(host.eligibilityBarrierPath, 'stale-question non-answering Peer probe')
    const negative = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'non-answering-peer',
      'stale-question non-answering Peer negative',
    )
    expect(negative.opened).toBe(false)
    expect(negative.code).toBe('gateway/interactions-forbidden')
    expect(negative.liveClient).toBe(false)
    client = await scene.startClient({ label: 'stale-question-c1', ...clientDirectories(scene, 'stale-question-c1'), terminal: 'business-kill' })
    liveSequence = await waitLiveClient(host.workloadRoot!, true, liveSequence, 'stale-question attached Gateway eligibility')
    const sessionId = await openSession(scene, client, 'stale-question prompt', 'stale-question')
    const call = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
      'stale-question question tool/call',
    )
    const callId = String(call.data?.callId)
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'question-request' && event.sessionId === sessionId,
      'stale-question pending Question',
    )
    await waitFrame(client, '[1] Proceed', 'stale-question-c1 Question modal')
    const before = await hostIdentity(scene, host)
    await killBusinessClient(scene, client, 'stale-question-c1')
    await expectHostIdentityKept(scene, host, before, 'stale-question after business kill')
    liveSequence = await waitLiveClient(host.workloadRoot!, false, liveSequence, 'stale-question detached Gateway eligibility')
    expect(fixtureHelpers.readC1WorkEvents(host.workloadRoot!).some(
      event => event.kind === 'question-failed' && event.sessionId === sessionId,
    )).toBe(false)
    peer = await startOldPeer(scene, 'question', 'stale-question')
    liveSequence = await waitLiveClient(host.workloadRoot!, true, liveSequence, 'stale-question recovered Gateway eligibility')

    fresh = await scene.startClient({ label: 'stale-question-c2', ...clientDirectories(scene, 'stale-question-c2'), sessionId })
    await waitFrame(fresh, '[1] Proceed', 'stale-question-c2 Question modal')
    await fresh.type('1')
    await waitFrame(fresh, 'Review your answer before submit', 'stale-question-c2 Question review', 30_000)
    await fresh.press('Enter')
    const settled = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'question-settled' && event.sessionId === sessionId,
      'stale-question Question settlement',
    )
    expect(settled.answers?.[0]?.selected?.[0]).toBe('Proceed')
    const result = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === callId,
      'stale-question successful Question result',
    )
    expect(result.data?.message?.isError).not.toBe(true)
    await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'turn/end', 'stale-question turn/end')
    await exitClientNormally(fresh, 'stale-question-c2')

    const staleCut = scene.sessionEvents(sessionId)?.length ?? 0
    const stale = await scene.sendStalePeerResult(peer, 'question')
    expect(stale).toMatchObject({ kind: 'question', ok: true })
    expect(stale.eventId).not.toBe('')
    expect(stale.clientId).not.toBe('')
    await stopPeer(scene, peer)
    liveSequence = await waitLiveClient(host.workloadRoot!, false, liveSequence, 'stale-question Peer retired')

    readback = await scene.startClient({ label: 'stale-question-c3', ...clientDirectories(scene, 'stale-question-c3'), sessionId })
    liveSequence = await waitLiveClient(host.workloadRoot!, true, liveSequence, 'stale-question readback Gateway eligibility')
    await waitFrame(readback, 'question answered', 'stale-question-c3 settled transcript')
    const viewport = await readback.text()
    expect(viewport).not.toContain('○ Review')
    expect(viewport).not.toContain('✓ Review')
    const work = fixtureHelpers.readC1WorkEvents(host.workloadRoot!)
    expect(work.filter(event => event.kind === 'question-request' && event.sessionId === sessionId)).toHaveLength(1)
    expect(work.filter(event => event.kind === 'question-settled' && event.sessionId === sessionId)).toHaveLength(1)
    expect((scene.sessionEvents(sessionId) ?? []).filter(
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === callId,
    )).toHaveLength(1)
    expect((scene.sessionEvents(sessionId) ?? []).slice(staleCut).filter(
      event => event.type === 'tool/result',
    )).toHaveLength(0)
    await exitClientNormally(readback, 'stale-question-c3')
    await waitLiveClient(host.workloadRoot!, false, liveSequence, 'stale-question final Gateway eligibility')
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'stale-question failed and Scene cleanup also failed')
      throw cleanupError
    }
  }
})

test('reoffers a detached allow Approval exactly once', async () => {
  const scenario = 'approval-allow'
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  let fresh: SplitProcessClient | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario })
    client = await scene.startClient({ label: `${scenario}-c1`, ...clientDirectories(scene, `${scenario}-c1`), terminal: 'business-kill' })
    const sessionId = await openSession(scene, client, `${scenario} prompt`, scenario)
    const asked = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'approval/asked',
      `${scenario} approval/asked`,
    )
    const requestId = String(asked.data?.id)
    const request = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'approval-request',
      `${scenario} Host Approval request`,
    )
    expect(request.toolName).toBe('bash')
    await waitFrame(client, '[y] Allow once', `${scenario}-c1 Approval sheet`)
    const before = await hostIdentity(scene, host)
    await killBusinessClient(scene, client, `${scenario}-c1`)
    await expectHostIdentityKept(scene, host, before, `${scenario} after business kill`)
    expect(fixtureHelpers.readC1WorkEvents(host.workloadRoot!).some(
      event => event.kind === 'approval-settled',
    )).toBe(false)

    fresh = await scene.startClient({
      label: `${scenario}-c2`,
      ...clientDirectories(scene, `${scenario}-c2`),
      sessionId,
    })
    await waitFrame(fresh, 'Allow once', `${scenario}-c2 Approval sheet`)
    await fresh.type('y')
    const decided = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'approval/decided' && String(event.data?.id) === requestId,
      `${scenario} approval/decided`,
    )
    expect(decided.data?.outcome).toBe('allowed-once')
    expect((scene.sessionEvents(sessionId) ?? []).filter(
      event => event.type === 'approval/decided' && String(event.data?.id) === requestId,
    )).toHaveLength(1)
    const settled = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'approval-settled' && event.outcome === 'allowed-once',
      `${scenario} Approval settlement`,
    )
    expect(settled.outcome).toBe('allowed-once')
    const marker = join(host.workloadRoot!, `${scenario}.marker`)
    const toolResult = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === String(request.callId),
      `${scenario} tool result`,
    )
    expect(toolResult.data?.message?.isError).not.toBe(true)
    expect(existsSync(marker)).toBe(true)
    expectMarker(marker, 'c1-approval-allow')
    await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'turn/end', `${scenario} turn/end`)
    await exitClientNormally(fresh, `${scenario}-c2`)
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], `${scenario} failed and Scene cleanup also failed`)
      throw cleanupError
    }
  }
})

test('ignores a stale authenticated approval peer result', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  let fresh: SplitProcessClient | undefined
  let peer: QualificationClientHandle | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'approval-allow' })
    client = await scene.startClient({ label: 'stale-approval-c1', ...clientDirectories(scene, 'stale-approval-c1'), terminal: 'business-kill' })
    const sessionId = await openSession(scene, client, 'stale-approval prompt', 'stale-approval')
    const asked = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'approval/asked',
      'stale-approval approval/asked',
    )
    const requestId = String(asked.data?.id)
    const request = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'approval-request' && event.sessionId === sessionId,
      'stale-approval Host Approval request',
    )
    expect(request.toolName).toBe('bash')
    await waitFrame(client, '[y] Allow once', 'stale-approval-c1 Approval sheet')
    const before = await hostIdentity(scene, host)
    await killBusinessClient(scene, client, 'stale-approval-c1')
    await expectHostIdentityKept(scene, host, before, 'stale-approval after business kill')
    expect(fixtureHelpers.readC1WorkEvents(host.workloadRoot!).some(
      event => event.kind === 'approval-settled' && event.callId === request.callId,
    )).toBe(false)
    peer = await startOldPeer(scene, 'approval', 'stale-approval')

    fresh = await scene.startClient({ label: 'stale-approval-c2', ...clientDirectories(scene, 'stale-approval-c2'), sessionId })
    await waitFrame(fresh, 'Reject', 'stale-approval-c2 Approval sheet')
    await fresh.type('n')
    const decided = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'approval/decided' && String(event.data?.id) === requestId,
      'stale-approval approval/decided',
    )
    expect(decided.data?.outcome).toBe('rejected')
    const settled = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'approval-settled' && event.callId === request.callId,
      'stale-approval Host settlement',
    )
    expect(settled.outcome).toBe('rejected')
    const result = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === String(request.callId),
      'stale-approval rejected command result',
    )
    expect(result.data?.message?.isError).toBe(true)
    expect(existsSync(join(host.workloadRoot!, 'approval-allow.marker'))).toBe(false)
    await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'turn/end', 'stale-approval rejected turn/end')
    const staleCut = scene.sessionEvents(sessionId)?.length ?? 0
    const stale = await scene.sendStalePeerResult(peer, 'approval')
    expect(stale).toMatchObject({ kind: 'approval', ok: true })
    expect(stale.eventId).not.toBe('')
    expect(stale.clientId).not.toBe('')
    const decisions = (scene.sessionEvents(sessionId) ?? []).filter(
      event => event.type === 'approval/decided' && String(event.data?.id) === requestId,
    )
    expect(decisions).toHaveLength(1)
    expect(decisions[0]?.data?.outcome).toBe('rejected')
    expect((scene.sessionEvents(sessionId) ?? []).slice(staleCut).filter(
      event => event.type === 'approval/decided' || event.type === 'tool/result',
    )).toHaveLength(0)
    expect(existsSync(join(host.workloadRoot!, 'approval-allow.marker'))).toBe(false)
    await exitClientNormally(fresh, 'stale-approval-c2')
    await stopPeer(scene, peer)
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'stale-approval failed and Scene cleanup also failed')
      throw cleanupError
    }
  }
})

test('settles a pending Approval as cancelled and ignores a late allow', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'approval-allow', cancelAgent: true })
    client = await scene.startClient({ label: 'cancelled-approval-c1', ...clientDirectories(scene, 'cancelled-approval-c1') })
    const sessionId = await openSession(scene, client, 'cancelled-approval prompt', 'cancelled-approval')
    const asked = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'approval/asked',
      'cancelled-approval approval/asked',
    )
    const requestId = String(asked.data?.id)
    await waitFrame(client, '[y] Allow once', 'cancelled-approval Approval sheet')
    releaseFile(host.cancelAgentBarrierPath, 'cancelled-approval Agent cancel')
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'agent-cancel-requested',
      'cancelled-approval Agent cancel request',
    )
    const decided = await scene.waitForSessionEvent(
      sessionId,
      0,
      event => event.type === 'approval/decided' && String(event.data?.id) === requestId,
      'cancelled-approval approval/decided',
    )
    expect(decided.data?.outcome).toBe('cancelled')
    await waitFrameGone(client, '[y] Allow once', 'cancelled-approval Approval sheet withdrawal')
    // The official request is already terminal and its sheet is gone, so the
    // late allow must become ordinary editor text rather than a Host decision.
    await client.type('y')
    await waitForComposerDraft(client, 'y', 'cancelled-approval late allow reached the composer')
    await client.press('Ctrl+U')
    await waitForComposerDraft(client, '', 'cancelled-approval late allow cleared from the composer')
    expect(existsSync(join(host.workloadRoot!, 'approval-allow.marker'))).toBe(false)
    expect((scene.sessionEvents(sessionId) ?? []).filter(
      event => event.type === 'approval/decided' && String(event.data?.id) === requestId,
    )).toHaveLength(1)
    await exitClientNormally(client, 'cancelled-approval-c1')
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'cancelled-approval failed and Scene cleanup also failed')
      throw cleanupError
    }
  }
})

test('answers the original pending interaction exactly once after HMR', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    for (const kind of ['question', 'approval'] as const) {
      const host = await scene.startHost({ scenario: kind === 'question' ? 'question' : 'approval-allow' })
      const client = await scene.startClient({
        label: `interaction-hmr-${kind}`,
        ...clientDirectories(scene, `interaction-hmr-${kind}`),
        hmr: 'replace',
      })
      const sessionId = await openSession(scene, client, `interaction-hmr ${kind} prompt`, `interaction-hmr-${kind}`)
      let requestId: string | undefined
      let approvalCallId: string | undefined
      if (kind === 'question') {
        const call = await scene.waitForSessionEvent(
          sessionId,
          0,
          event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
          'interaction-hmr question tool/call',
        )
        requestId = String(call.data?.callId)
        await waitFrame(client, '[1] Proceed', 'interaction-hmr initial Question modal')
      } else {
        const asked = await scene.waitForSessionEvent(
          sessionId,
          0,
          event => event.type === 'approval/asked',
          'interaction-hmr approval/asked',
        )
        requestId = String(asked.data?.id)
        const request = await fixtureHelpers.waitForC1WorkEvent(
          host.workloadRoot!,
          event => event.kind === 'approval-request',
          'interaction-hmr Host Approval request',
        )
        approvalCallId = String(request.callId)
        await waitFrame(client, '[y] Allow once', 'interaction-hmr initial Approval')
      }
      const before = await client.waitForSurfaceStatus(
        record => record.surfaceMounted === true && record.sessionOpen === true && record.openSessionId === sessionId,
        'interaction-hmr initial surface',
      )
      const hostBefore = await hostIdentity(scene, host)
      const boundary = client.readRecords().length
      await client.signal('SIGUSR2')
      const start = await waitRecordAfter(
        client,
        boundary,
        record => record.m4b2s === 'qualification' && record.op === 'hmr-revision-start',
        'interaction-hmr HMR start',
      )
      const retired = await waitRecordAfter(
        client,
        boundary,
        record => record.m4b2s === 'qualification' && record.op === 'hmr-revision-retired',
        'interaction-hmr HMR retired',
      )
      const ready = await waitRecordAfter(
        client,
        boundary,
        record => record.m4b2s === 'qualification' && record.op === 'hmr-revision-ready',
        'interaction-hmr HMR ready',
      )
      expect(start.revision).not.toBe(before.surfaceRevision)
      expect(retired.revision).toBe(before.surfaceRevision)
      const after = await client.waitForSurfaceStatus(
        record => record.surfaceMounted === true && record.surfaceRevision === ready.revision,
        'interaction-hmr replacement surface',
      )
      expect(after.pid).toBe(before.pid)
      expect(after.generationId).toBe(before.generationId)
      expect(after.openSessionId).toBe(sessionId)
      await expectHostIdentityKept(scene, host, hostBefore, `interaction-hmr ${kind} HMR`)
      expect(client.readRecords().filter(
        record => record.m4b2s === 'qualification' && record.op === 'interaction-startup-gate',
      )).toHaveLength(1)

      if (kind === 'question') {
        await waitFrame(client, '[1] Proceed', 'interaction-hmr new Question modal')
        await client.type('1')
        await waitFrame(client, 'Review your answer before submit', 'interaction-hmr new Question review', 30_000)
        await client.press('Enter')
        const settled = await fixtureHelpers.waitForC1WorkEvent(
          host.workloadRoot!,
          event => event.kind === 'question-settled' && event.sessionId === sessionId,
          'interaction-hmr Question settlement',
        )
        expect(settled.answers?.[0]?.selected?.[0]).toBe('Proceed')
        const result = await scene.waitForSessionEvent(
          sessionId,
          0,
          event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === requestId,
          'interaction-hmr Question result',
        )
        expect(result.data?.message?.isError).not.toBe(true)
        const work = fixtureHelpers.readC1WorkEvents(host.workloadRoot!).filter(event => event.sessionId === sessionId)
        expect(work.filter(event => event.kind === 'question-request')).toHaveLength(1)
        expect(work.filter(event => event.kind === 'question-settled')).toHaveLength(1)
        expect(work.some(event => event.kind === 'question-failed')).toBe(false)
      } else {
        await waitFrame(client, '[y] Allow once', 'interaction-hmr new Approval surface')
        await client.type('y')
        const decided = await scene.waitForSessionEvent(
          sessionId,
          0,
          event => event.type === 'approval/decided' && String(event.data?.id) === requestId,
          'interaction-hmr approval/decided',
        )
        expect(decided.data?.outcome).toBe('allowed-once')
        const marker = join(host.workloadRoot!, 'approval-allow.marker')
        expect(existsSync(marker)).toBe(true)
        expectMarker(marker, 'c1-approval-allow')
        expect((scene.sessionEvents(sessionId) ?? []).filter(
          event => event.type === 'approval/decided' && String(event.data?.id) === requestId,
        )).toHaveLength(1)
        const result = await scene.waitForSessionEvent(
          sessionId,
          0,
          event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === approvalCallId,
          'interaction-hmr Approval tool result',
        )
        expect(result.data?.message?.isError).not.toBe(true)
        expect((scene.sessionEvents(sessionId) ?? []).filter(
          event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === approvalCallId,
        )).toHaveLength(1)
      }
      await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'turn/end', `interaction-hmr ${kind} turn/end`)
      await client.type('\x15')
      await exitClientNormally(client, `interaction-hmr-${kind}`)
      await scene.stopHost(host)
    }
  } catch (error) {
    primary = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'interaction-hmr failed and Scene cleanup also failed')
      throw cleanupError
    }
  }
})
