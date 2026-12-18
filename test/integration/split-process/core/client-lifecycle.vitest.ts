import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  readdirSync,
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

type WorkEvent = Record<string, any>

const fixtureHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  readC1WorkEvents(root: string): WorkEvent[]
  waitForC1WorkEvent(root: string, predicate: (event: WorkEvent) => boolean, label: string, timeoutMs?: number): Promise<WorkEvent>
}

const sessionHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-sessions.mjs')).href
) as {
  hostUserTexts(events: WorkEvent[]): string[]
  hostAssistantHasText(events: WorkEvent[], text: string): boolean
}

function scopeScratch(scene: SplitProcessScene): string[] {
  return readdirSync(scene.scopeDir).filter(name => name.startsWith('host-scratch-')).sort()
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

function expectHostRowsKept(
  before: Map<string, ProtectedHostRow>,
  after: Map<string, ProtectedHostRow>,
  label: string,
): void {
  expect(before.size, `${label}: not every protected Host row was active before HMR`).toBe(PROTECTED_HOST_ROWS.length)
  for (const id of PROTECTED_HOST_ROWS) {
    const expected = before.get(id)
    const actual = after.get(id)
    expect(expected, `${label}: row ${id} was not active before HMR`).toBeDefined()
    expect(expected?.state, `${label}: row ${id} was not active before HMR`).toBe('active')
    expect(Number.isInteger(expected?.fiberUid), `${label}: row ${id} had no live fiber UID`).toBe(true)
    expect(actual, `${label}: row ${id} left the active inventory`).toBeDefined()
    expect(actual?.state, `${label}: row ${id} left active state`).toBe('active')
    expect(actual?.fiberUid, `${label}: row ${id} was re-mounted`).toBe(expected?.fiberUid)
  }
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

/**
 * Portable terminal-state observation for a recorded PID. An absent process
 * and a zombie are both terminal; an unreadable or permission-denied record is
 * NOT terminal and must fail the negative control.
 */
function processState(pid: number): 'gone' | 'terminal' | 'live' | 'unknown' {
  if (!Number.isInteger(pid) || pid <= 0) return 'unknown'
  try {
    process.kill(pid, 0)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return 'gone'
    if (code === 'EPERM') return 'live'
    return 'unknown'
  }
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8')
      const end = stat.lastIndexOf(')')
      const state = stat.slice(end + 2, end + 3)
      return state === 'Z' || state === 'X' ? 'terminal' : 'live'
    }
    if (process.platform === 'darwin') {
      const state = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim()
      if (state === '') return 'gone'
      return state.startsWith('Z') ? 'terminal' : 'live'
    }
    return 'unknown'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ESRCH' ? 'gone' : 'unknown'
  }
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

test.skipIf(process.platform !== 'linux')(
  'loses the terminal owner without stopping the Host and reconnects a fresh Client',
  async () => {
    const scene = await createSplitProcessScene()
    let host: SplitProcessHostHandle | undefined
    let ownerClient: SplitProcessClient | undefined
    let fresh: SplitProcessClient | undefined
    let primary: unknown
    try {
      host = await scene.startHost()
      const hostBefore = await scene.hostStatus(host)
      const directories = clientDirectories(scene, 'terminal-owner-loss')
      ownerClient = await scene.startClient({ label: 'terminal-owner-loss', ...directories, terminal: 'terminal-owner-loss' })
      expect(ownerClient.ready.surfaceMounted).toBe(true)
      expect(ownerClient.ready.hostPid).toBe(hostBefore.localHost.hostPid)
      const businessPid = ownerClient.ready.businessPid
      expect(Number.isInteger(businessPid)).toBe(true)
      const terminal = await ownerClient.loseTerminalOwner()
      expect(terminal.kind).toBe('owner-loss')
      expect(terminal.ownerExit).toEqual({ code: null, signal: 'SIGKILL' })
      expect(['gone', 'terminal']).toContain(processState(businessPid))
      expect(terminal.hostPid).toBe(hostBefore.localHost.hostPid)
      const after = await scene.hostStatus(host)
      expect(after.localHost.hostPid).toBe(hostBefore.localHost.hostPid)
      expect(after.localHost.instanceId).toBe(hostBefore.localHost.instanceId)
      const freshDirs = clientDirectories(scene, 'terminal-owner-loss-reuse')
      fresh = await scene.startClient({ label: 'terminal-owner-loss-reuse', ...freshDirs })
      expect(fresh.ready.hostPid).toBe(hostBefore.localHost.hostPid)
      expect(fresh.ready.surfaceMounted).toBe(true)
      await expect(fresh.loseTerminalOwner()).rejects.toThrow(/declared the terminal-owner-loss|not declare/)
      await exitChat(fresh, 'terminal-owner-loss reuse Client')
      await closeHost(scene, host)
    } catch (error) {
      primary = error
      throw error
    } finally {
      try {
        await scene.dispose()
      } catch (cleanupError) {
        if (primary !== undefined) {
          throw new AggregateError([primary, cleanupError], 'the terminal-owner-loss test failed and its Scene cleanup also failed')
        }
        throw cleanupError
      }
    }
  },
)

test('replaces the settled Client surface without changing the Host and submits through the new surface', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'long-turn' })
    client = await scene.startClient({ label: 'hmr-settled', ...clientDirectories(scene, 'hmr-settled'), hmr: 'replace' })
    const sessionId = await settleInitialPrompt(scene, client, host, 'settled hmr initial prompt', 'long-turn-held', 'settled HMR')
    await waitFrame(client, 'long-turn answer 1', 'settled HMR initial answer')
    const before = await client.waitForSurfaceStatus(
      record => record.surfaceMounted === true && record.sessionOpen === true && record.openSessionId === sessionId,
      'settled HMR initial surface',
    )
    expect(before.surfaceRevision).toBeTypeOf('number')
    const hostBefore = await scene.hostStatus(host)
    const rowsBefore = protectedHostRows(hostBefore)
    await client.signal('SIGUSR2')
    const start = await client.waitForRecord(record => record.m4b2s === 'qualification' && record.op === 'hmr-revision-start', 'settled HMR start')
    const retired = await client.waitForRecord(record => record.m4b2s === 'qualification' && record.op === 'hmr-revision-retired', 'settled HMR retired')
    const ready = await client.waitForRecord(record => record.m4b2s === 'qualification' && record.op === 'hmr-revision-ready', 'settled HMR ready')
    const after = await client.waitForSurfaceStatus(
      record => record.surfaceRevision === ready.revision && record.surfaceMounted === true,
      'settled HMR new surface',
    )
    expect(start.revision).not.toBe(before.surfaceRevision)
    expect(retired.revision).toBe(before.surfaceRevision)
    expect(ready.pid).toBe(before.pid)
    expect(after.pid).toBe(before.pid)
    expect(after.rootFiberUid).toBe(before.rootFiberUid)
    expect(after.generationId).toBe(before.generationId)
    expect(after.surfaceRevision).not.toBe(before.surfaceRevision)
    expect(after.surfaceFiberUid).not.toBe(before.surfaceFiberUid)
    expect(after.sessionOpen).toBe(true)
    expect(after.openSessionId).toBe(sessionId)
    expect(after.owners).toMatchObject({ typert: 1, connection: 1, remote: 1, fileUpload: 1, sessions: 1, jobs: 1 })
    expect(after.privateNamespaces).toBe(3)
    const hostAfterHmr = await scene.hostStatus(host)
    expect(hostAfterHmr.localHost.hostPid).toBe(hostBefore.localHost.hostPid)
    expect(hostAfterHmr.localHost.instanceId).toBe(hostBefore.localHost.instanceId)
    expectHostRowsKept(rowsBefore, protectedHostRows(hostAfterHmr), 'settled HMR')
    for (const operation of ['hmr-revision-start', 'hmr-revision-retired', 'hmr-revision-ready']) {
      expect(client.readRecords().filter(record => record.m4b2s === 'qualification' && record.op === operation)).toHaveLength(1)
    }
    await waitFrame(client, 'long-turn answer', 'settled HMR new surface paint')
    const beforeSecondTurn = scene.sessionEvents(sessionId)?.length ?? 0
    await client.submit('settled hmr follow-up prompt')
    await scene.waitForSessionEvent(sessionId, beforeSecondTurn,
      event => event.type === 'turn/start' && event.data?.turn === 2, 'settled HMR post-HMR turn/start')
    await scene.waitForSessionEvent(sessionId, beforeSecondTurn,
      event => event.type === 'turn/end' && event.data?.turn === 2, 'settled HMR post-HMR turn/end')
    await waitFrame(client, 'long-turn answer 2', 'settled HMR post-HMR answer')
    await waitFrame(client, 'settled hmr follow-up prompt', 'settled HMR post-HMR prompt readback')
    const hostAfter = await scene.hostStatus(host)
    expect(hostAfter.localHost.hostPid).toBe(hostBefore.localHost.hostPid)
    expect(hostAfter.localHost.instanceId).toBe(hostBefore.localHost.instanceId)
    await exitChat(client, 'settled HMR Client')
    await closeHost(scene, host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'settled HMR')
  }
})

