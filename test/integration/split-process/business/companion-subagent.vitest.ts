import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import { encodeCompanionLaunchPayload, type CompanionLaunchPayloadV1 } from '../../../../src/app/companion/launch-payload.ts'
import {
  createSplitProcessScene,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { VirtualTerminal } from '../../../support/virtual-terminal.ts'

type WorkEvent = Record<string, any>

const fixtureHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  readC1WorkEvents(root: string): WorkEvent[]
  waitForC1WorkEvent(root: string, predicate: (event: WorkEvent) => boolean, label: string, timeoutMs?: number): Promise<WorkEvent>
}

const PYTHON_BRIDGE = [
  'import os, pty, sys, select, fcntl, termios, struct',
  'cols = int(os.environ.get("COMPANION_PTY_COLS", "100"))',
  'rows = int(os.environ.get("COMPANION_PTY_ROWS", "30"))',
  'master, slave = pty.openpty()',
  'fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))',
  'pid = os.fork()',
  'if pid == 0:',
  '    os.close(master)',
  '    os.setsid()',
  '    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)',
  '    os.dup2(slave, 0)',
  '    os.dup2(slave, 1)',
  '    os.dup2(slave, 2)',
  '    if slave > 2: os.close(slave)',
  '    os.execvp(sys.argv[1], sys.argv[1:])',
  'os.close(slave)',
  'sys.stderr.write("COMPANION_PID %d\\n" % pid)',
  'sys.stderr.flush()',
  'os.set_blocking(master, False)',
  'stdin_open = True',
  'def write_all(fd, data):',
  '    while data:',
  '        n = os.write(fd, data)',
  '        data = data[n:]',
  'while True:',
  '    fds = [master] + ([0] if stdin_open else [])',
  '    readable, _, _ = select.select(fds, [], [], 0.05)',
  '    if master in readable:',
  '        try:',
  '            data = os.read(master, 65536)',
  '        except OSError:',
  '            data = b""',
  '        if data:',
  '            write_all(1, data)',
  '    if stdin_open and 0 in readable:',
  '        try:',
  '            data = os.read(0, 65536)',
  '        except OSError:',
  '            data = b""',
  '        if data:',
  '            try:',
  '                write_all(master, data)',
  '            except OSError:',
  '                pass',
  '        else:',
  '            stdin_open = False',
  '    done, status = os.waitpid(pid, os.WNOHANG)',
  '    if done == pid:',
  '        while True:',
  '            try:',
  '                data = os.read(master, 65536)',
  '            except OSError:',
  '                break',
  '            if not data:',
  '                break',
  '            write_all(1, data)',
  '        sys.exit(os.waitstatus_to_exitcode(status))',
].join('\n')

interface CompanionProcess {
  readonly raw: () => string
  readonly stderr: () => string
  readonly pid: () => number | undefined
  readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  readonly envProbePath: string
  write(data: string): void
  stop(): void
  kill(signal: NodeJS.Signals): void
  screenText(): Promise<string>
}

