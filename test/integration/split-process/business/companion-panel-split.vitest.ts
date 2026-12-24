/**
 * Real Split-process E2E for the companion plugin-panel relay: one isolated
 * Host, one real main Client inside a private tmux pane-host fixture, and the
 * real companion renderer process opened through `/test-panel-open`.
 *
 * @module @xmoon76/dsh-pi-tui/integration/split-process/business/companion-panel-split
 */

import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import {
  createSplitProcessScene,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { readOfficialClientRecords } from '../../../support/split-process-client.ts'
import { createTestTempDir } from '../../../support/temp-lifecycle.ts'
import { VirtualTerminal } from '../../../support/virtual-terminal.ts'

const harnessHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'dsh-smoke-harness.mjs')).href
) as {
  dshInvocation(harnessDir: string): string[]
  installPlugin(
    invocation: string[],
    spec: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    retry?: boolean,
    options?: Record<string, unknown>,
  ): void
}

const PYTHON_BRIDGE = [
  'import os, pty, sys, select, fcntl, termios, struct',
  'cols = int(os.environ.get("COMPANION_PTY_COLS", "160"))',
  'rows = int(os.environ.get("COMPANION_PTY_ROWS", "48"))',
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

interface PtyProcess {
  readonly raw: () => string
  readonly stderr: () => string
  readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  readonly pid: () => number | undefined
  write(data: string): void
  stop(): void
  kill(signal: NodeJS.Signals): void
  screenText(): Promise<string>
}

function spawnMainClient(
  scene: SplitProcessScene,
  options: {
    readonly label: string
    readonly home: string
    readonly cwd: string
    readonly recordFile: string
    readonly scratch: string
    readonly tmuxEnv?: NodeJS.ProcessEnv
    readonly panelLog: string
    readonly cols?: number
    readonly rows?: number
  },
): PtyProcess {
  const cols = options.cols ?? 160
  const rows = options.rows ?? 48
  const hookPath = join(scene.workDir, `main-client-env-hook-${options.label}.cjs`)
  const env: NodeJS.ProcessEnv = {
    ...scene.installation.base.env,
    HOME: options.home,
    DSH_HOME: scene.installation.dshHome,
    SPLIT_PROCESS_DSH_ANCHOR: scene.installation.anchor,
    SPLIT_PROCESS_PROFILE: 'pi-tui',
    SPLIT_PROCESS_CLIENT_MODE: 'surface',
    SPLIT_PROCESS_SCRATCH: options.scratch,
    SPLIT_PROCESS_CLIENT_RECORD_FILE: options.recordFile,
    DSH_PI_TUI_ENTRY_RECORDS: '1',
    DSH_TEST_PANEL_LOG: options.panelLog,
    ...(options.tmuxEnv ?? {}),
    TERM: 'xterm-256color',
    COLUMNS: String(cols),
    LINES: String(rows),
    COMPANION_PTY_COLS: String(cols),
    COMPANION_PTY_ROWS: String(rows),
  }
  delete env.ZELLIJ
  delete env.STY
  if (options.tmuxEnv === undefined) {
    delete env.TMUX
    delete env.TMUX_PANE
  }
  writeFileSync(hookPath, '// main Client fixture hook\n', { mode: 0o600 })
  const child = spawn(
    '/usr/bin/python3',
    ['-u', '-c', PYTHON_BRIDGE, process.execPath, '--require', hookPath, scene.installation.entries.client],
    {
      cwd: options.cwd,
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
  const screen = new VirtualTerminal(cols, rows)
  let written = 0
  return {
    raw: () => raw,
    stderr: () => stderr,
    exit,
    pid: () => pid,
    write: (data: string) => { child.stdin.write(data) },
    stop: () => { child.stdin.end() },
    kill: (signal: NodeJS.Signals) => {
      if (pid !== undefined) {
        try { process.kill(pid, signal) } catch { /* already gone */ }
      }
    },
    screenText: async () => {
      if (raw.length > written) {
        screen.write(raw.slice(written))
        written = raw.length
        await screen.flush()
      }
      return screen.getViewport().join('\n')
    },
  }
}

interface PrivateTmux {
  readonly socketName: string
  readonly socketPath: string
  readonly anchorPane: string
  readonly env: NodeJS.ProcessEnv
  listPanes(): string[]
  capture(paneId: string): string
  sendText(paneId: string, text: string): void
  sendKey(paneId: string, key: string): void
  resizePane(paneId: string, cols: number, rows: number): void
  paneSize(paneId: string): { readonly width: number; readonly height: number }
  waitPaneExitStatus(paneId: string, timeoutMs?: number): Promise<number>
  dispose(): Promise<void>
}

async function startPrivateTmux(scene: SplitProcessScene): Promise<PrivateTmux> {
  // tmux appends `tmux-<uid>/<socket>` to TMUX_TMPDIR; keep that private root
  // short enough for macOS's 104-byte Unix-domain socket path limit.
  const root = createTestTempDir('dsh-cs-', homedir())
  chmodSync(root, 0o700)
  const socketName = `cs${process.pid.toString(36)}${randomUUID().slice(0, 6)}`
  const serverEnv: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: root }
  delete serverEnv.TMUX
  delete serverEnv.TMUX_PANE
  delete serverEnv.ZELLIJ
  delete serverEnv.STY
  const run = (args: string[]): { status: number | null; stdout: string; stderr: string } =>
    spawnSync('tmux', ['-N', '-L', socketName, ...args], { encoding: 'utf8', env: serverEnv })
  expect(spawnSync('tmux', ['-V'], { encoding: 'utf8' }).status, 'real tmux required').toBe(0)
  const server = spawn('tmux', ['-D', '-f', '/dev/null', '-L', socketName], { stdio: 'ignore', env: serverEnv })
  const closed = new Promise<void>(resolve => server.once('close', () => resolve()))
  let socketPath = ''
  let anchorPane = ''
  try {
    const started = Date.now()
    while (run(['show-options', '-g']).status !== 0) {
      if (Date.now() - started > 15_000) throw new Error('private tmux server did not accept commands')
      await sleep(50)
    }
    socketPath = run(['display', '-p', '#{socket_path}']).stdout.trim()
    expect(socketPath).not.toBe('')
    const session = run([
      'new-session', '-d', '-s', 'anchor', '-x', '160', '-y', '48', '--',
      process.execPath, '-e', 'setInterval(() => {}, 60_000)',
    ])
    expect(session.status, session.stderr).toBe(0)
    const remain = run(['set-option', '-w', '-t', 'anchor', 'remain-on-exit', 'on'])
    expect(remain.status, remain.stderr).toBe(0)
    anchorPane = run(['display', '-p', '-t', 'anchor', '#{pane_id}']).stdout.trim()
    expect(anchorPane).toMatch(/^%\d+$/u)
  } catch (error) {
    server.kill('SIGTERM')
    await closed
    rmSync(root, { recursive: true, force: true })
    throw error
  }
  const checked = (args: string[]): string => {
    const result = run(args)
    if (result.status !== 0) throw new Error(`tmux ${args.join(' ')} failed: ${result.stderr}`)
    return result.stdout
  }
  return {
    socketName,
    socketPath,
    anchorPane,
    env: {
      TMUX: `${socketPath},${server.pid ?? 0},0`,
      TMUX_PANE: anchorPane,
      TMUX_TMPDIR: root,
    },
    listPanes: () => checked(['list-panes', '-t', 'anchor', '-F', '#{pane_id}'])
      .split(/\r?\n/u).map(line => line.trim()).filter(Boolean),
    capture: paneId => checked(['capture-pane', '-p', '-t', paneId]),
    sendText: (paneId, text) => { checked(['send-keys', '-t', paneId, '-l', text]) },
    sendKey: (paneId, key) => { checked(['send-keys', '-t', paneId, key]) },
    resizePane: (paneId, cols, rows) => {
      checked(['resize-pane', '-t', paneId, '-x', String(cols), '-y', String(rows)])
    },
    paneSize: (paneId) => {
      const raw = checked(['display', '-p', '-t', paneId, '#{pane_width} #{pane_height}']).trim()
      const [width, height] = raw.split(/\s+/u).map(Number)
      return { width: width ?? 0, height: height ?? 0 }
    },
    waitPaneExitStatus: async (paneId, timeoutMs = 30_000) => {
      const started = Date.now()
      for (;;) {
        const result = run(['display-message', '-p', '-t', paneId, '#{pane_dead} #{pane_dead_status}'])
        if (result.status === 0) {
          const [dead, status] = result.stdout.trim().split(/\s+/u)
          if (dead === '1') return Number(status)
        }
        if (Date.now() - started > timeoutMs) {
          throw new Error(`pane ${paneId} did not exit within ${String(timeoutMs)}ms; capture=${JSON.stringify(checked(['capture-pane', '-p', '-t', paneId]).slice(-2000))}`)
        }
        await sleep(50)
      }
    },
    dispose: async () => {
      server.kill('SIGTERM')
      await closed
      rmSync(socketPath, { force: true })
      rmSync(root, { recursive: true, force: true })
    },
  }
}

async function waitFor<T>(
  label: string,
  read: () => T | undefined | false,
  timeoutMs = 90_000,
): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = await read()
    if (value !== undefined && value !== false) return value
    if (Date.now() - started >= timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await sleep(50)
  }
}

async function waitPaneText(
  tmux: PrivateTmux,
  paneId: string,
  predicate: (text: string) => boolean,
  label: string,
  timeoutMs = 90_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const text = tmux.capture(paneId)
    if (predicate(text)) return text
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: pane text never matched; text=${JSON.stringify(text.slice(-2500))}`)
    }
    await sleep(50)
  }
}

async function waitMainScreen(
  proc: PtyProcess,
  predicate: (text: string) => boolean,
  label: string,
  timeoutMs = 90_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const text = await proc.screenText()
    if (predicate(text)) return text
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: main screen never matched; text=${JSON.stringify(text.slice(-2500))}; stderr=${JSON.stringify(proc.stderr().slice(-1500))}`)
    }
    await sleep(50)
  }
}