test('delivers a real SIGINT to the business PID with code 130 and keeps Host history', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  let reader: SplitProcessClient | undefined
  let primary: unknown
  try {
    host = await scene.startHost()
    client = await scene.startClient({ label: 'sigint', ...clientDirectories(scene, 'sigint'), terminal: 'sigint' })
    const before = new Set(await scene.sessionIds())
    await client.submit('t62 prompt')
    const sessionId = await scene.waitForNewSessionId(before, 'T62 Session')
    await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'turn/end', 'T62 settled Turn')
    const businessPid = client.ready.businessPid
    await client.signal('SIGINT')
    const admitted = await client.waitForRecord(record => record.m4a0 === 'signal' && record.signal === 'SIGINT', 'T62 SIGINT admission')
    expect(admitted.pid).toBe(businessPid)
    const exit = await client.waitForExit(120_000)
    expect(exit).toMatchObject({ code: 130, signal: null })
    await client.close()
    expect((await scene.hostStatus(host)).localHost.hostPid).toBe(host.ready.localHost.hostPid)
    reader = await scene.startClient({ label: 'sigint-reader', ...clientDirectories(scene, 'sigint-reader'), sessionId })
    await waitFrame(reader, 't62 prompt', 'T62 history readback')
    await exitChat(reader, 'T62 reader')
    await closeHost(scene, host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'T62')
  }
})