function spawnCompanion(
  scene: SplitProcessScene,
  payload: CompanionLaunchPayloadV1,
  label: string,
): CompanionProcess {
  const encoded = encodeCompanionLaunchPayload(payload)
  const hookPath = join(scene.workDir, `companion-subagent-env-hook-${label}.cjs`)
  const envProbePath = join(scene.workDir, `companion-subagent-env-probe-${label}.json`)
  writeFileSync(
    hookPath,
    "const fs = require('node:fs'); process.on('exit', () => fs.writeFileSync(process.env.COMPANION_ENV_PROBE_FILE, JSON.stringify(process.env), { mode: 0o600 }));\n",
    { mode: 0o600 },
  )
  const env = {
    ...scene.installation.base.env,
    DSH_HOME: join(scene.workDir, 'decoy-dsh-home'),
    SPLIT_PROCESS_DSH_ANCHOR: '/decoy/anchor/package.json',
    SPLIT_PROCESS_PROFILE: 'decoy-profile',
    SPLIT_PROCESS_CLIENT_MODE: 'decoy-mode',
    DSH_PI_TUI_RENDERER: 'tsp',
    DSH_PI_TUI_BACKEND: 'decoy-backend',
    DSH_PI_TUI_ENTRY_RECORDS: '1',
    OSC7577_DECOY: '1',
    COMPANION_ENV_PROBE_FILE: envProbePath,
    TERM: 'xterm-256color',
    COLUMNS: '100',
    LINES: '30',
    COMPANION_PTY_COLS: '100',
    COMPANION_PTY_ROWS: '30',
  }
  const child = spawn(
    '/usr/bin/python3',
    ['-u', '-c', PYTHON_BRIDGE, process.execPath, '--require', hookPath, scene.installation.entries.client, '--companion-v1', encoded],
    {
      cwd: scene.installation.base.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  let raw = ''
  let stderr = ''
  let pid: number | undefined
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => { raw += chunk })
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk
    const match = /^COMPANION_PID (\d+)$/mu.exec(stderr)
    if (match !== null) pid = Number(match[1])
  })
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  const screen = new VirtualTerminal(100, 30)
  let written = 0
  const screenText = async (): Promise<string> => {
    if (raw.length > written) {
      screen.write(raw.slice(written))
      written = raw.length
      await screen.flush()
    }
    return screen.getViewport().join('\n')
  }
  return {
    raw: () => raw,
    stderr: () => stderr,
    pid: () => pid,
    exit,
    envProbePath,
    write: (data: string) => { child.stdin.write(data) },
    stop: () => { child.stdin.end() },
    kill: (signal: NodeJS.Signals) => {
      if (pid === undefined) throw new Error(`${label}: companion child pid was not reported`)
      process.kill(pid, signal)
    },
    screenText,
  }
}

async function waitScreenText(
  proc: CompanionProcess,
  predicate: (text: string) => boolean,
  label: string,
  timeoutMs = 60_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const text = await proc.screenText()
    if (predicate(text)) return text
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: screen never matched; text=${JSON.stringify(text.slice(-2500))}; stderr=${JSON.stringify(proc.stderr().slice(-1000))}`)
    }
    await sleep(50)
  }
}

function clientDirectories(scene: SplitProcessScene, label: string): { home: string; cwd: string } {
  const root = join(scene.workDir, 'clients', label)
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  return { home, cwd }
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

async function waitFrame(client: SplitProcessClient, text: string, label: string, timeoutMs = 60_000): Promise<string> {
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

async function waitFrameGone(client: SplitProcessClient, text: string, label: string, timeoutMs = 60_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    const current = await client.text()
    if (!current.includes(text)) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: frame still showed ${JSON.stringify(text)}; frame=${JSON.stringify(current.slice(-2000))}`)
    }
    await sleep(50)
  }
}

function profileSnapshot(scene: SplitProcessScene): string {
  return JSON.stringify(['package.json', 'cordis.patch.yml'].map(name => {
    const path = join(scene.installation.profileDir, name)
    if (!existsSync(path)) return [name, 'missing']
    const stat = statSync(path)
    return [name, `${String(stat.size)}:${String(stat.mtimeMs)}:${createHash('sha256').update(readFileSync(path)).digest('hex')}`]
  }))
}

function extraPayload(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  target: CompanionLaunchPayloadV1['target'],
): CompanionLaunchPayloadV1 {
  return {
    v: 1,
    dshAnchor: scene.installation.anchor,
    dshHome: scene.installation.dshHome,
    profile: 'pi-tui',
    hostInstanceId: host.ready.localHost.instanceId,
    target,
  }
}

function releaseFile(path: string | null | undefined, label: string): void {
  if (typeof path !== 'string' || path === '') throw new Error(`${label}: no release path`)
  writeFileSync(path, 'release\n', { mode: 0o600, flag: 'wx' })
}