async function exitMainClient(proc: PtyProcess, label: string): Promise<void> {
  proc.write('/exit')
  await waitMainScreen(proc, text => text.includes('/exit'), `${label} /exit draft`, 30_000)
  proc.write('\r')
  const result = await Promise.race([
    proc.exit,
    sleep(30_000).then(() => {
      throw new Error(`${label}: /exit did not close the Client; stderr=${JSON.stringify(proc.stderr().slice(-1500))}`)
    }),
  ])
  expect(result, `${label} exits cleanly`).toEqual({ code: 0, signal: null })
}

async function waitForRecord(
  recordFile: string,
  label: string,
  predicate: (record: Record<string, any>) => boolean,
  timeoutMs = 120_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const records = readOfficialClientRecords(recordFile, label, { allowIncompleteTail: true })
    const found = records.find(predicate)
    if (found !== undefined) return found
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no matching office record within ${String(timeoutMs)}ms`)
    }
    await sleep(50)
  }
}

function clientDirectories(scene: SplitProcessScene, label: string): {
  readonly home: string
  readonly cwd: string
  readonly scratch: string
  readonly recordFile: string
} {
  const root = join(scene.workDir, 'clients', label)
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  const scratch = join(root, 'scratch')
  for (const dir of [home, cwd, scratch]) mkdirSync(dir, { recursive: true, mode: 0o700 })
  return {
    home,
    cwd,
    scratch,
    recordFile: join(root, 'client-records.jsonl'),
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

function packPanelFixture(scene: SplitProcessScene): string {
  const fixtureDir = join(process.cwd(), 'test', 'fixtures', 'companion-panel-split-plugin')
  const packDir = join(scene.workDir, 'panel-fixture-pack')
  mkdirSync(packDir, { recursive: true, mode: 0o700 })
  const packed = spawnSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', packDir], {
    cwd: fixtureDir,
    encoding: 'utf8',
  })
  if (packed.status !== 0) {
    throw new Error(`npm pack failed for companion panel fixture: ${packed.stderr}\n${packed.stdout}`)
  }
  const parsed = JSON.parse(packed.stdout) as Array<{ filename: string }>
  const filename = parsed[0]?.filename
  if (filename === undefined) throw new Error('npm pack returned no filename')
  return join(packDir, filename)
}

function installPanelFixture(scene: SplitProcessScene): void {
  const tarball = packPanelFixture(scene)
  const harnessDir = dirname(dirname(dirname(dirname(scene.installation.anchor))))
  harnessHelpers.installPlugin(
    harnessHelpers.dshInvocation(harnessDir),
    tarball,
    harnessDir,
    scene.installation.base.env,
    false,
  )
}

function readPanelEvents(logPath: string): Array<Record<string, any>> {
  if (!existsSync(logPath)) return []
  const events: Array<Record<string, any>> = []
  for (const line of readFileSync(logPath, 'utf8').split('\n')) {
    if (line === '') continue
    try {
      events.push(JSON.parse(line) as Record<string, any>)
    } catch {
      // A partially flushed tail is ignored until the next poll.
    }
  }
  return events
}

async function waitPanelEvent(
  logPath: string,
  label: string,
  predicate: (event: Record<string, any>) => boolean,
  timeoutMs = 120_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const found = readPanelEvents(logPath).find(predicate)
    if (found !== undefined) return found
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no matching panel event within ${String(timeoutMs)}ms; events=${JSON.stringify(readPanelEvents(logPath))}`)
    }
    await sleep(50)
  }
}

