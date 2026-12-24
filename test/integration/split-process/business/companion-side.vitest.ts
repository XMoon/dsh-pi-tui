/**
 * Real Split-process E2E for the companion Side slice: one isolated Host, one
 * real main Client inside a private tmux pane-host fixture, and the Side
 * companion Client opened through the production `/side` split path.
 *
 * @module @xmoon76/dsh-pi-tui/integration/split-process/business/companion-side
 */

import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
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

type WorkEvent = Record<string, any>

const fixtureHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  readC1WorkEvents(root: string): WorkEvent[]
  waitForC1WorkEvent(root: string, predicate: (event: WorkEvent) => boolean, label: string, timeoutMs?: number): Promise<WorkEvent>
}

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

function layoutForPty(cols: number, rows: number): VirtualTerminal {
  return new VirtualTerminal(cols, rows)
}

function spawnMainClient(
  scene: SplitProcessScene,
  options: {
    readonly label: string
    readonly home: string
    readonly cwd: string
    readonly recordFile: string
    readonly scratch: string
    readonly tmuxEnv: NodeJS.ProcessEnv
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
    ...options.tmuxEnv,
    TERM: 'xterm-256color',
    COLUMNS: String(cols),
    LINES: String(rows),
    COMPANION_PTY_COLS: String(cols),
    COMPANION_PTY_ROWS: String(rows),
  }
  delete env.ZELLIJ
  delete env.STY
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
  const screen = layoutForPty(cols, rows)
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
      throw new Error(`${label}: side pane never matched; text=${JSON.stringify(text.slice(-2500))}`)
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

async function exitMainClient(proc: PtyProcess, label: string, draftText?: string): Promise<void> {
  if (draftText !== undefined) {
    proc.write('\x03')
    await waitMainScreen(proc, text => !text.includes(draftText), `${label} draft cleared`, 10_000)
  }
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

async function installSidechat(scene: SplitProcessScene): Promise<void> {
  const harnessDir = dirname(dirname(dirname(dirname(scene.installation.anchor))))
  harnessHelpers.installPlugin(
    harnessHelpers.dshInvocation(harnessDir),
    '@deepseek-ai/dsh-client-ui-sidechat@0.3.0-rc.5',
    harnessDir,
    scene.installation.base.env,
    false,
  )
  // Adding a plugin makes pnpm re-layout the tarball-installed candidate's
  // dependency tree (not its source): it nests the candidate's exact zod/ACP
  // dependencies and hoists the plugin's zod. Put those directory links back
  // where the candidate was installed so the Scene's immutable installed
  // payload stays byte-identical, and nest the plugin's zod under sidechat.
  const profileModules = join(scene.installation.profileDir, 'node_modules')
  const candidateModules = join(scene.installation.profilePackage, 'node_modules')
  if (existsSync(candidateModules)) {
    const sidechatModules = join(profileModules, '@deepseek-ai', 'dsh-client-ui-sidechat', 'node_modules')
    mkdirSync(sidechatModules, { recursive: true })
    if (existsSync(join(profileModules, 'zod'))) {
      renameSync(join(profileModules, 'zod'), join(sidechatModules, 'zod'))
    }
    for (const entry of readdirSync(candidateModules)) {
      const source = join(candidateModules, entry)
      const destination = join(profileModules, entry)
      if (existsSync(destination)) {
        renameSync(destination, join(sidechatModules, entry))
      }
      renameSync(source, destination)
    }
    rmSync(candidateModules, { recursive: true, force: true })
  }
  const packageJson = join(
    scene.installation.profileDir,
    'node_modules',
    '@deepseek-ai',
    'dsh-client-ui-sidechat',
    'package.json',
  )
  expect(existsSync(packageJson), 'the real sidechat Host/Client plugin is installed into the isolated profile').toBe(true)
}

function releaseFile(path: string, label: string): void {
  if (path === '') throw new Error(`${label}: no release path`)
  writeFileSync(path, 'release\n', { mode: 0o600 })
}

function readArchivedSessionIds(dshHome: string): string[] {
  const archived = new Set<string>()
  const visit = (directory: string, depth: number): void => {
    if (depth > 7) return
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'sessions' || entry.name === 'node_modules') continue
        visit(path, depth + 1)
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        try {
          const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
          const object = parsed as Record<string, unknown> | null
          const global = typeof object?.global === 'object' && object.global !== null
            ? object.global as Record<string, unknown>
            : undefined
          const record = typeof object?.record === 'object' && object.record !== null
            ? object.record as Record<string, unknown>
            : undefined
          const values = Array.isArray(object?.archivedSessionIds)
            ? object.archivedSessionIds as unknown[]
            : Array.isArray(global?.archivedSessionIds)
              ? global.archivedSessionIds as unknown[]
              : Array.isArray(record?.archivedSessionIds)
                ? record.archivedSessionIds as unknown[]
                : []
          for (const value of values) if (typeof value === 'string') archived.add(value)
        } catch {
          // Non-JSON storage files are not workspace archive state.
        }
      }
    }
  }
  visit(dshHome, 0)
  return [...archived]
}

