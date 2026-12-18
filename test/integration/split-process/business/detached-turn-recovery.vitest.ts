import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import {
  createSplitProcessScene,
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
