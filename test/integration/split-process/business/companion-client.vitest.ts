import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import { encodeCompanionLaunchPayload, type CompanionLaunchPayloadV1 } from '../../../../src/app/companion/launch-payload.ts'
import { authenticateLocalHost, readLocalRecord } from '../../../../src/app/remote-process/local-discovery.ts'
import { inspectInstalledProfileScope, readInstalledDshVersion } from '../../../../src/app/remote-process/local-scope.ts'
import { startLocalTransport } from '../../../../src/app/remote-process/local-transport.ts'
import { loadInstalledCompanionTerminalRemote } from '../../../../src/app/remote/companion-client-runtime.ts'
import { createDiag } from '../../../../src/runtime/process/diagnostics.ts'
import { RemoteTerminalPort } from '../../../../src/runtime/remote/terminal-remote.ts'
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

function pythonBinary(): string {
  return '/usr/bin/python3'
}

interface CompanionProcess {
  readonly raw: () => string
  readonly stderr: () => string
  readonly pid: () => number | undefined
  readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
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
  const env = {
    ...scene.installation.base.env,
    TERM: 'xterm-256color',
    COLUMNS: '100',
    LINES: '30',
    COMPANION_PTY_COLS: '100',
    COMPANION_PTY_ROWS: '30',
  }
  const child = spawn(
    pythonBinary(),
    ['-u', '-c', PYTHON_BRIDGE, process.execPath, scene.installation.entries.client, '--companion-v1', encoded],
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

async function openHeadlessHostClient(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
): Promise<{
  readonly port: RemoteTerminalPort
  dispose(): Promise<void>
}> {
  const anchor = scene.installation.anchor
  const requireFromAnchor = createRequire(anchor)
  const importResolved = async (specifier: string): Promise<any> =>
    await import(pathToFileURL(requireFromAnchor.resolve(specifier)).href)
  const appBoot = await importResolved('@deepseek-ai/dsh-app-boot')
  const cordis = await importResolved('@deepseek-ai/cordis')
  const scope = inspectInstalledProfileScope({
    dshHome: scene.installation.dshHome,
    profileDir: scene.installation.profileDir,
    packageRoot: scene.installation.profilePackage,
    dshVersion: readInstalledDshVersion(anchor),
  }, anchor)
  expect(scope.scopeId, 'the Worker scope matches the Scene').toBe(scene.scope.scopeId)
  const record = readLocalRecord(scope, anchor)
  expect(record, 'the published Host record is readable').toBeDefined()
  expect(record!.instanceId).toBe(host.ready.localHost.instanceId)
  const verified = await authenticateLocalHost(record!, scope, undefined, anchor)
  const loadedProfile = appBoot.loadProfileDirectory('companion-e2e', scene.installation.profileDir, anchor)
  const resolution = await appBoot.createRuntimeResolution({ installAnchor: anchor, profile: loadedProfile })
  const context = new cordis.Context()
  await context.plugin(appBoot.PluginPackages, { resolution })
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })
  const transport = await startLocalTransport(context, {
    dshAnchor: anchor,
    host: verified,
    scope,
    diag,
  })
  const remote = context.get('remote')
  if (remote === undefined) throw new Error('headless e2e client: the official Remote service is missing')
  const contribution = await loadInstalledCompanionTerminalRemote(anchor)
  const disposeContribution = await remote.$mount(contribution)
  const port = new RemoteTerminalPort(remote.terminal, transport.connection.generation)
  return {
    port,
    async dispose() {
      port.dispose()
      await disposeContribution()
      await transport.dispose()
      await context.fiber.dispose()
      diag.dispose()
    },
  }
}

