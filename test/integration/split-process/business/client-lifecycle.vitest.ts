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

/**
 * The active Host Loader rows whose live fiber is the continuity fact. A
 * Client-only Surface revision must not re-mount any of them; comparing row
 * ids alone would accept a replaced fiber.
 */
const PROTECTED_HOST_ROWS = [
  'agent',
  'session',
  'job-controller',
  'typert-gateway',
  'split-host-connection',
  'split-host-api-remotes',
  'split-host-file-upload',
  'split-host-session-stats',
  'split-host-turn-outline',
  'split-host-session-controller',
  'split-host-settings-controller',
  'deepseek-account',
  'split-host-session-log-download',
  'split-host-pi-tui-runtime',
  'pi-tui-performance-host',
  'pi-tui-visual-tools',
]

type ProtectedHostRow = { state: string; fiberUid: number }

function protectedHostRows(
  status: Record<string, any>,
): Map<string, ProtectedHostRow> {
  const rows = new Map<string, ProtectedHostRow>()
  for (const entry of status.entries ?? []) {
    if (!PROTECTED_HOST_ROWS.includes(entry.id)) continue
    rows.set(entry.id, { state: entry.state, fiberUid: entry.fiberUid })
  }
  return rows
}

async function frame(client: SplitProcessClient): Promise<string> {
  return await client.text()
}

async function waitFrame(client: SplitProcessClient, text: string, label: string, timeoutMs = 120_000): Promise<string> {
  const started = Date.now()
  for (;;) {
    const current = await frame(client)
    if (current.includes(text)) return current
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: frame never showed ${JSON.stringify(text)}; frame=${JSON.stringify(current.slice(-2000))}`)
    }
    await sleep(50)
  }
}

async function waitFrameGone(client: SplitProcessClient, text: string, label: string, timeoutMs = 120_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (!(await frame(client)).includes(text)) return
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: ${JSON.stringify(text)} stayed on the frame`)
    await sleep(50)
  }
}

function releaseFile(path: string | null | undefined, label: string): void {
  if (typeof path !== 'string' || path === '') throw new Error(`${label}: no Supervisor-owned release path`)
  writeFileSync(path, 'release\n', { mode: 0o600, flag: 'wx' })
}

async function settleInitialPrompt(
  scene: SplitProcessScene,
  client: SplitProcessClient,
  host: SplitProcessHostHandle,
  prompt: string,
  holdEvent: 'long-turn-held' | 'job-event' | undefined,
  label: string,
): Promise<string> {
  const before = new Set(await scene.sessionIds())
  await client.submit(prompt)
  const sessionId = await scene.waitForNewSessionId(before, `${label} Session`)
  if (holdEvent === 'long-turn-held') {
    await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!, event => event.kind === 'long-turn-held' && event.sessionId === sessionId,
      `${label} held Turn`)
    releaseFile(host.holdReleasePath, `${label} long-turn release`)
    await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'turn/end', `${label} settled Turn`)
  } else if (holdEvent === 'job-event') {
    await fixtureHelpers.waitForC1WorkEvent(host.jobWorkRoot!, event => event.kind === 'job-event' && event.event === 'registered',
      `${label} running Job`)
  }
  return sessionId
}

async function disposeScene(scene: SplitProcessScene, primary: unknown, label: string): Promise<void> {
  try {
    await scene.dispose()
  } catch (cleanupError) {
    if (primary !== undefined) throw new AggregateError([primary, cleanupError], `${label} failed and its Scene cleanup also failed`)
    throw cleanupError
  }
}

async function exitChat(client: SplitProcessClient, label: string, expectedCode = 0): Promise<void> {
  if (client.closed) return
  await client.exitGracefully()
  const facts = await client.close()
  expect(facts.code, `${label} exit code`).toBe(expectedCode)
  expect(facts.signal, `${label} exit signal`).toBeNull()
}

async function closeHost(scene: SplitProcessScene, host: SplitProcessHostHandle): Promise<void> {
  if (host.exited) return
  await scene.stopHost(host)
}