function assertCompanionEnvironmentScrubbed(scene: SplitProcessScene, proc: CompanionProcess): void {
  expect(existsSync(proc.envProbePath), 'the companion process wrote its exit environment probe').toBe(true)
  const probe = JSON.parse(readFileSync(proc.envProbePath, 'utf8')) as Record<string, string | undefined>
  expect(probe.DSH_HOME).toBe(scene.installation.dshHome)
  expect(Object.keys(probe).filter(key =>
    key.startsWith('SPLIT_PROCESS_')
    || key.startsWith('DSH_PI_TUI_')
    || key.startsWith('OSC7577_'))).toEqual([])
}

async function setChildAskPolicy(host: SplitProcessHostHandle, sessionId: string): Promise<void> {
  const control = host.lifecycleControlPath
  if (typeof control !== 'string' || control === '') throw new Error('child approval test requires the lifecycle control path')
  const requestId = randomUUID()
  writeFileSync(
    join(control, `interaction-child-ask-${requestId}.json`),
    JSON.stringify({ action: 'interaction-child-ask', sessionId, requestId }),
    { mode: 0o600, flag: 'wx' },
  )
  await fixtureHelpers.waitForC1WorkEvent(
    host.workloadRoot!,
    event => event.kind === 'interaction-child-ask' && event.requestId === requestId,
    'child ask policy',
  )
}

async function followupSession(host: SplitProcessHostHandle, sessionId: string, text: string): Promise<void> {
  const control = host.lifecycleControlPath
  if (typeof control !== 'string' || control === '') throw new Error('followup test requires the lifecycle control path')
  const requestId = randomUUID()
  writeFileSync(
    join(control, `followup-session-${requestId}.json`),
    JSON.stringify({ action: 'followup-session', sessionId, text, requestId }),
    { mode: 0o600, flag: 'wx' },
  )
  await fixtureHelpers.waitForC1WorkEvent(
    host.workloadRoot!,
    event => event.kind === 'lifecycle-followup' && event.requestId === requestId,
    'host lifecycle followup',
  )
}

