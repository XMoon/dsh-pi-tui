import { mkdirSync, writeFileSync } from 'node:fs'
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