test('keeps a real Host Job running across HMR and observes its settlement after HMR', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'job' })
    const directories = clientDirectories(scene, 'hmr-job')
    directories.cwd = scene.installation.profileDir
    client = await scene.startClient({ label: 'hmr-job', ...directories, hmr: 'replace' })
    const sessionId = await settleInitialPrompt(scene, client, host, 'job hmr prompt', 'job-event', 'job HMR')
    const job = await fixtureHelpers.waitForC1WorkEvent(host.jobWorkRoot!, event => event.kind === 'job-event' && event.event === 'registered',
      'job HMR running Job')
    expect(job.status).toBe('running')
    const before = await client.waitForSurfaceStatus(record => record.sessionOpen === true && record.openSessionId === sessionId,
      'job HMR initial surface')
    const hostBefore = await scene.hostStatus(host)
    const jobRowBefore = protectedHostRows(hostBefore).get('job-controller')
    expect(jobRowBefore?.state, 'job HMR: job-controller was not active before HMR').toBe('active')
    expect(Number.isInteger(jobRowBefore?.fiberUid), 'job HMR: job-controller had no live fiber UID').toBe(true)
    const jobOwner = job.owner
    await client.signal('SIGUSR2')
    await client.waitForRecord(record => record.m4b2s === 'qualification' && record.op === 'hmr-revision-start', 'job HMR start')
    await client.waitForRecord(record => record.m4b2s === 'qualification' && record.op === 'hmr-revision-retired', 'job HMR retired')
    const ready = await client.waitForRecord(record => record.m4b2s === 'qualification' && record.op === 'hmr-revision-ready', 'job HMR ready')
    const after = await client.waitForSurfaceStatus(record => record.surfaceRevision === ready.revision && record.sessionOpen === true
      && record.openSessionId === sessionId, 'job HMR new surface Session')
    expect(after.pid).toBe(before.pid)
    expect(after.generationId).toBe(before.generationId)
    expect(after.openSessionId).toBe(sessionId)
    expect(after.owners).toMatchObject({ sessions: 1, jobs: 1 })
    expect(after.privateNamespaces).toBe(3)
    const hostAfter = await scene.hostStatus(host)
    expect(hostAfter.localHost.hostPid).toBe(hostBefore.localHost.hostPid)
    expect(hostAfter.localHost.instanceId).toBe(hostBefore.localHost.instanceId)
    const jobRowAfter = protectedHostRows(hostAfter).get('job-controller')
    expect(jobRowAfter?.state, 'job HMR: job-controller left active state').toBe('active')
    expect(jobRowAfter?.fiberUid, 'job HMR: job-controller was re-mounted').toBe(jobRowBefore?.fiberUid)
    expect(fixtureHelpers.readC1WorkEvents(host.jobWorkRoot!)).not.toContainEqual(
      expect.objectContaining({ kind: 'job-event', jobId: job.jobId, event: 'settled' }),
    )
    releaseFile(join(host.jobWorkRoot!, 'job.release'), 'job HMR job release')
    const settled = await fixtureHelpers.waitForC1WorkEvent(host.jobWorkRoot!,
      event => event.kind === 'job-event' && event.jobId === job.jobId && event.event === 'settled',
      'job HMR settled Job', 120_000)
    expect(settled.status).toBe('completed')
    expect(settled.owner).toBe(jobOwner)
    await exitChat(client, 'job HMR Client')
    await closeHost(scene, host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'job HMR')
  }
})

test('exits only on the second real Ctrl+C/Ctrl+D chord and preserves the Session', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let ctrlC: SplitProcessClient | undefined
  let ctrlD: SplitProcessClient | undefined
  let recovered: SplitProcessClient | undefined
  let primary: unknown
  try {
    host = await scene.startHost()
    ctrlC = await scene.startClient({ label: 'ctrl-c', ...clientDirectories(scene, 'ctrl-c') })
    const before = new Set(await scene.sessionIds())
    await ctrlC.submit('t63 prompt')
    const sessionId = await scene.waitForNewSessionId(before, 'T63 Session')
    await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'turn/end', 'T63 settled Turn')
    await waitFrame(ctrlC, 't63 prompt', 'T63 settled surface')
    await ctrlC.press('Ctrl+C')
    await waitFrame(ctrlC, 'again to exit', 'T63 Ctrl+C armed')
    await waitFrameGone(ctrlC, 'again to exit', 'T63 Ctrl+C expired')
    expect((await ctrlC.state()).exited).toBe(false)
    await ctrlC.press('Ctrl+C')
    await waitFrame(ctrlC, 'again to exit', 'T63 Ctrl+C re-armed')
    await ctrlC.press('Ctrl+C')
    const cExit = await ctrlC.waitForExit(120_000)
    expect(cExit).toMatchObject({ code: 0, signal: null })
    await ctrlC.close()

    ctrlD = await scene.startClient({ label: 'ctrl-d', ...clientDirectories(scene, 'ctrl-d'), sessionId })
    await waitFrame(ctrlD, 't63 prompt', 'T63 Ctrl+D history')
    await ctrlD.press('Ctrl+D')
    await waitFrame(ctrlD, 'again to exit', 'T63 Ctrl+D armed')
    await waitFrameGone(ctrlD, 'again to exit', 'T63 Ctrl+D expired')
    expect((await ctrlD.state()).exited).toBe(false)
    await ctrlD.press('Ctrl+D')
    await waitFrame(ctrlD, 'again to exit', 'T63 Ctrl+D re-armed')
    await ctrlD.press('Ctrl+D')
    const dExit = await ctrlD.waitForExit(120_000)
    expect(dExit).toMatchObject({ code: 0, signal: null })
    await ctrlD.close()

    recovered = await scene.startClient({ label: 'ctrl-recovered', ...clientDirectories(scene, 'ctrl-recovered'), sessionId })
    await waitFrame(recovered, 't63 prompt', 'T63 history after both exits')
    expect((await scene.hostStatus(host)).localHost.hostPid).toBe(host.ready.localHost.hostPid)
    await exitChat(recovered, 'T63 recovery')
    await closeHost(scene, host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'T63')
  }
})