test('companion Subagent Client detaches without cancelling a held child and forwards an interactive follow-up', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let mainClient: SplitProcessClient | undefined
  let detachedCompanion: CompanionProcess | undefined
  let followUpCompanion: CompanionProcess | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'child', holdChild: true })
    mainClient = await scene.startClient({
      label: 'companion-subagent-main',
      ...clientDirectories(scene, 'companion-subagent-main'),
    })
    const parentSessionId = await openSession(scene, mainClient, 'companion subagent prompt', 'companion-subagent-main')
    const started = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'subagent-start' && event.childId !== undefined,
      'companion subagent start',
    )
    const childId = String(started.childId)
    expect(childId).not.toBe(parentSessionId)
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'child-stream-held' && event.sessionId === childId,
      'companion held child stream',
    )
    const sessionsBefore = (await scene.sessionIds()).sort()
    const profileBefore = profileSnapshot(scene)

    detachedCompanion = spawnCompanion(scene, extraPayload(scene, host, {
      kind: 'subagent',
      parentSessionId,
      childSessionId: childId,
      mode: 'continuable',
      depth: 1,
      label: 'C1 child work',
      activity: 'running',
      theme: 'light',
    }), 'companion-subagent-detach')
    await waitScreenText(detachedCompanion, text => text.includes('C1 child work'),
      'companion subagent locked viewer mount')
    expect(detachedCompanion.raw(), 'the applied payload light theme survives applyBootDisplay')
      .toMatch(/38;2;(?:26;26;26|21;101;192)/u)
    detachedCompanion.write('\x1b')
    expect(await detachedCompanion.exit, 'Esc detaches the locked companion viewer cleanly').toEqual({ code: 0, signal: null })
    expect(detachedCompanion.raw().includes('Disconnected from dsh-pi-tui (daemon client).')).toBe(false)
    expect(detachedCompanion.raw().endsWith('\n\n')).toBe(false)
    assertCompanionEnvironmentScrubbed(scene, detachedCompanion)
    expect(profileSnapshot(scene), 'the detached companion wrote nothing to the Profile').toBe(profileBefore)

    releaseFile(host.childReleasePath, 'companion child release')
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'subagent-end' && event.childId === childId,
      'companion child still completes after detach',
    )
    const childEvents = scene.sessionEvents(childId) ?? []
    expect(JSON.stringify(childEvents)).toContain('child answer')

    followUpCompanion = spawnCompanion(scene, extraPayload(scene, host, {
      kind: 'subagent',
      parentSessionId,
      childSessionId: childId,
      mode: 'continuable',
      depth: 1,
      label: 'C1 child work',
      activity: 'inactive',
      theme: 'dark',
    }), 'companion-subagent-follow-up')
    await waitScreenText(followUpCompanion, text => text.includes('child answer'),
      'companion subagent transcript')
    expect(followUpCompanion.raw(), 'the applied payload dark theme is painted')
      .toMatch(/38;2;(?:245;245;245|79;168;255|224;224;224)/u)
    followUpCompanion.write('interaction-child-seed from companion')
    await waitScreenText(followUpCompanion, text => text.includes('interaction-child-seed from companion'),
      'companion subagent child draft')
    followUpCompanion.write('\r')
    await waitScreenText(followUpCompanion, text => text.includes('interaction-child-seed-answer'),
      'companion subagent forwarded follow-up', 90_000)
    await mainClient.type('still-main-after-subagent')
    await waitFrame(mainClient, 'still-main-after-subagent', 'main Client stayed interactive')
    await mainClient.press('Ctrl+U')
    await waitFrameGone(mainClient, 'still-main-after-subagent', 'main Client editor cleared')
    followUpCompanion.write('\x03')
    expect(await followUpCompanion.exit, 'Ctrl+C detaches the locked companion cleanly').toEqual({ code: 0, signal: null })
    assertCompanionEnvironmentScrubbed(scene, followUpCompanion)
    expect(profileSnapshot(scene), 'the follow-up companion wrote nothing to the Profile').toBe(profileBefore)
    expect((await scene.sessionIds()).sort(), 'no companion run created a new Session').toEqual(sessionsBefore)
    const mainStatus = await mainClient.waitForSurfaceStatus(
      record => record.sessionOpen === true && record.openSessionId === parentSessionId,
      'main Client retained its Session',
    )
    expect(mainStatus.openSessionId).toBe(parentSessionId)
    await mainClient.exitGracefully()
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    for (const proc of [detachedCompanion, followUpCompanion]) {
      if (proc !== undefined) {
        try { proc.write('\x1b') } catch { /* already closed */ }
        try { proc.kill('SIGTERM') } catch { /* already closed */ }
        try { proc.stop() } catch { /* already closed */ }
      }
    }
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'companion subagent E2E failed and Scene cleanup also failed')
      throw cleanupError
    }
  }
})