test('companion Side split E2E: first prompt, busy cancel, quote relay, main exit D1, fallback and non-empty retention', { timeout: 360_000 }, async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let tmux: PrivateTmux | undefined
  let main: PtyProcess | undefined
  let primary: unknown
  try {
    await installSidechat(scene)
    tmux = await startPrivateTmux(scene)
    host = await scene.startHost({ scenario: 'long-turn' })
    const profileBefore = profileSnapshot(scene)
    const dirs = clientDirectories(scene, 'companion-side-split-main')
    main = spawnMainClient(scene, {
      label: 'companion-side-split-main',
      ...dirs,
      tmuxEnv: tmux.env,
    })
    await waitForRecord(dirs.recordFile, 'companion-side main', record => record.m4a0 === 'ready')
    await waitMainScreen(main, text => text.length > 0, 'main Client initial frame')

    const beforeParent = new Set(await scene.sessionIds())
    main.write('parent seed prompt\r')
    const parentSessionId = await scene.waitForNewSessionId(beforeParent, 'companion-side parent Session')
    await scene.waitForHostSessionHeader(parentSessionId, 'companion-side parent header')
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'long-turn-held' && event.sessionId === parentSessionId,
      'parent seed turn held',
      120_000,
    )
    const releasePath = join(host.workloadRoot!, 'long-turn.release')
    releaseFile(releasePath, 'parent seed release')
    await scene.waitForSessionEvent(parentSessionId, 0, event => event.type === 'turn/end', 'parent seed turn end')
    rmSync(releasePath, { force: true })

    const beforeSide = new Set(await scene.sessionIds())
    main.write('/side first side prompt\r')
    const sideSessionId = await scene.waitForNewSessionId(beforeSide, 'companion-side Side Session')
    await scene.waitForHostSessionHeader(sideSessionId, 'companion-side Side header')
    await waitFor('Side split pane opened', () => {
      const panes = tmux!.listPanes()
      return panes.length === 2 ? panes.find(pane => pane !== tmux!.anchorPane) : undefined
    })
    const sidePane = tmux!.listPanes().find(pane => pane !== tmux!.anchorPane)!
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'long-turn-held' && event.sessionId === sideSessionId && event.attempt === 1,
      'Side first prompt held turn',
      120_000,
    )
    await waitPaneText(tmux, sidePane, text => text.includes('long-turn started'), 'Side first prompt painted')
    const sideEventsBeforeCancel = (scene.sessionEvents(sideSessionId) ?? []).length
    tmux.sendKey(sidePane, 'Escape')
    await scene.waitForSessionEvent(
      sideSessionId,
      sideEventsBeforeCancel,
      event => event.type === 'turn/end',
      'Side busy Esc cancelled the held turn',
      60_000,
    )
    expect(tmux.listPanes(), 'busy Esc cancels the turn without closing the companion pane').toContain(sidePane)

    tmux.sendText(sidePane, 'follow up after cancel')
    await waitPaneText(tmux, sidePane, text => text.includes('follow up after cancel'), 'Side composer shows follow-up')
    tmux.sendKey(sidePane, 'Enter')
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'long-turn-held' && event.sessionId === sideSessionId && event.attempt === 2,
      'Side follow-up held turn',
      120_000,
    )
    releaseFile(releasePath, 'Side follow-up release')
    await waitPaneText(
      tmux,
      sidePane,
      text => text.includes('long-turn answer 2'),
      'Side follow-up answer painted',
    )
    rmSync(releasePath, { force: true })

    main.write('existing main draft')
    await waitMainScreen(main, text => text.includes('existing main draft'), 'main draft text')
    tmux.sendText(sidePane, '/side quote')
    await waitPaneText(tmux, sidePane, text => text.includes('/side quote'), 'Side composer shows quote command')
    tmux.sendKey(sidePane, 'Enter')
    await waitMainScreen(
      main,
      text => text.includes('existing main draft') && text.includes('> long-turn answer 2'),
      'main draft received the lossless quoted reply',
    )
    await waitPaneText(tmux, sidePane, text => text.includes('Quoted into main conversation'), 'Side quote ACK notice')
    expect(tmux.listPanes(), 'an acknowledged quote keeps the companion pane alive').toContain(sidePane)

    await exitMainClient(main, 'companion-side main', 'existing main draft')
    expect(tmux.listPanes(), 'D1: the companion Side stays alive after main Client exit').toContain(sidePane)

    tmux.sendText(sidePane, '/side quote')
    await waitPaneText(tmux, sidePane, text => text.includes('/side quote'), 'Side composer shows degraded quote command')
    tmux.sendKey(sidePane, 'Enter')
    await waitPaneText(
      tmux,
      sidePane,
      text => /Main conversation unavailable|main conversation is unavailable/u.test(text),
      'Side quote fallback notice after main exit',
    )
    expect(tmux.listPanes(), 'a degraded quote keeps the companion pane alive').toContain(sidePane)

    tmux.sendText(sidePane, 'conversation after main exit')
    await waitPaneText(tmux, sidePane, text => text.includes('conversation after main exit'), 'Side composer shows post-exit prompt')
    tmux.sendKey(sidePane, 'Enter')
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'long-turn-held' && event.sessionId === sideSessionId && event.attempt === 3,
      'Side post-main-exit held turn',
      120_000,
    )
    releaseFile(releasePath, 'Side post-main-exit release')
    await waitPaneText(
      tmux,
      sidePane,
      text => text.includes('long-turn answer 3'),
      'Side continued conversation after main exit',
    )
    rmSync(releasePath, { force: true })

    tmux.sendKey(sidePane, 'Escape')
    await waitFor('companion Side Esc exit', () => !tmux!.listPanes().includes(sidePane) ? true : undefined)
    expect(await scene.sessionIds(), 'a used Side conversation survives companion exit').toContain(sideSessionId)
    expect(profileSnapshot(scene), 'the companion Side and main Client never mutate the installed profile').toBe(profileBefore)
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
        throw new AggregateError([primary, cleanupError], 'companion Side E2E failed and Scene cleanup also failed')
      }
      throw cleanupError
    }
  }
})