test('treats a Host SIGHUP as carrier loss and discovers a new Host for the next Client', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  let fresh: SplitProcessClient | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'long-turn', crashSignal: 'SIGHUP' })
    const initialScratch = scopeScratch(scene)
    client = await scene.startClient({ label: 'host-hup', ...clientDirectories(scene, 'host-hup') })
    const before = new Set(await scene.sessionIds())
    await client.submit('t64 prompt')
    const sessionId = await scene.waitForNewSessionId(before, 'T64 Session')
    await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!, event => event.kind === 'long-turn-held' && event.sessionId === sessionId,
      'T64 held Turn')
    await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'turn/start', 'T64 turn/start')
    const hostBefore = await scene.hostStatus(host)
    await scene.signalEntry(host, 'SIGHUP')
    const terminal = await scene.finishEntry(host)
    expect(terminal.exit).toEqual({ code: null, signal: 'SIGHUP' })
    const lost = await client.waitForSurfaceStatus(record => record.transport !== 'connected', 'T64 carrier loss')
    expect(['disconnected', 'connecting']).toContain(lost.transport)
    const events = scene.sessionEvents(sessionId) ?? []
    expect(events.some(event => event.type === 'turn/end')).toBe(false)
    expect(sessionHelpers.hostAssistantHasText(events, 'long-turn answer')).toBe(false)
    expect((await frame(client)).includes('long-turn answer')).toBe(false)
    expect((await client.state()).exited).toBe(false)
    await client.signal('SIGTERM')
    await client.waitForExit(120_000)
    await client.close()
    fresh = await scene.startClient({ label: 'host-hup-fresh', ...clientDirectories(scene, 'host-hup-fresh'), recoverFromHostId: host.hostId })
    expect(fresh.ready.hostPid).not.toBe(hostBefore.localHost.hostPid)
    expect(fresh.ready.instanceId).not.toBe(hostBefore.localHost.instanceId)
    expect(fresh.ready.sessionOpen).toBe(false)
    await expect(scene.startHost()).rejects.toThrow(/discovered Host PID .* has not been normally reclaimed/)
    const recoveredHostPid = fresh.ready.hostPid
    const recoveredInstanceId = fresh.ready.instanceId
    await exitChat(fresh, 'T64 fresh Client')
    const stop = await scene.reclaimDiscoveredHost(fresh)
    expect(stop.pid).toBe(recoveredHostPid)
    expect(stop.reclaimed).toBe(true)
    expect(stop.normalStop).toBe(true)
    expect(stop.registryRemoved).toBe(true)
    expect(stop.scratchEntries).toEqual(initialScratch)
  } catch (error) {
    primary = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'the Host SIGHUP test failed and its Scene cleanup also failed')
      throw cleanupError
    }
  }
})