async function runCommandUntilVisible(proc: CompanionProcess, command: string, marker: string, label: string): Promise<void> {
  const started = Date.now()
  for (;;) {
    const text = await proc.screenText()
    if (text.includes(marker)) return
    if (Date.now() - started >= 30_000) {
      throw new Error(`${label}: command output ${JSON.stringify(marker)} never appeared; text=${JSON.stringify(text.slice(-2000))}`)
    }
    proc.write(`${command}\r`)
    await sleep(150)
  }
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

test('companion Client attaches to a real Host terminal and Job over the split-process Host without stealing the main Client', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let mainClient: SplitProcessClient | undefined
  let secondClient: SplitProcessClient | undefined
  let headless: Awaited<ReturnType<typeof openHeadlessHostClient>> | undefined
  let terminal: CompanionProcess | undefined
  let jobFollow: CompanionProcess | undefined
  let jobStop: CompanionProcess | undefined
  let primary: unknown
  try {
    host = await scene.startHost({ scenario: 'job' })
    mainClient = await scene.startClient({
      label: 'companion-main',
      ...clientDirectories(scene, 'companion-main'),
    })
    const sessionId = await openSession(scene, mainClient, 'background-job prompt', 'companion-main')
    const registered = await fixtureHelpers.waitForC1WorkEvent(
      host.jobWorkRoot!,
      event => event.kind === 'job-event' && event.event === 'registered',
      'companion first Job registered',
    )
    expect(registered.owner).toBe(sessionId)

    headless = await openHeadlessHostClient(scene, host)
    const [environment, shells] = await Promise.all([
      headless.port.environment(sessionId),
      headless.port.shells(sessionId),
    ])
    const shellPath = shells[0]?.path
    if (shellPath === undefined) throw new Error('the Host exposes no available shell for the companion terminal test')
    const createdTerminal = await headless.port.create(sessionId, {
      id: randomUUID() as never,
      shellPath,
      cols: Math.min(80, environment.maxCols),
      rows: Math.min(24, environment.maxRows),
    })
    const sessionsBefore = (await scene.sessionIds()).sort()

    terminal = spawnCompanion(scene, extraPayload(scene, host, {
      kind: 'terminal',
      sessionId,
      terminalId: createdTerminal.id,
    }), 'companion-terminal')
    await runCommandUntilVisible(
      terminal,
      "printf 'companion-%s\\n' 'pty-ok'",
      'companion-pty-ok',
      'companion terminal attach',
    )
    expect(terminal.pid(), 'the companion terminal child reported its real pid').toBeTypeOf('number')
    terminal.kill('SIGTERM')
    expect(await terminal.exit, 'the companion terminal exits cleanly on SIGTERM').toEqual({ code: 0, signal: null })
    const terminalList = await headless.port.list(sessionId)
    const surviving = terminalList.find(info => info.id === createdTerminal.id)
    expect(surviving?.state, 'the Host PTY survives the companion terminal SIGTERM').toBe('running')
    expect((await scene.sessionIds()).sort(), 'the companion terminal created no new Session').toEqual(sessionsBefore)

    await mainClient.type('still-main-draft')
    await waitFrame(mainClient, 'still-main-draft', 'main Client stayed interactive after companion terminal')
    await mainClient.press('Ctrl+U')
    await waitFrameGone(mainClient, 'still-main-draft', 'main Client editor cleared after companion terminal')

    jobFollow = spawnCompanion(scene, extraPayload(scene, host, {
      kind: 'job',
      sessionId,
      jobId: registered.jobId,
      opening: {
        kind: registered.jobKind ?? 'bash',
        label: registered.label ?? 'bash',
        status: 'running',
      },
      theme: 'light',
    }), 'companion-job-follow')
    await waitScreenText(jobFollow, text => text.includes('Running'), 'companion Job follow screen')
    writeFileSync(join(host.jobWorkRoot!, 'job.release'), 'release\n', { mode: 0o600, flag: 'wx' })
    const settled = await fixtureHelpers.waitForC1WorkEvent(
      host.jobWorkRoot!,
      event => event.kind === 'job-event' && event.event === 'settled' && event.jobId === registered.jobId,
      'companion first Job settled',
    )
    expect(settled.output).toContain('c1-job-done')
    await waitScreenText(
      jobFollow,
      text => text.includes('c1-job-done') && !text.includes('‣ Running'),
      'companion Job follow settled output',
    )
    jobFollow.write('\x03')
    expect(await jobFollow.exit, 'the companion Job host exits cleanly on Ctrl+C').toEqual({ code: 0, signal: null })
    expect((await scene.sessionIds()).sort(), 'the companion Job follow created no new Session').toEqual(sessionsBefore)

    rmSync(join(host.jobWorkRoot!, 'job.release'), { force: true })
    secondClient = await scene.startClient({
      label: 'companion-main-stop',
      ...clientDirectories(scene, 'companion-main-stop'),
    })
    const secondSession = await openSession(scene, secondClient, 'background-job prompt', 'companion-main-stop')
    const secondRegistered = await fixtureHelpers.waitForC1WorkEvent(
      host.jobWorkRoot!,
      event => event.kind === 'job-event' && event.event === 'registered' && event.jobId !== registered.jobId,
      'companion second Job registered',
    )
    expect(secondRegistered.owner).toBe(secondSession)
    const sessionsBeforeStop = (await scene.sessionIds()).sort()
    jobStop = spawnCompanion(scene, extraPayload(scene, host, {
      kind: 'job',
      sessionId: secondSession,
      jobId: secondRegistered.jobId,
      opening: {
        kind: secondRegistered.jobKind ?? 'bash',
        label: secondRegistered.label ?? 'bash',
        status: 'running',
      },
      theme: 'dark',
    }), 'companion-job-stop')
    await waitScreenText(jobStop, text => text.includes('Running'), 'companion Job stop screen')
    jobStop.write('s')
    const stopped = await fixtureHelpers.waitForC1WorkEvent(
      host.jobWorkRoot!,
      event => event.kind === 'job-event' && event.event === 'settled' && event.jobId === secondRegistered.jobId,
      'companion Job stopped through the follow/stop flow',
    )
    expect(stopped.status, 'the Host Job stop reached a settled state').not.toBe('running')
    expect(stopped.output ?? '', 'the stopped Job never produced the released output').not.toContain('c1-job-done')
    jobStop.write('\x03')
    expect(await jobStop.exit, 'the companion Job stop host exits cleanly on Ctrl+C').toEqual({ code: 0, signal: null })
    expect((await scene.sessionIds()).sort(), 'the companion Job stop created no new Session').toEqual(sessionsBeforeStop)

    await headless.port.close(sessionId, createdTerminal.id)
    await mainClient.exitGracefully()
    await secondClient.exitGracefully()
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    for (const proc of [terminal, jobFollow, jobStop]) {
      if (proc !== undefined) {
        try { proc.write('\x03') } catch { /* already closed */ }
        try { proc.stop() } catch { /* already closed */ }
      }
    }
    try { await headless?.dispose() } catch { /* scene cleanup below owns the Host */ }
    try { await scene.dispose() } catch (cleanupError) {
      if (primary !== undefined) {
        throw new AggregateError([primary, cleanupError], 'companion E2E failed and Scene cleanup also failed')
      }
      throw cleanupError
    }
  }
})