async function startReadyMain(
  scene: SplitProcessScene,
  label: string,
  tmux: PrivateTmux | undefined,
  panelLog: string,
): Promise<{ readonly main: PtyProcess; readonly recordFile: string }> {
  const dirs = clientDirectories(scene, label)
  const main = spawnMainClient(scene, {
    label,
    ...dirs,
    ...(tmux === undefined ? {} : { tmuxEnv: tmux.env }),
    panelLog,
  })
  await waitForRecord(dirs.recordFile, `${label} main`, record => record.m4a0 === 'ready')
  await waitMainScreen(main, text => text.length > 0, `${label} initial frame`)
  return { main, recordFile: dirs.recordFile }
}

test('companion panel split E2E: 3-process create, input update, resize and Ctrl+] exit', { timeout: 360_000 }, async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let tmux: PrivateTmux | undefined
  let main: PtyProcess | undefined
  let primary: unknown
  try {
    installPanelFixture(scene)
    tmux = await startPrivateTmux(scene)
    host = await scene.startHost()
    const profileBefore = profileSnapshot(scene)
    const panelLog = join(scene.workDir, 'panel-events.jsonl')
    const started = await startReadyMain(scene, 'companion-panel-split', tmux, panelLog)
    main = started.main

    main.write('/test-panel-open\r')
    const created = await waitPanelEvent(panelLog, 'companion pane create', event => event.event === 'create')
    expect(created.mode).toBe('companion-pane')
    expect(statSync(panelLog).mode & 0o777, 'the JSONL log is owner-only').toBe(0o600)
    expect(readPanelEvents(panelLog).filter(event => event.event === 'create')).toHaveLength(1)

    const paneId = await waitFor('companion pane created', () => {
      const panes = tmux!.listPanes()
      return panes.length === 2 ? panes.find(pane => pane !== tmux!.anchorPane) : undefined
    })
    const createdSize = tmux.paneSize(paneId)
    expect(created.width).toBe(createdSize.width)
    expect(created.height).toBe(Math.max(1, createdSize.height - 2))
    await waitPaneText(tmux, paneId, text => text.includes('Panel ready companion-pane'), 'companion pane paints initial view')

    tmux.sendKey(paneId, 'u')
    await waitPanelEvent(panelLog, 'plugin input u', event => event.event === 'input' && event.key === 'u')
    await waitPanelEvent(panelLog, 'plugin update', event => event.event === 'update')
    await waitPaneText(tmux, paneId, text => text.includes('Panel updated by u'), 'companion pane paints updated view')

    tmux.resizePane(paneId, 90, 30)
    await waitPanelEvent(panelLog, 'plugin resize', event => event.event === 'resize')
    const size = tmux.paneSize(paneId)
    const resizeEvent = readPanelEvents(panelLog).find(event => event.event === 'resize')!
    expect(resizeEvent.width).toBe(size.width)
    expect(resizeEvent.height).toBe(Math.max(1, size.height - 2))

    tmux.sendKey(paneId, 'C-]')
    await waitPanelEvent(panelLog, 'plugin dispose', event => event.event === 'dispose')
    expect(await tmux.waitPaneExitStatus(paneId, 30_000)).toBe(0)
    expect(profileSnapshot(scene), 'the fixture install is the only profile change').toBe(profileBefore)
  } catch (error) {
    primary = error
    throw error
  } finally {
    if (main !== undefined) {
      try { main.kill('SIGTERM') } catch { /* already closed */ }
      try { main.stop() } catch { /* already closed */ }
      if (!primary && main.pid() !== undefined) {
        await Promise.race([main.exit, sleep(5_000)]).catch(() => undefined)
      }
    }
    if (tmux !== undefined) await tmux.dispose().catch(() => undefined)
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) {
        throw new AggregateError([primary, cleanupError], 'companion panel split E2E failed and Scene cleanup also failed')
      }
      throw cleanupError
    }
  }
})