test('companion Subagent Client answers only its locked child approval without touching the parent Client', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let mainClient: SplitProcessClient | undefined
  let readonlyCompanion: CompanionProcess | undefined
  let companion: CompanionProcess | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'child', holdChild: true, interactionChildFork: true })
    mainClient = await scene.startClient({
      label: 'companion-subagent-approval-main',
      ...clientDirectories(scene, 'companion-subagent-approval-main'),
    })
    const before = new Set(await scene.sessionIds())
    await mainClient.submit('interaction-child-seed setup')
    const parentSessionId = await scene.waitForNewSessionId(before, 'companion approval parent Session')
    await scene.waitForHostSessionHeader(parentSessionId, 'companion approval parent header')
    await mainClient.waitForSurfaceStatus(
      record => record.sessionOpen === true && record.openSessionId === parentSessionId,
      'companion approval main surface',
    )
    await scene.waitForSessionEvent(parentSessionId, 0, event => event.type === 'turn/end', 'approval parent seed turn/end')
    await mainClient.submit('interaction-child-fork approval')
    const held = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'interaction-child-held',
      'approval child held',
      120_000,
    )
    const childId = String(held.sessionId)
    await scene.waitForHostSessionHeader(childId, 'approval child header')
    await setChildAskPolicy(host, childId)
    const sessionsBefore = (await scene.sessionIds()).sort()
    const profileBefore = profileSnapshot(scene)

    // The Host request lands BEFORE either companion process starts. The
    // parent main Client is still alive but never owns the child interaction;
    // the interactive companion must wake after its viewing commit, while the
    // one-shot companion must never present or steal it.
    releaseFile(host.childReleasePath, 'approval child release')
    const request = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'approval-request' && event.sessionId === childId,
      'exact child approval request',
      120_000,
    )
    expect(typeof request.allocationRecordCount).toBe('number')
    const allocationBaseline = request.allocationRecordCount
    expect((await mainClient.text()).includes('[y] Allow once'),
      'the parent main Client must not take the child approval').toBe(false)

    readonlyCompanion = spawnCompanion(scene, extraPayload(scene, host, {
      kind: 'subagent',
      parentSessionId,
      childSessionId: childId,
      mode: 'continuable',
      depth: 2,
      label: 'G2-1 readonly approval',
      activity: 'running',
      theme: 'light',
    }), 'companion-subagent-approval-readonly')
    const readonlyScreen = await waitScreenText(readonlyCompanion,
      text => text.includes('G2-1 readonly approval'),
      'readonly companion approval viewer mount')
    expect(readonlyScreen.includes('[y] Allow once'),
      'a one-shot companion must never present the child approval').toBe(false)
    // Bounded observation window: the pending request predates this process,
    // so a wrongly admitted companion would already have painted its modal.
    await sleep(750)
    expect((await readonlyCompanion.screenText()).includes('[y] Allow once')).toBe(false)
    expect(fixtureHelpers.readC1WorkEvents(host.workloadRoot!).some(event =>
      event.kind === 'approval-settled' && event.callId === request.callId),
    'a readonly companion never settles the child approval').toBe(false)

    companion = spawnCompanion(scene, extraPayload(scene, host, {
      kind: 'subagent',
      parentSessionId,
      childSessionId: childId,
      mode: 'continuable',
      depth: 1,
      label: 'G2-1 exact child approval',
      activity: 'running',
      theme: 'light',
    }), 'companion-subagent-approval')
    await waitScreenText(companion, text => text.includes('G2-1 exact child approval'),
      'companion approval locked viewer mount')
    // The target request was already pending before this process started: the
    // modal appears only after viewing commits and the delivery wake fires.
    await waitScreenText(companion, text => text.includes('[y] Allow once'),
      'companion child approval modal', 120_000)
    companion.write('y')
    const settled = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'approval-settled' && event.callId === request.callId,
      'companion child approval settled',
    )
    expect(settled.outcome).toBe('allowed-once')
    expect(settled.allocationRecordCount,
      'the companion claimed no Host allocation before startup, during startup, or while answering').toBe(allocationBaseline)
    const approvalOutcome = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'interaction-approval-outcome' && event.sessionId === childId,
      'companion child approval outcome',
    )
    expect(approvalOutcome.outcome).toBe('allowed-once')
    await scene.waitForSessionEvent(
      childId,
      0,
      event => event.type === 'tool/result'
        && event.data?.message?.toolCallId === `interaction-child-approval-${childId}`
        && event.data?.message?.isError !== true,
      'child approval tool/result',
    )
    companion.kill('SIGTERM')
    expect(await companion.exit, 'SIGTERM detaches the companion after the approval').toEqual({ code: 0, signal: null })
    readonlyCompanion.write('\x1b')
    expect(await readonlyCompanion.exit, 'Esc detaches the readonly companion after the approval').toEqual({ code: 0, signal: null })
    assertCompanionEnvironmentScrubbed(scene, companion)
    assertCompanionEnvironmentScrubbed(scene, readonlyCompanion)
    expect(profileSnapshot(scene), 'the companion wrote nothing to the Profile during the approval').toBe(profileBefore)
    expect((await scene.sessionIds()).sort(), 'the companion created no Session during the approval').toEqual(sessionsBefore)
    await mainClient.type('still-main-after-approval')
    await waitFrame(mainClient, 'still-main-after-approval', 'main Client stayed interactive after child approval')
    await mainClient.press('Ctrl+U')
    await waitFrameGone(mainClient, 'still-main-after-approval', 'main Client editor cleared after child approval')
    await mainClient.exitGracefully()
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    for (const proc of [companion, readonlyCompanion]) {
      if (proc !== undefined) {
        try { proc.write('\x1b') } catch { /* already closed */ }
        try { proc.kill('SIGTERM') } catch { /* already closed */ }
        try { proc.stop() } catch { /* already closed */ }
      }
    }
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'companion subagent approval E2E failed and Scene cleanup also failed')
      throw cleanupError
    }
  }
})