test('companion Side split E2E: parent approval settles without a main Client and an empty Side archives on exit', { timeout: 360_000 }, async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let tmux: PrivateTmux | undefined
  let main: PtyProcess | undefined
  let primary: unknown
  try {
    await installSidechat(scene)
    tmux = await startPrivateTmux(scene)
    host = await scene.startHost({ scenario: 'child', holdChild: true, interactionChildFork: true })
    const profileBefore = profileSnapshot(scene)
    const dirs = clientDirectories(scene, 'companion-side-d1-main')
    main = spawnMainClient(scene, {
      label: 'companion-side-d1-main',
      ...dirs,
      tmuxEnv: tmux.env,
    })
    await waitForRecord(dirs.recordFile, 'companion-side d1 main', record => record.m4a0 === 'ready')
    const beforeParent = new Set(await scene.sessionIds())
    main.write('parent seed prompt\r')
    const parentSessionId = await scene.waitForNewSessionId(beforeParent, 'companion-side d1 parent Session')
    await scene.waitForHostSessionHeader(parentSessionId, 'companion-side d1 parent header')
    const started = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'subagent-start' && event.childId !== undefined,
      'companion-side d1 child start',
      120_000,
    )
    const childId = String(started.childId)
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'child-stream-held' && event.sessionId === childId,
      'companion-side d1 child held',
      120_000,
    )

    const releasePath = host.childReleasePath
    if (typeof releasePath !== 'string' || releasePath === '') throw new Error('child release path missing')
    releaseFile(releasePath, 'companion-side d1 child release')
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'subagent-end' && event.childId === childId,
      'companion-side d1 child complete',
      120_000,
    )
    await scene.waitForSessionEvent(parentSessionId, 0, event => event.type === 'turn/end', 'parent seed turn end')

    const beforeSide = new Set(await scene.sessionIds())
    main.write('/side\r')
    const sideSessionId = await scene.waitForNewSessionId(beforeSide, 'companion-side empty Side Session')
    await scene.waitForHostSessionHeader(sideSessionId, 'companion-side empty Side header')
    const sidePane = await waitFor('empty Side split pane', () => {
      const panes = tmux!.listPanes()
      return panes.length === 2 ? panes.find(pane => pane !== tmux!.anchorPane) : undefined
    })
    await waitPaneText(tmux, sidePane, text => text.includes('Side'), 'empty Side companion mounted')

    await exitMainClient(main, 'companion-side d1 main')
    expect(tmux.listPanes(), 'D1: Side companion survives main Client exit').toContain(sidePane)

    const control = host.lifecycleControlPath
    if (typeof control !== 'string' || control === '') throw new Error('child approval test requires lifecycle control')
    const requestId = randomUUID()
    writeFileSync(
      join(control, `interaction-child-ask-${requestId}.json`),
      JSON.stringify({ action: 'interaction-child-ask', sessionId: parentSessionId, requestId }),
      { mode: 0o600, flag: 'wx' },
    )
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'interaction-child-ask' && event.requestId === requestId,
      'parent approval policy armed',
      120_000,
    )
    const followUpId = randomUUID()
    writeFileSync(
      join(control, `followup-session-${followUpId}.json`),
      JSON.stringify({
        action: 'followup-session',
        sessionId: parentSessionId,
        text: 'interaction-child-approval after main exit',
        requestId: followUpId,
      }),
      { mode: 0o600, flag: 'wx' },
    )
    await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'lifecycle-followup' && event.requestId === followUpId,
      'parent follow-up dispatched',
      120_000,
    )
    const approvalRequest = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'approval-request' && event.sessionId === parentSessionId,
      'parent approval request after main exit',
      120_000,
    )
    const approvalSettled = await fixtureHelpers.waitForC1WorkEvent(
      host.workloadRoot!,
      event => event.kind === 'approval-settled' && event.callId === approvalRequest.callId,
      'parent approval waterfall settled without a main Client',
      30_000,
    )
    expect(typeof approvalSettled.outcome, 'the Host waterfall settled the parent approval').toBe('string')
    expect(tmux.capture(sidePane).includes('[y] Allow once'),
      'the Side companion never presents a parent approval').toBe(false)
    expect(tmux.listPanes(), 'the Side companion remains alive and idle after the parent waterfall settles').toContain(sidePane)

    tmux.sendKey(sidePane, 'Escape')
    await waitFor('empty Side Esc exit', () => !tmux!.listPanes().includes(sidePane) ? true : undefined)
    const archived = await waitFor(
      'empty Side archiveUnused durable archive',
      () => {
        const ids = readArchivedSessionIds(scene.installation.dshHome)
        return ids.includes(sideSessionId) ? ids : undefined
      },
      30_000,
    )
    expect(archived).toContain(sideSessionId)
    expect(profileSnapshot(scene), 'the sidechat plugin install is the only profile change').toBe(profileBefore)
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
        throw new AggregateError([primary, cleanupError], 'companion Side D1 E2E failed and Scene cleanup also failed')
      }
      throw cleanupError
    }
  }
})