test('companion panel split E2E: split failure falls back to one fullscreen create', { timeout: 360_000 }, async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let main: PtyProcess | undefined
  let primary: unknown
  try {
    installPanelFixture(scene)
    host = await scene.startHost()
    const panelLog = join(scene.workDir, 'panel-events-fullscreen.jsonl')
    const started = await startReadyMain(scene, 'companion-panel-fullscreen', undefined, panelLog)
    main = started.main
    main.write('/test-panel-open\r')
    const created = await waitPanelEvent(panelLog, 'fullscreen create', event => event.event === 'create')
    expect(created.mode).toBe('fullscreen')
    expect(created.width).toBeGreaterThan(0)
    expect(created.height).toBeGreaterThan(0)
    await waitMainScreen(main, text => text.includes('Panel ready fullscreen'), 'fullscreen panel painted')
    expect(readPanelEvents(panelLog).filter(event => event.event === 'create')).toHaveLength(1)
  } catch (error) {
    primary = error
    throw error
  } finally {
    if (main !== undefined) {
      try { main.kill('SIGTERM') } catch { /* already closed */ }
      try { main.stop() } catch { /* already closed */ }
      if (!primary && main.pid() !== undefined) {
        await Promise.race([main.exit, sleep(5_000)]).catch(() => undefined)
      }
    }
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) {
        throw new AggregateError([primary, cleanupError], 'companion panel fallback E2E failed and Scene cleanup also failed')
      }
      throw cleanupError
    }
  }
})