test('after the main Client exits, the companion returns next for a parent approval so the Host waterfall settles', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let mainClient: SplitProcessClient | undefined
  let companion: CompanionProcess | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'child', holdChild: true, interactionChildFork: true })
    mainClient = await scene.startClient({
      label: 'companion-subagent-d1-approval-main',
      ...clientDirectories(scene, 'companion-subagent-d1-approval-main'),
    })
    const parentSessionId = await openSession(
      scene,
      mainClient,
      'companion D1 approval parent',
      'companion-d1-approval-main',
    )
    const started = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'subagent-start' && event.childId !== undefined,
      'D1 approval child start',
    )
    const childId = String(started.childId)
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'child-stream-held' && event.sessionId === childId,
      'D1 approval child stream held',
    )
    const sessionsBefore = (await scene.sessionIds()).sort()
    const profileBefore = profileSnapshot(scene)
    const releasePath = host.childReleasePath
    if (typeof releasePath !== 'string' || releasePath === '') throw new Error('D1 approval requires the child release path')

    companion = spawnCompanion(scene, extraPayload(scene, host, {
      kind: 'subagent',
      parentSessionId,
      childSessionId: childId,
      mode: 'continuable',
      depth: 1,
      label: 'D1 live approval child',
      activity: 'running',
      theme: 'dark',
    }), 'companion-subagent-d1-approval')
    await waitScreenText(companion, text => text.includes('D1 live approval child'),
      'D1 approval companion viewer mount')

    releaseFile(releasePath, 'D1 first child release')
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'subagent-end' && event.childId === childId,
      'D1 approval child completed',
    )
    await scene.waitForSessionEvent(
      parentSessionId,
      0,
      event => event.type === 'turn/end',
      'D1 approval parent first turn end',
    )

    await mainClient.exitGracefully()
    expect((await companion.screenText()).includes('D1 live approval child'),
      'the companion stays alive after the main Client exits').toBe(true)

    await setChildAskPolicy(host, parentSessionId)
    await followupSession(host, parentSessionId, 'interaction-child-approval after main exit')
    const request = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'approval-request' && event.sessionId === parentSessionId,
      'D1 parent approval request after main exit',
      120_000,
    )
    const settled = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'approval-settled' && event.callId === request.callId,
      'D1 parent approval settled without a main Client',
      30_000,
    )
    expect(typeof settled.outcome, 'the Host waterfall settled the parent approval').toBe('string')
    expect((await companion.screenText()).includes('[y] Allow once'),
      'the companion never presents a parent approval').toBe(false)
    const pid = companion.pid()
    expect(typeof pid).toBe('number')
    expect(() => process.kill(pid!, 0)).not.toThrow()

    companion.write('\x1b')
    expect(await companion.exit, 'Esc detaches the companion after the parent approval settles').toEqual({ code: 0, signal: null })
    assertCompanionEnvironmentScrubbed(scene, companion)
    expect(profileSnapshot(scene), 'the D1 companion wrote nothing to the Profile').toBe(profileBefore)
    expect((await scene.sessionIds()).sort(), 'the D1 companion created no Session').toEqual(sessionsBefore)
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    if (companion !== undefined) {
      try { companion.write('\x1b') } catch { /* already closed */ }
      try { companion.kill('SIGTERM') } catch { /* already closed */ }
      try { companion.stop() } catch { /* already closed */ }
    }
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'D1 approval E2E failed and Scene cleanup also failed')
      throw cleanupError
    }
  }
})

test('after the main Client exits, the companion returns next for a parent question so the Host waterfall settles', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let mainClient: SplitProcessClient | undefined
  let companion: CompanionProcess | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'child', holdChild: true, interactionChildFork: true })
    mainClient = await scene.startClient({
      label: 'companion-subagent-d1-question-main',
      ...clientDirectories(scene, 'companion-subagent-d1-question-main'),
    })
    const parentSessionId = await openSession(
      scene,
      mainClient,
      'companion D1 question parent',
      'companion-d1-question-main',
    )
    const started = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'subagent-start' && event.childId !== undefined,
      'D1 question child start',
    )
    const childId = String(started.childId)
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'child-stream-held' && event.sessionId === childId,
      'D1 question child stream held',
    )
    const sessionsBefore = (await scene.sessionIds()).sort()
    const profileBefore = profileSnapshot(scene)
    const releasePath = host.childReleasePath
    if (typeof releasePath !== 'string' || releasePath === '') throw new Error('D1 question requires the child release path')

    companion = spawnCompanion(scene, extraPayload(scene, host, {
      kind: 'subagent',
      parentSessionId,
      childSessionId: childId,
      mode: 'continuable',
      depth: 1,
      label: 'D1 live question child',
      activity: 'running',
      theme: 'light',
    }), 'companion-subagent-d1-question')
    await waitScreenText(companion, text => text.includes('D1 live question child'),
      'D1 question companion viewer mount')

    releaseFile(releasePath, 'D1 question child release')
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'subagent-end' && event.childId === childId,
      'D1 question child completed',
    )
    await scene.waitForSessionEvent(
      parentSessionId,
      0,
      event => event.type === 'turn/end',
      'D1 question parent first turn end',
    )
    await mainClient.exitGracefully()
    expect((await companion.screenText()).includes('D1 live question child'),
      'the companion stays alive after the main Client exits').toBe(true)

    await followupSession(host, parentSessionId, 'interaction-child-question after main exit')
    const request = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'question-request' && event.sessionId === parentSessionId,
      'D1 parent question request after main exit',
      120_000,
    )
    const settled = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => (event.kind === 'question-settled' || event.kind === 'question-failed')
        && event.callId === request.callId,
      'D1 parent question waterfall settled without a main Client',
      30_000,
    )
    expect(settled.callId).toBe(request.callId)
    if (settled.kind === 'question-failed') {
      expect(String(settled.error), 'with every peer returning next, the Host reports no answerer rather than hanging')
        .toMatch(/no user-questions answerer accepted|NO_PROVIDER/u)
    }
    const screen = await companion.screenText()
    expect(screen.includes('Continue the delegated child test?'),
      'the companion never presents a parent question').toBe(false)
    const pid = companion.pid()
    expect(typeof pid).toBe('number')
    expect(() => process.kill(pid!, 0)).not.toThrow()

    companion.write('\x1b')
    expect(await companion.exit, 'Esc detaches the companion after the parent question settles').toEqual({ code: 0, signal: null })
    assertCompanionEnvironmentScrubbed(scene, companion)
    expect(profileSnapshot(scene), 'the D1 companion wrote nothing to the Profile').toBe(profileBefore)
    expect((await scene.sessionIds()).sort(), 'the D1 companion created no Session').toEqual(sessionsBefore)
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    if (companion !== undefined) {
      try { companion.write('\x1b') } catch { /* already closed */ }
      try { companion.kill('SIGTERM') } catch { /* already closed */ }
      try { companion.stop() } catch { /* already closed */ }
    }
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) throw new AggregateError([primary, cleanupError], 'D1 question E2E failed and Scene cleanup also failed')
      throw cleanupError
    }
  }
})