test('companion panel split E2E: main Client exit closes the companion renderer cleanly with owner-disconnected', { timeout: 360_000 }, async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let tmux: PrivateTmux | undefined
  let main: PtyProcess | undefined
  let primary: unknown
  try {
    installPanelFixture(scene)
    tmux = await startPrivateTmux(scene)
    host = await scene.startHost()
    const panelLog = join(scene.workDir, 'panel-events-disconnect.jsonl')
    const started = await startReadyMain(scene, 'companion-panel-disconnect', tmux, panelLog)
    main = started.main
    main.write('/test-panel-open\r')
    await waitPanelEvent(panelLog, 'companion pane create before main exit', event => event.event === 'create')
    const paneId = await waitFor('companion pane created before main exit', () => {
      const panes = tmux!.listPanes()
      return panes.length === 2 ? panes.find(pane => pane !== tmux!.anchorPane) : undefined
    })
    await waitPaneText(tmux, paneId, text => text.includes('Panel ready companion-pane'), 'companion pane paints before main exit')
    await exitMainClient(main, 'companion-panel-disconnect main')
    expect(await tmux.waitPaneExitStatus(paneId, 30_000), 'owner-disconnected closes the companion renderer with exit 0').toBe(0)
    expect(readPanelEvents(panelLog).some(event => event.event === 'create')).toBe(true)
  } catch (error) {
    primary = error
    throw error
  } finally {
    if (main !== undefined) {
      try { main.kill('SIGTERM') } catch { /* already closed */ }
      try { main.stop() } catch { /* already closed */ }
      if (!primary && main.pid() !== undefined) {
        await Promise.race([main.exit, sleep(5_000)]).catch(() => undefined)
      }
    }
    if (tmux !== undefined) await tmux.dispose().catch(() => undefined)
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) {
        throw new AggregateError([primary, cleanupError], 'companion panel disconnect E2E failed and Scene cleanup also failed')
      }
      throw cleanupError
    }
  }
})
