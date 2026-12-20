import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from '@xmoon76/pi-tui'
import type {
  TerminalCreateRequest,
  TerminalEnvironment,
  TerminalHandBackOutcome,
  TerminalShell,
  WebTerminalId,
  WebTerminalInfo,
} from '@deepseek-ai/dsh-api-terminal-controller/types'
import { TuiApp, type OwnedRunner, type TuiAppEvents } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { runOwned } from '../../src/runtime/process/tasks.ts'
import type { TerminalPort } from '../../src/runtime/terminal-port.ts'
import {
  registerTerminalsCommand,
  type TerminalsCommandDeps,
} from '../../src/tui/commands/terminals.ts'
import {
  TerminalsOverlay,
  type TerminalsOverlayOpenOptions,
} from '../../src/tui/components/terminals-overlay.ts'
import { TERMINAL_OPEN_FULLSCREEN_LABEL } from '../../src/tui/keybindings/hints.ts'
import { color } from '../../src/tui/theme/runtime.ts'
import type { TerminalAttachResult } from '../../src/tui/terminal/attach-session.ts'
import type { TuiCommandSpec } from '../../src/commands.ts'
import {
  LOCAL_COMMANDS,
  SESSIONLESS_COMMANDS,
} from '../../src/domain/command/policy.ts'
import {
  TSP_B2A_RESULT_NOTICE_COMMANDS,
  TSP_SUPPORTED_TUI_BUILTINS,
  tspBuiltinAvailability,
} from '../../src/app/command/tsp-capability.ts'

const startedApps = new Set<TuiApp>()
afterEach(() => {
  for (const app of [...startedApps]) {
    startedApps.delete(app)
    if (app.isDisposed()) continue
    try { app.dispose() } catch {}
  }
})

const TERM_ID = 'term-1' as WebTerminalId
const AGENT_ID = 'term-agent' as WebTerminalId
const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })

class TestTerminalPort implements TerminalPort {
  terminals: WebTerminalInfo[] = []
  availableShells: readonly TerminalShell[] = [{ path: '/bin/zsh', args: [], name: 'zsh' }]
  watchCalls = 0
  watchSignals: AbortSignal[] = []
  watchClosed = 0
  shellsCalls = 0
  createCalls: TerminalCreateRequest[] = []
  handBackCalls: Array<{ readonly terminalId: WebTerminalId; readonly confirmed: boolean }> = []
  handBackOutcomes: TerminalHandBackOutcome[] = ['returned']
  closeCalls: WebTerminalId[] = []
  environmentCalls = 0
  maxCols = 120
  maxRows = 40
  private watchVersion = 0
  private readonly watchWaiters = new Set<() => void>()

  async environment(): Promise<TerminalEnvironment> {
    this.environmentCalls += 1
    return {
      cwd: '/workspace',
      maxInputBytes: 4096,
      maxBufferedBytes: 8192,
      maxCols: this.maxCols,
      maxRows: this.maxRows,
      scrollback: 1000,
    }
  }

  async shells(): Promise<readonly TerminalShell[]> {
    this.shellsCalls += 1
    return this.availableShells
  }

  async list(): Promise<readonly WebTerminalInfo[]> {
    return this.terminals
  }

  async create(_sessionId: string, request: TerminalCreateRequest): Promise<WebTerminalInfo> {
    this.createCalls.push(request)
    const created: WebTerminalInfo = {
      id: request.id,
      title: 'New terminal',
      shell: { path: request.shellPath ?? '/bin/sh', args: [], name: 'shell' },
      cwd: '/workspace',
      cols: request.cols,
      rows: request.rows,
      state: 'running',
      exitCode: null,
      origin: 'user',
      control: 'user',
    }
    this.publish([...this.terminals, created])
    return created
  }

  watch(_sessionId: string, signal: AbortSignal): AsyncIterable<readonly WebTerminalInfo[]> {
    this.watchCalls += 1
    this.watchSignals.push(signal)
    const port = this
    return {
      [Symbol.asyncIterator]: async function* () {
        let version = port.watchVersion
        try {
          while (!signal.aborted) {
            yield port.terminals
            await port.waitForWatchChange(version, signal)
            version = port.watchVersion
          }
        } finally {
          port.watchClosed += 1
        }
      },
    }
  }

  publish(terminals: WebTerminalInfo[]): void {
    this.terminals = terminals
    this.watchVersion += 1
    for (const wake of [...this.watchWaiters]) wake()
  }

  attach(): never {
    throw new Error('the overlay attach path is supplied through its own callback')
  }

  async handBack(
    _sessionId: string,
    id: WebTerminalId,
    confirmed: boolean,
  ): Promise<TerminalHandBackOutcome> {
    this.handBackCalls.push({ terminalId: id, confirmed })
    return this.handBackOutcomes.shift() ?? 'returned'
  }

  async close(_sessionId: string, id: WebTerminalId): Promise<void> {
    this.closeCalls.push(id)
  }

  dispose(): void {}

  private waitForWatchChange(version: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.watchVersion !== version) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const wake = (): void => {
        this.watchWaiters.delete(wake)
        signal.removeEventListener('abort', wake)
        resolve()
      }
      this.watchWaiters.add(wake)
      signal.addEventListener('abort', wake, { once: true })
    })
  }
}

function terminalInfo(overrides: Partial<WebTerminalInfo> = {}): WebTerminalInfo {
  return {
    id: TERM_ID,
    title: 'Build',
    shell: { path: '/bin/sh', args: [], name: 'sh' },
    cwd: '/workspace',
    cols: 80,
    rows: 24,
    state: 'running',
    exitCode: null,
    origin: 'user',
    control: 'user',
    ...overrides,
  }
}

function invocation(rawInput: string): Parameters<TuiCommandSpec['handler']>[0] {
  return {
    commandId: 'command-1' as never,
    agent: undefined as never,
    rawInput,
    attachments: [],
    signal: new AbortController().signal,
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function mount(options: {
  readonly columns?: number
  readonly rows?: number
  readonly fullscreen?: boolean
  readonly openExternalEditor?: (draft: string) => Promise<string>
  readonly restoreTerminalTitle?: () => void
} = {}) {
  const vt = new VirtualTerminal(options.columns ?? 100, options.rows ?? 30)
  const labels: string[] = []
  const notices: Array<{ readonly text: string; readonly kind: 'info' | 'error' | undefined }> = []
  const owned: OwnedRunner = (label, task, settle) => {
    labels.push(label)
    runOwned(label, task, { ...settle, diag })
  }
  const base = {
    onSubmit: () => {},
    onExit: () => {},
    runOwned: owned,
  }
  const events: TuiAppEvents = options.openExternalEditor === undefined
    ? base
    : { ...base, openExternalEditor: options.openExternalEditor }
  const app = new TuiApp(vt, events, {
    displayState: { preset: 'full' },
    ...(options.restoreTerminalTitle === undefined ? {} : { restoreTerminalTitle: options.restoreTerminalTitle }),
  })
  app.start()
  startedApps.add(app)
  if (options.fullscreen === true) app.setFullscreen(true)
  return { vt, app, labels, notices }
}

function plainLines(vt: VirtualTerminal): string[] {
  return vt.getViewport().map(line => stripTerminalSequences(line))
}

function plainView(vt: VirtualTerminal): string {
  return plainLines(vt).join('\n')
}

function plainOverlay(rows: readonly string[]): string {
  return rows.map(line => stripTerminalSequences(line)).join('\n')
}

function directOverlay(port: TestTerminalPort): { readonly overlay: TerminalsOverlay; readonly closed: () => number } {
  let closeCalls = 0
  const overlay = new TerminalsOverlay({
    sessionId: 'session-1',
    port,
    attachTerminal: async () => ({ kind: 'fullscreen', outcome: { ok: false } }),
    notify: () => {},
    close: () => { closeCalls += 1 },
    requestRender: () => {},
    runOwned: (label, task, settle) => runOwned(label, task, { ...settle, diag }),
  })
  return { overlay, closed: () => closeCalls }
}

function roleStart(paint: (text: string) => string): string {
  const sample = paint('x')
  return sample.slice(0, sample.indexOf('x'))
}

function directMouse(
  type: TuiMouseEvent['type'],
  x: number,
  y: number,
  width: number,
  height: number,
  overrides: Partial<TuiMouseEvent> = {},
): TuiMouseEvent {
  return {
    type,
    button: 'left',
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
    ...overrides,
  }
}

function directCell(rows: readonly string[], text: string): { readonly row: number; readonly col: number } | undefined {
  const plainRows = rows.map(line => stripTerminalSequences(line))
  const row = plainRows.findIndex(line => line.includes(text))
  if (row < 0) return undefined
  const line = plainRows[row]!
  return { row, col: visibleWidth(line.slice(0, line.indexOf(text))) }
}

function directClick(
  overlay: TerminalsOverlay,
  width: number,
  text: string,
  overrides: Partial<TuiMouseEvent> = {},
): void {
  const rows = overlay.render(width)
  const cell = directCell(rows, text)
  assert.ok(cell !== undefined, `expected ${JSON.stringify(text)} in overlay:\n${rows.map(stripTerminalSequences).join('\n')}`)
  overlay.handleMouse(directMouse('press', cell.col, cell.row, width, rows.length, overrides))
  overlay.handleMouse(directMouse('click', cell.col, cell.row, width, rows.length, overrides))
}

function findCell(vt: VirtualTerminal, text: string): { readonly row: number; readonly col: number } | undefined {
  const lines = plainLines(vt)
  for (let row = 0; row < lines.length; row += 1) {
    const line = lines[row]!
    const index = line.indexOf(text)
    if (index < 0) continue
    return { row, col: visibleWidth(line.slice(0, index)) }
  }
  return undefined
}

function pressAt(vt: VirtualTerminal, row: number, col: number): void {
  vt.sendInput(`\x1b[<0;${col + 1};${row + 1}M`)
}

function releaseAt(vt: VirtualTerminal, row: number, col: number): void {
  vt.sendInput(`\x1b[<0;${col + 1};${row + 1}m`)
}

async function clickViewportText(vt: VirtualTerminal, text: string): Promise<void> {
  await vt.waitForRender()
  const cell = findCell(vt, text)
  assert.ok(cell !== undefined, `expected clickable ${JSON.stringify(text)} in:\n${plainView(vt)}`)
  pressAt(vt, cell.row, cell.col)
  releaseAt(vt, cell.row, cell.col)
}

function disposeMount(app: TuiApp): void {
  startedApps.delete(app)
  if (!app.isDisposed()) app.dispose()
}

async function waitForText(vt: VirtualTerminal, text: string, attempts = 20): Promise<void> {
  for (let index = 0; index < attempts; index += 1) {
    await vt.waitForRender()
    if (plainView(vt).includes(text)) return
  }
  assert.fail(`expected ${JSON.stringify(text)} after waiting:\n${plainView(vt)}`)
}

function commandHarness(
  app: TuiApp,
  port: TestTerminalPort,
  currentSessionId: () => string | undefined,
  notify: (text: string, kind?: 'info' | 'error') => void,
  companionRouter?: TerminalsCommandDeps['companionRouter'],
): TuiCommandSpec {
  let spec: TuiCommandSpec | undefined
  const runner = {
    terminal: port,
    get currentSessionId(): string | undefined {
      return currentSessionId()
    },
  } as TerminalsCommandDeps['runner']
  registerTerminalsCommand({
    app,
    runner,
    notify,
    ...(companionRouter === undefined ? {} : { companionRouter }),
    registerTuiCommand: (next) => {
      spec = next
    },
  })
  assert.ok(spec !== undefined, 'the command registered a spec')
  return spec
}

async function openOverlay(
  app: TuiApp,
  port: TestTerminalPort,
  notices: Array<{ readonly text: string; readonly kind: 'info' | 'error' | undefined }>,
  attachTerminal: TerminalsOverlayOpenOptions['attachTerminal'] =
    async () => ({ kind: 'fullscreen', outcome: { ok: true, value: { reason: 'detached' } } }),
  options: { readonly canSplitRight?: () => boolean } = {},
): Promise<void> {
  const result = app.openTerminalsOverlay({
    sessionId: 'session-1',
    port,
    attachTerminal,
    notify: (text, kind) => notices.push({ text, kind }),
    ...options,
  })
  assert.deepEqual(result, { kind: 'success' })
}

test('/terminals is local, sessionless, card-less-notice owned and refuses arguments before opening', async () => {
  assert.equal(SESSIONLESS_COMMANDS.has('terminals'), true)
  assert.equal(LOCAL_COMMANDS.has('terminals'), true)
  assert.equal(TSP_B2A_RESULT_NOTICE_COMMANDS.has('terminals'), true)
  assert.equal(TSP_SUPPORTED_TUI_BUILTINS.has('terminals'), false)
  assert.deepEqual(
    tspBuiltinAvailability({ kind: 'client-command', source: 'tui' }, 'terminals', {}, ''),
    { kind: 'unsupported' },
  )

  const { vt, app, labels, notices } = mount()
  const port = new TestTerminalPort()
  let activeSession: string | undefined
  const spec = commandHarness(
    app,
    port,
    () => activeSession,
    (text, kind) => notices.push({ text, kind }),
  )

  const refused = await spec.handler(invocation(' now'))
  assert.deepEqual(refused, { kind: 'error', text: '/terminals does not take arguments.' })
  assert.equal(port.watchCalls, 0)

  assert.deepEqual(await spec.handler(invocation('')), { kind: 'success' })
  assert.deepEqual(notices.at(-1), {
    text: 'No active session. Start or open a session before managing terminals.',
    kind: 'info',
  })
  assert.equal(port.watchCalls, 0)
  assert.equal(labels.includes('terminals watch'), false)

  activeSession = 'session-1'
  port.terminals = [terminalInfo()]
  assert.deepEqual(await spec.handler(invocation('')), { kind: 'success' })
  await waitForText(vt, 'Terminals')
  await waitForText(vt, 'Build')
  assert.equal(port.watchCalls, 1)
  assert.equal(labels.filter(label => label === 'terminals watch').length, 1)

  app.closeTerminalsOverlay()
  assert.equal(port.watchSignals[0]!.aborted, true, 'closing the overlay aborts the watch stream')
  await vi.waitFor(() => {
    assert.equal(port.watchClosed, 1)
  })

  assert.deepEqual(await spec.handler(invocation('')), { kind: 'success' })
  await waitForText(vt, 'Build')
  assert.equal(port.watchCalls, 2)
  vt.sendInput('q')
  await vi.waitFor(() => {
    assert.equal(port.watchSignals[1]!.aborted, true)
  })
  await vt.waitForRender()
  assert.equal(plainView(vt).includes('Terminals'), false, 'q closes the overlay')
})

test('hand back asks for inline confirmation and confirms with y', async () => {
  const port = new TestTerminalPort()
  const agentTerm = terminalInfo({ id: AGENT_ID, title: 'Agent term', origin: 'agent', control: 'user' })
  port.terminals = [agentTerm]
  port.handBackOutcomes = ['needs-confirmation', 'returned']
  const { vt, app, notices } = mount()
  await openOverlay(app, port, notices)
  await waitForText(vt, 'Agent term')
  assert.match(plainView(vt), /\[agent\] · \[user control\] · running/u)

  vt.sendInput('h')
  await vi.waitFor(() => {
    assert.equal(port.handBackCalls.length, 1)
  })
  assert.deepEqual(port.handBackCalls[0], { terminalId: AGENT_ID, confirmed: false })
  await waitForText(vt, 'Hand back "Agent term" to the Agent?')
  assert.match(plainView(vt), /y confirm/u)

  vt.sendInput('y')
  await vi.waitFor(() => {
    assert.equal(port.handBackCalls.length, 2)
  })
  assert.deepEqual(port.handBackCalls[1], { terminalId: AGENT_ID, confirmed: true })
  await vi.waitFor(() => {
    assert.ok(notices.some(notice => notice.text === 'Terminal returned to the Agent.'))
  })
  app.closeTerminalsOverlay()
})

test('x requires confirmation, n cancels it, and n creates a terminal from the first shell', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo()]
  const { vt, app, notices } = mount()
  await openOverlay(app, port, notices)
  await waitForText(vt, 'Build')

  vt.sendInput('x')
  await waitForText(vt, 'Close "Build"?')
  assert.equal(port.closeCalls.length, 0)
  vt.sendInput('n')
  await vt.waitForRender()
  assert.equal(plainView(vt).includes('Close "Build"?'), false)
  assert.equal(port.closeCalls.length, 0, 'n cancels the close confirmation')

  vt.sendInput('x')
  await waitForText(vt, 'Close "Build"?')
  vt.sendInput('y')
  await vi.waitFor(() => {
    assert.equal(port.closeCalls.length, 1)
  })
  assert.deepEqual(port.closeCalls, [TERM_ID])
  await vi.waitFor(() => {
    assert.ok(notices.some(notice => notice.text === 'Terminal closed.'))
  })

  vt.sendInput('n')
  await vi.waitFor(() => {
    assert.equal(port.createCalls.length, 1)
  })
  assert.equal(port.createCalls[0]!.shellPath, '/bin/zsh')
  assert.equal(port.createCalls[0]!.cols, 80)
  assert.equal(port.createCalls[0]!.rows, 24)
  assert.equal(typeof port.createCalls[0]!.id, 'string')
  assert.equal(port.environmentCalls, 1)
  await vt.waitForRender()

  port.availableShells = []
  port.maxCols = 40
  port.maxRows = 10
  vt.sendInput('n')
  await vi.waitFor(() => {
    assert.equal(port.createCalls.length, 2)
  })
  assert.equal('shellPath' in port.createCalls[1]!, false, 'an empty shell list omits shellPath')
  assert.equal(port.createCalls[1]!.cols, 40, 'create clamps to the Host maxCols')
  assert.equal(port.createCalls[1]!.rows, 10, 'create clamps to the Host maxRows')
  assert.notEqual(port.createCalls[1]!.id, port.createCalls[0]!.id)
  app.closeTerminalsOverlay()
})

test('the action bar compacts and drops hints and keeps a clickable Esc at 64 and 44 columns', async () => {
  for (const [columns, rows] of [[64, 24], [44, 20]] as const) {
    const port = new TestTerminalPort()
    port.terminals = [terminalInfo({
      id: AGENT_ID,
      title: 'Agent term',
      origin: 'agent',
      control: 'user',
      state: 'running',
    })]
    const { vt, app, notices } = mount({ columns, rows, fullscreen: true })
    try {
      await openOverlay(app, port, notices)
      await waitForText(vt, 'Terminals')
      await vt.waitForRender()
      const view = plainView(vt)
      assert.match(view, /Esc close/u)
      assert.match(view, columns === 64 ? /Enter attach/u : /Enter\b/u, `${columns} cols keeps the attach hint`)
      assert.match(view, columns === 64 ? /h hand back/u : /h hand/u, `${columns} cols fits the hand-back hint`)
      assert.equal(view.includes('Enter attach'), columns === 64, 'the attach hint compacts only when needed')
      for (const line of plainLines(vt)) assert.ok(visibleWidth(line) <= columns)
      const cell = findCell(vt, 'Esc close')
      assert.ok(cell !== undefined, `Esc close must be painted at ${columns} columns`)
      pressAt(vt, cell.row, cell.col)
      releaseAt(vt, cell.row, cell.col)
      await vt.waitForRender()
      await vi.waitFor(() => {
        assert.equal(port.watchSignals.at(-1)!.aborted, true)
      })
      assert.equal(plainView(vt).includes('Terminals'), false)
    } finally {
      startedApps.delete(app)
      app.dispose()
    }
  }
})

test('attach closes the overlay, hints hand back after agent takeover, and an attach error restores the TUI surface', async () => {
  const port = new TestTerminalPort()
  const agentTerm = terminalInfo({ id: AGENT_ID, title: 'Agent term', origin: 'agent', control: 'user' })
  port.terminals = [agentTerm]
  const { vt, app, notices } = mount()
  let attachCalls = 0
  let attachedId: WebTerminalId | undefined
  await openOverlay(app, port, notices, async (id) => {
    attachCalls += 1
    attachedId = id
    return {
      kind: 'fullscreen',
      outcome: { ok: true, value: { reason: 'detached', info: agentTerm } },
    }
  })
  await waitForText(vt, 'Agent term')
  const firstWatch = port.watchSignals[0]!
  vt.sendInput('\r')
  await vi.waitFor(() => {
    assert.equal(attachCalls, 1)
  })
  assert.equal(attachedId, AGENT_ID)
  assert.equal(firstWatch.aborted, true, 'attach closes the overlay before taking the terminal')
  await vi.waitFor(() => {
    assert.ok(notices.some(notice =>
      notice.kind === 'info' && /Run \/terminals to hand control back to the Agent/u.test(notice.text)))
  })
  await vt.waitForRender()
  assert.equal(plainView(vt).includes('Agent term'), false)

  const gate = deferred<never>()
  await openOverlay(app, port, notices, async () => ({
    kind: 'fullscreen',
    outcome: await app.runExclusiveTerminal(() => gate.promise),
  }))
  await waitForText(vt, 'Agent term')
  vt.sendInput('\r')
  await vi.waitFor(() => {
    assert.equal(port.watchSignals.length, 2)
    assert.equal(port.watchSignals[1]!.aborted, true)
  })
  gate.reject(new Error('attach boom'))
  await vi.waitFor(() => {
    assert.ok(notices.some(notice =>
      notice.kind === 'error' && notice.text.includes('Terminal attach failed: attach boom')))
  })
  await vt.waitForRender()
  vt.sendInput('z')
  assert.equal(app.getDraft(), 'z', 'a failed attach releases the exclusive terminal and resumes input')
})

test('runExclusiveTerminal and $EDITOR are mutually exclusive and preserve the draft round-trip', async () => {
  const gate = deferred<string>()
  let opens = 0
  let titleRestores = 0
  const { vt, app } = mount({
    openExternalEditor: () => {
      opens += 1
      return gate.promise
    },
    restoreTerminalTitle: () => { titleRestores += 1 },
  })
  app.setDraft('hello')
  const focusWritesBefore = vt.writes.filter(write => write.includes('\x1b[?1004h')).length
  const editing = app.launchExternalEditor()
  await vi.waitFor(() => {
    assert.equal(opens, 1)
  })

  const rejected = await app.runExclusiveTerminal(async () => 'attached')
  assert.deepEqual(rejected, { ok: false }, 'attach is refused while $EDITOR owns the terminal')
  await app.launchExternalEditor()
  assert.equal(opens, 1, 'a second $EDITOR launch is refused while one is in flight')

  gate.resolve('hello edited')
  await editing
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'hello edited')
  assert.equal(titleRestores, 1, 'the surface title is restored after the editor handoff')
  assert.ok(vt.writes.filter(write => write.includes('\x1b[?1004h')).length > focusWritesBefore,
    'focus reporting is re-asserted after the exclusive terminal returns')

  const hold = deferred<void>()
  let entered = false
  const attaching = app.runExclusiveTerminal(async () => {
    entered = true
    await hold.promise
    return 'attached'
  })
  await vi.waitFor(() => {
    assert.equal(entered, true)
  })
  await app.launchExternalEditor()
  assert.equal(opens, 1, '$EDITOR is refused while a terminal attach owns the terminal')
  hold.resolve()
  assert.deepEqual(await attaching, { ok: true, value: 'attached' })
  await vt.waitForRender()
  assert.equal(titleRestores, 2, 'the surface title is restored after an attach handoff')
  app.setDraft('')
  vt.sendInput('ok')
  assert.equal(app.getDraft(), 'ok', 'the surface is live again after the exclusive terminal returns')
})

test('/terminals uses the wide 88-column frame, rules, two-line rows with elided cwd and empty guidance', async () => {
  const port = new TestTerminalPort()
  const { vt, app, notices } = mount({ columns: 120, rows: 32, fullscreen: true })
  try {
    await openOverlay(app, port, notices)
    await waitForText(vt, 'No terminals in this session.')
    await vt.waitForRender()
    let lines = plainLines(vt)
    const top = lines.find(line => line.includes('╭'))
    assert.ok(top !== undefined)
    const topBox = top.slice(top.indexOf('╭')).trimEnd()
    assert.equal(visibleWidth(topBox), 88, 'the wide overlay frame uses the D10 88-column tier')
    const emptyView = lines.join('\n')
    assert.match(emptyView, /\bn\b[^\n]*(?:create|new)/iu, 'the empty state explains creating a terminal')
    assert.match(emptyView, /Ctrl\+\]/u, 'the empty state mentions detaching from an attached terminal')
    assert.ok(lines.filter(line => /^\s*│ ─+ │\s*$/u.test(line)).length >= 2)

    port.publish([
      terminalInfo({
        title: 'Build log', shell: { path: '/bin/zsh', args: [], name: 'zsh' },
        cwd: '/Users/xmoon/project/dsh-pi-tui/.agents/worktrees/feat/dsh-030-phase3b-pr3b-terminal-ux', cols: 80, rows: 24,
      }),
      terminalInfo({
        id: AGENT_ID, title: 'Agent term', shell: { path: '/bin/bash', args: [], name: 'bash' },
        cwd: '/Users/xmoon/project/dsh-pi-tui/examples/very-long-terminal-project',
        cols: 100, rows: 24, state: 'exited', exitCode: 7, origin: 'agent', control: 'user',
      }),
    ])
    await waitForText(vt, 'Agent term')
    await vt.waitForRender()
    lines = plainLines(vt)
    assert.match(lines.join('\n'), /2 terminals/u)
    const firstMain = lines.find(line => line.includes('Build log'))
    assert.ok(firstMain !== undefined)
    assert.match(firstMain, /│ > Build log\s+.*running/u)
    assert.equal(firstMain.includes('[agent]'), false)
    const firstDetail = lines.find(line => line.includes('zsh ·'))
    assert.ok(firstDetail !== undefined)
    assert.ok(firstDetail.includes('/Users/…/dsh-030-phase3b-pr3b-terminal-ux') && firstDetail.includes('80×24'))
    const secondMain = lines.find(line => line.includes('Agent term'))
    assert.ok(secondMain !== undefined)
    assert.match(secondMain, /\[agent\] · \[user control\] · exited \(7\)/u)
    assert.equal(secondMain.includes('[user]'), false, 'ordinary user terminals carry no [user] chip')
    assert.equal(secondMain.includes('> Agent term'), false)
    const secondDetail = lines.find(line => line.includes('bash ·'))
    assert.ok(secondDetail !== undefined)
    assert.ok(secondDetail.includes('/Users/…/very-long-terminal-project') && secondDetail.includes('100×24'))

    vt.resize(44, 20)
    await vt.waitForRender()
    const narrowDetail = plainLines(vt).find(line => line.includes('zsh ·'))
    assert.ok(narrowDetail !== undefined)
    const narrowContent = narrowDetail.slice(narrowDetail.indexOf('│ ') + 2, narrowDetail.lastIndexOf(' │'))
    assert.ok(narrowContent.includes('zsh') && narrowContent.includes('/Users/…/') && narrowContent.includes('80×24'))
    assert.ok(visibleWidth(narrowContent) <= 40)
  } finally {
    disposeMount(app)
  }
})

test('the action bar paints muted hints, compacts on tight rows and keeps spans/fallback Esc clickable', async () => {
  const port = new TestTerminalPort()
  port.terminals = [
    terminalInfo({ title: 'Build' }),
    terminalInfo({ id: AGENT_ID, title: 'Beta' }),
  ]
  const { overlay, closed } = directOverlay(port)
  try {
    overlay.setMaxRows(10)
    await vi.waitFor(() => assert.ok(plainOverlay(overlay.render(84)).includes('Beta')))
    let rows = overlay.render(84)
    const footerRaw = rows.at(-1)!
    const footerPlain = stripTerminalSequences(footerRaw)
    assert.ok(footerPlain.trimEnd().endsWith('Esc close') && visibleWidth(footerPlain) <= 84)
    for (const hint of ['↑↓ move', 'Enter attach', 'n new', 'x close', 'Esc close']) assert.ok(footerRaw.includes(color.textMuted(hint)))
    assert.equal(footerRaw.includes(color.primary('Esc close')), false, 'Esc close never takes the primary ink')

    const move = directCell(rows, '↑↓ move')!
    overlay.handleMouse(directMouse('press', move.col, move.row, 84, rows.length))
    overlay.handleMouse(directMouse('click', move.col, move.row, 84, rows.length))
    assert.match(plainOverlay(overlay.render(84)), /> Build/u, 'the move hint is non-clickable')

    overlay.handleMouse(directMouse('wheel', 0, 0, 84, rows.length, { wheelDelta: 1 }))
    assert.match(plainOverlay(overlay.render(84)), /> Beta/u)
    overlay.handleMouse(directMouse('wheel', 0, 0, 84, rows.length, { wheelDelta: -1 }))
    assert.match(plainOverlay(overlay.render(84)), /> Build/u)

    const compact40 = stripTerminalSequences(overlay.render(40).at(-1)!)
    assert.ok(compact40.trimEnd().endsWith('Esc close') && visibleWidth(compact40) <= 40)
    for (const hint of ['Enter', 'n new', 'x close']) assert.ok(compact40.includes(hint))
    assert.equal(compact40.includes('Enter attach') || compact40.includes('↑↓ move'), false)
    const compact30 = stripTerminalSequences(overlay.render(30).at(-1)!)
    assert.ok(compact30.trimEnd().endsWith('Esc close') && visibleWidth(compact30) <= 30)
    for (const hint of ['Enter', 'n new']) assert.ok(compact30.includes(hint))
    assert.equal(compact30.includes('x close'), false)

    rows = overlay.render(84)
    let closeCell = directCell(rows, 'x close')!
    const noPrompt = (): void => { assert.equal(plainOverlay(overlay.render(84)).includes('y confirm'), false) }
    overlay.handleMouse(directMouse('press', closeCell.col, closeCell.row, 84, rows.length))
    overlay.setMaxRows(9)
    overlay.render(84)
    overlay.handleMouse(directMouse('click', closeCell.col, closeCell.row, 84, rows.length))
    noPrompt()

    overlay.setMaxRows(10)
    rows = overlay.render(84)
    closeCell = directCell(rows, 'x close')!
    overlay.handleMouse(directMouse('press', closeCell.col, closeCell.row, 84, rows.length))
    overlay.handleMouse(directMouse('drag', closeCell.col, closeCell.row, 84, rows.length))
    overlay.handleMouse(directMouse('click', closeCell.col, closeCell.row, 84, rows.length))
    noPrompt()

    overlay.handleMouse(directMouse('press', closeCell.col, closeCell.row, 84, rows.length, { button: 'right' }))
    overlay.handleMouse(directMouse('click', closeCell.col, closeCell.row, 84, rows.length))
    noPrompt()

    overlay.handleMouse(directMouse('press', closeCell.col, closeCell.row, 84, rows.length))
    overlay.handleMouse(directMouse('click', closeCell.col, closeCell.row, 85, rows.length))
    noPrompt()

    overlay.handleMouse(directMouse('press', closeCell.col, closeCell.row, 84, rows.length))
    overlay.handleMouse(directMouse('click', closeCell.col, closeCell.row, 84, rows.length))
    assert.ok(plainOverlay(overlay.render(84)).includes('y confirm'))

    overlay.handleInput('n')
    const truncated = overlay.render(8)
    assert.ok(visibleWidth(truncated.at(-1)!) <= 8)
    const lastRow = truncated.length - 1
    overlay.handleMouse(directMouse('press', 0, lastRow, 8, truncated.length))
    overlay.handleMouse(directMouse('click', 0, lastRow, 8, truncated.length))
    assert.equal(closed(), 1, 'the truncated action bar falls back to a whole-row clickable Esc')
  } finally { overlay.dispose() }
})

test('inline confirmation paints warning, primary and muted roles and degrades to one or zero prompt rows', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo({ title: 'Build' })]
  const { overlay } = directOverlay(port)
  try {
    overlay.setMaxRows(10)
    await vi.waitFor(() => assert.ok(plainOverlay(overlay.render(84)).includes('Build')))
    overlay.handleInput('x')
    let rows = overlay.render(84)
    const prompt = rows.at(-2)!
    let action = rows.at(-1)!
    let promptPlain = stripTerminalSequences(prompt)
    let actionPlain = stripTerminalSequences(action)
    assert.ok(promptPlain.includes('Close') && promptPlain.includes('Build') && promptPlain.includes('Terminates'))
    for (const label of ['y confirm', 'n cancel', 'Esc cancel']) assert.ok(actionPlain.includes(label))
    assert.ok(prompt.includes(roleStart(color.warning)) && prompt.includes(roleStart(color.textStrong)) && prompt.includes(roleStart(color.textDim)))
    assert.ok(action.includes(color.primary('y confirm')) && action.includes(color.textMuted('n cancel')) && action.includes(color.textMuted('Esc cancel')))
    assert.equal(action.includes(color.primary('Esc cancel')), false)

    overlay.setMaxRows(3)
    rows = overlay.render(84)
    assert.equal(rows.length, 3)
    action = rows.at(-1)!
    actionPlain = stripTerminalSequences(action)
    for (const text of ['Close', 'Build', 'Terminates', 'y confirm', 'n cancel', 'Esc cancel']) assert.ok(actionPlain.includes(text))
    assert.ok(action.includes(roleStart(color.warning)) && action.includes(color.primary('y confirm')) && action.includes(color.textMuted('Esc cancel')) && !action.includes(color.primary('Esc cancel')))

    rows = overlay.render(30)
    action = rows.at(-1)!
    actionPlain = stripTerminalSequences(action)
    assert.ok(actionPlain.includes('y confirm') && actionPlain.includes('Esc cancel') && visibleWidth(actionPlain) <= 30)
    assert.ok(action.includes(color.primary('y confirm')) && action.includes(color.textMuted('Esc cancel')) && !action.includes(color.primary('Esc cancel')))

    overlay.setMaxRows(1)
    rows = overlay.render(40)
    assert.equal(rows.length, 1)
    action = rows[0]!
    actionPlain = stripTerminalSequences(action)
    for (const text of ['y confirm', 'n cancel', 'Esc cancel']) assert.ok(actionPlain.includes(text))
    assert.ok(visibleWidth(actionPlain) <= 40 && action.includes(color.primary('y confirm')) && action.includes(color.textMuted('Esc cancel')) && !action.includes(color.primary('Esc cancel')))
  } finally { overlay.dispose() }
})

test('close and hand-back prompts omit the running explanation when not applicable and preserve narrow titles', async () => {
  const exitedPort = new TestTerminalPort()
  exitedPort.terminals = [terminalInfo({ state: 'exited', exitCode: 2, title: 'Old' })]
  const exited = directOverlay(exitedPort)
  try {
    exited.overlay.setMaxRows(10)
    await vi.waitFor(() => assert.ok(plainOverlay(exited.overlay.render(84)).includes('Old')))
    exited.overlay.handleInput('x')
    const rows = exited.overlay.render(84)
    const exitedPrompt = rows.at(-2)!
    const exitedPromptPlain = stripTerminalSequences(exitedPrompt)
    assert.ok(exitedPromptPlain.includes('Close') && exitedPromptPlain.includes('Old'))
    assert.equal(exitedPromptPlain.includes('Terminates'), false,
      'exited terminals omit the running-process note')
    assert.ok(exitedPrompt.includes(roleStart(color.warning)) && exitedPrompt.includes(roleStart(color.textStrong)))
    assert.ok(rows.at(-1)!.includes(color.primary('y confirm')))
  } finally { exited.overlay.dispose() }

  const agentPort = new TestTerminalPort()
  agentPort.terminals = [terminalInfo({ id: AGENT_ID, title: 'Agent term', origin: 'agent', control: 'user' })]
  agentPort.handBackOutcomes = ['needs-confirmation', 'returned']
  const agent = directOverlay(agentPort)
  try {
    agent.overlay.setMaxRows(10)
    await vi.waitFor(() => assert.ok(plainOverlay(agent.overlay.render(84)).includes('Agent term')))
    agent.overlay.handleInput('h')
    await vi.waitFor(() => assert.ok(plainOverlay(agent.overlay.render(84)).includes('y confirm')))
    const agentRows = agent.overlay.render(84)
    const agentPrompt = agentRows.at(-2)!
    const agentPromptPlain = stripTerminalSequences(agentPrompt)
    const agentAction = agentRows.at(-1)!
    assert.ok(agentPromptPlain.includes('Hand back') && agentPromptPlain.includes('Agent term'))
    assert.ok(agentPrompt.includes(roleStart(color.textStrong)))
    assert.ok(agentAction.includes(color.primary('y confirm')) && agentAction.includes(color.textMuted('Esc cancel')))
  } finally { agent.overlay.dispose() }

  const narrowPort = new TestTerminalPort()
  narrowPort.terminals = [terminalInfo({ title: 'A very long terminal title that exceeds narrow width' })]
  const narrow = directOverlay(narrowPort)
  try {
    narrow.overlay.setMaxRows(10)
    await vi.waitFor(() => assert.ok(plainOverlay(narrow.overlay.render(84)).includes('A very long terminal')))
    narrow.overlay.handleInput('x')
    const mediumPrompt = stripTerminalSequences(narrow.overlay.render(50).at(-2)!)
    assert.ok(mediumPrompt.includes('Close') && mediumPrompt.includes('…') && mediumPrompt.includes('Terminates')
      && visibleWidth(mediumPrompt) <= 50)
    const basePrompt = stripTerminalSequences(narrow.overlay.render(40).at(-2)!)
    assert.ok(basePrompt.includes('Close') && basePrompt.includes('…') && !basePrompt.includes('Terminates')
      && visibleWidth(basePrompt) <= 40)
  } finally { narrow.overlay.dispose() }
})

test('vertical layout drops rules and secondary chrome while preserving header, body and Esc', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo({ title: 'Build' })]
  const { overlay, closed } = directOverlay(port)
  try {
    overlay.setMaxRows(10)
    await vi.waitFor(() => assert.ok(plainOverlay(overlay.render(84)).includes('Build')))
    const rule = '─'.repeat(84)
    const layoutAt = (maxRows: number, width = 84) => {
      overlay.setMaxRows(maxRows)
      const rendered = overlay.render(width)
      return { rows: rendered, plain: rendered.map(line => stripTerminalSequences(line)) }
    }
    overlay.handleInput('x')
    let shot = layoutAt(6)
    assert.equal(shot.rows.length, 6)
    assert.equal(shot.plain.filter(line => line === rule).length, 2)

    shot = layoutAt(5)
    assert.equal(shot.rows.length, 5)
    assert.ok(!shot.plain.includes(rule) && shot.plain.at(-2)!.includes('Close'))

    overlay.handleInput('n')
    shot = layoutAt(4)
    assert.equal(shot.rows.length, 4, 'compact regular layout keeps header, two body rows and action bar')
    assert.ok(!shot.plain.includes(rule) && shot.plain.at(-1)!.includes('Esc close'))

    shot = layoutAt(5)
    assert.equal(shot.rows.length, 5)
    assert.ok(shot.plain.filter(line => line === rule).length === 2 && shot.plain.at(-1)!.includes('Esc close'))

    shot = layoutAt(1, 40)
    assert.equal(shot.rows.length, 1)
    assert.ok(stripTerminalSequences(shot.rows[0]!).includes('Esc close'))
    directClick(overlay, 40, 'Esc close')
    assert.equal(closed(), 1)
  } finally {
    overlay.dispose()
  }
})

test('pointer clicks on Enter attach and n new share attach ownership and select created terminals', async () => {
  {
    const port = new TestTerminalPort()
    port.terminals = [terminalInfo({ title: 'Build' })]
    const { vt, app, notices } = mount({ columns: 100, rows: 30, fullscreen: true })
    try {
      let attachCalls = 0
      let attachedId: WebTerminalId | undefined
      await openOverlay(app, port, notices, async (id) => {
        attachCalls += 1
        attachedId = id
        return {
          kind: 'fullscreen',
          outcome: { ok: true, value: { reason: 'detached', info: port.terminals[0]! } },
        }
      })
      await waitForText(vt, 'Enter attach')
      await clickViewportText(vt, 'Enter attach')
      await vi.waitFor(() => assert.equal(attachCalls, 1))
      assert.equal(attachedId, TERM_ID)
      await vi.waitFor(() => assert.equal(port.watchSignals[0]!.aborted, true))
    } finally {
      disposeMount(app)
    }
  }

  {
    const port = new TestTerminalPort()
    const { vt, app, notices } = mount({ columns: 100, rows: 30, fullscreen: true })
    try {
      let attachCalls = 0
      await openOverlay(app, port, notices, async () => {
        attachCalls += 1
        return { kind: 'fullscreen', outcome: { ok: false } }
      })
      await waitForText(vt, 'No terminals in this session.')
      await clickViewportText(vt, 'n new')
      await vi.waitFor(() => {
        assert.equal(port.createCalls.length, 1)
        assert.match(plainView(vt), /│ > New terminal/u)
      })
      assert.equal(attachCalls, 0)
      assert.ok(!port.watchSignals.at(-1)!.aborted && port.watchClosed === 0)

      await clickViewportText(vt, 'n new')
      await vi.waitFor(() => {
        assert.equal(port.createCalls.length, 2)
        const rows = plainView(vt).split('\n').filter(line => line.includes('New terminal') && line.includes('running'))
        assert.deepEqual(rows.map(line => line.includes('> New terminal')), [false, true])
      })
      assert.equal(attachCalls, 0)
      assert.ok(!port.watchSignals.at(-1)!.aborted && port.watchClosed === 0)
    } finally {
      disposeMount(app)
    }
  }
})

test('pointer clicks on the hand-back and close action spans share confirmation entries', async () => {
  {
    const port = new TestTerminalPort()
    port.terminals = [terminalInfo({ id: AGENT_ID, title: 'Agent term', origin: 'agent', control: 'user' })]
    port.handBackOutcomes = ['needs-confirmation', 'needs-confirmation', 'returned']
    const { vt, app, notices } = mount({ columns: 100, rows: 30, fullscreen: true })
    try {
      await openOverlay(app, port, notices)
      await waitForText(vt, 'h hand back')
      await clickViewportText(vt, 'h hand back')
      await vi.waitFor(() => {
        assert.equal(port.handBackCalls.length, 1)
      })
      assert.deepEqual(port.handBackCalls[0], { terminalId: AGENT_ID, confirmed: false })
      await waitForText(vt, 'Hand back "Agent term" to the Agent?')
      await clickViewportText(vt, 'n cancel')
      await vt.waitForRender()
      assert.equal(plainView(vt).includes('y confirm'), false)
      assert.equal(port.handBackCalls.length, 1)

      await clickViewportText(vt, 'h hand back')
      await vi.waitFor(() => {
        assert.equal(port.handBackCalls.length, 2)
      })
      assert.deepEqual(port.handBackCalls[1], { terminalId: AGENT_ID, confirmed: false })
      await waitForText(vt, 'y confirm')
      await clickViewportText(vt, 'y confirm')
      await vi.waitFor(() => {
        assert.equal(port.handBackCalls.length, 3)
      })
      assert.deepEqual(port.handBackCalls[2], { terminalId: AGENT_ID, confirmed: true })
      await vi.waitFor(() => {
        assert.ok(notices.some(notice => notice.text === 'Terminal returned to the Agent.'))
      })
    } finally {
      disposeMount(app)
    }
  }

  {
    const port = new TestTerminalPort()
    port.terminals = [terminalInfo({ title: 'Build' })]
    const { vt, app, notices } = mount({ columns: 100, rows: 30, fullscreen: true })
    try {
      await openOverlay(app, port, notices)
      await waitForText(vt, 'x close')
      await clickViewportText(vt, 'x close')
      await waitForText(vt, 'Close "Build"?')
      await clickViewportText(vt, 'Esc cancel')
      await vt.waitForRender()
      assert.equal(plainView(vt).includes('Close "Build"?'), false)
      assert.equal(port.closeCalls.length, 0)

      await clickViewportText(vt, 'x close')
      await waitForText(vt, 'y confirm')
      await clickViewportText(vt, 'y confirm')
      await vi.waitFor(() => {
        assert.deepEqual(port.closeCalls, [TERM_ID])
      })
      await vi.waitFor(() => {
        assert.ok(notices.some(notice => notice.text === 'Terminal closed.'))
      })
    } finally {
      disposeMount(app)
    }
  }
})

test('pointer clicks hit both terminal rows, select on first click and attach on the selected running row', async () => {
  const port = new TestTerminalPort()
  port.terminals = [
    terminalInfo({ title: 'Build', shell: { path: '/bin/zsh', args: [], name: 'zsh' }, cwd: '/first' }),
    terminalInfo({ id: AGENT_ID, title: 'Beta', shell: { path: '/bin/bash', args: [], name: 'bash' }, cwd: '/second' }),
  ]
  const { vt, app, notices } = mount({ columns: 100, rows: 30, fullscreen: true })
  try {
    let attachCalls = 0
    let attachedId: WebTerminalId | undefined
    await openOverlay(app, port, notices, async (id) => {
      attachCalls += 1
      attachedId = id
      return {
        kind: 'fullscreen',
        outcome: { ok: true, value: { reason: 'detached', info: port.terminals[1]! } },
      }
    })
    await waitForText(vt, '/second')
    await vt.waitForRender()
    assert.match(plainView(vt), /> Build/u)
    await clickViewportText(vt, 'Beta')
    await waitForText(vt, '> Beta')
    assert.equal(attachCalls, 0, 'clicking an unselected row only selects it')
    await clickViewportText(vt, '/second')
    await vi.waitFor(() => {
      assert.equal(attachCalls, 1)
    })
    assert.equal(attachedId, AGENT_ID)
    await vi.waitFor(() => {
      assert.equal(port.watchSignals[0]!.aborted, true)
    })
  } finally {
    disposeMount(app)
  }
})

test('a split-capable terminals overlay advertises open right and fullscreen and routes both through the same attach admission', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo({ title: 'Build', cwd: '/workspace' })]
  const { vt, app, notices } = mount({ columns: 100, rows: 30, fullscreen: true })
  try {
    const calls: Array<{ readonly id: WebTerminalId; readonly options: unknown }> = []
    const attach = async (
      id: WebTerminalId,
      options?: {
        readonly forceFullscreen?: boolean
        readonly title?: string
        readonly cwd?: string
      },
    ) => {
      calls.push({ id, options })
      return {
        kind: 'pane' as const,
        result: { kind: 'opened-pane' as const, host: 'tmux', paneId: '%1' },
      }
    }
    await openOverlay(app, port, notices, attach, { canSplitRight: () => true })
    await waitForText(vt, 'Enter open right')
    await waitForText(vt, `${TERMINAL_OPEN_FULLSCREEN_LABEL} fullscreen`)
    assert.equal(plainView(vt).includes('Enter attach'), false)

    await clickViewportText(vt, 'Enter open right')
    await vi.waitFor(() => assert.equal(calls.length, 1))
    assert.deepEqual(calls[0], {
      id: TERM_ID,
      options: { title: 'Build', cwd: '/workspace' },
    })
    await vi.waitFor(() => assert.equal(port.watchSignals[0]!.aborted, true))
    assert.equal(notices.some(notice => /Detached from terminal|busy or disposed/u.test(notice.text)), false,
      'a pane result must not emit the fullscreen attach notice')

    await openOverlay(app, port, notices, attach, { canSplitRight: () => true })
    await waitForText(vt, `${TERMINAL_OPEN_FULLSCREEN_LABEL} fullscreen`)
    await clickViewportText(vt, `${TERMINAL_OPEN_FULLSCREEN_LABEL} fullscreen`)
    await vi.waitFor(() => assert.equal(calls.length, 2))
    assert.deepEqual(calls[1], {
      id: TERM_ID,
      options: { forceFullscreen: true, title: 'Build', cwd: '/workspace' },
    })

    await openOverlay(app, port, notices, attach, { canSplitRight: () => true })
    await waitForText(vt, `${TERMINAL_OPEN_FULLSCREEN_LABEL} fullscreen`)
    vt.sendInput('F')
    await vi.waitFor(() => assert.equal(calls.length, 3))
    assert.deepEqual(calls[2], {
      id: TERM_ID,
      options: { forceFullscreen: true, title: 'Build', cwd: '/workspace' },
    })
  } finally {
    disposeMount(app)
  }
})

test('the /terminals command routes a split-capable terminal through companionRouter with forceFullscreen and title/cwd', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo({ title: 'Build', cwd: '/workspace' })]
  const { vt, app } = mount({ columns: 100, rows: 30, fullscreen: true })
  let activeSession: string | undefined = 'session-1'
  const calls: Array<{
    readonly spec: Parameters<NonNullable<TerminalsCommandDeps['companionRouter']>['open']>[0]
    readonly options: Parameters<NonNullable<TerminalsCommandDeps['companionRouter']>['open']>[1]
  }> = []
  const router: NonNullable<TerminalsCommandDeps['companionRouter']> = {
    canSplitRight: () => true,
    open: async (spec, options) => {
      calls.push({ spec, options })
      return {
        kind: 'opened-pane' as const,
        host: 'tmux',
        paneId: '%1',
      }
    },
  }
  const spec = commandHarness(app, port, () => activeSession, () => {}, router)
  try {
    assert.deepEqual(await spec.handler(invocation('')), { kind: 'success' })
    await waitForText(vt, 'Enter open right')
    await clickViewportText(vt, 'Enter open right')
    await vi.waitFor(() => assert.equal(calls.length, 1))
    assert.equal(calls[0]!.spec.targetKey, 'terminal:session-1:term-1')
    assert.equal(calls[0]!.spec.slotClass, 'interactive')
    assert.equal(calls[0]!.spec.title, 'Build')
    assert.equal(calls[0]!.spec.cwd, '/workspace')
    assert.deepEqual(calls[0]!.spec.payload, { kind: 'terminal', sessionId: 'session-1', terminalId: TERM_ID })
    assert.equal(calls[0]!.options?.forceFullscreen, undefined)

    assert.deepEqual(await spec.handler(invocation('')), { kind: 'success' })
    await waitForText(vt, `${TERMINAL_OPEN_FULLSCREEN_LABEL} fullscreen`)
    vt.sendInput('F')
    await vi.waitFor(() => assert.equal(calls.length, 2))
    assert.equal(calls[1]!.options?.forceFullscreen, true)
    assert.equal(calls[1]!.spec.targetKey, 'terminal:session-1:term-1')
  } finally {
    disposeMount(app)
  }
  activeSession = undefined
})

test('the /terminals async fullscreen fallback skips attach when the active session changed in flight', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo({ title: 'Build', cwd: '/workspace' })]
  const { vt, app } = mount({ columns: 100, rows: 30, fullscreen: true })
  let activeSession: string | undefined = 'session-1'
  let opens = 0
  let fallbackFinished!: () => void
  const finished = new Promise<void>(resolve => { fallbackFinished = resolve })
  const notices: Array<{ readonly text: string; readonly kind: 'info' | 'error' | undefined }> = []
  const router: NonNullable<TerminalsCommandDeps['companionRouter']> = {
    canSplitRight: () => true,
    open: async (spec) => {
      opens += 1
      activeSession = 'session-2'
      await spec.openFullscreen()
      fallbackFinished()
      return { kind: 'opened-fullscreen' as const, reason: 'split-failed' as const }
    },
  }
  const exclusive = vi.spyOn(app, 'runExclusiveTerminal')
  const spec = commandHarness(app, port, () => activeSession, (text, kind) => {
    notices.push({ text, kind })
  }, router)
  try {
    assert.deepEqual(await spec.handler(invocation('')), { kind: 'success' })
    await waitForText(vt, 'Enter open right')
    await clickViewportText(vt, 'Enter open right')
    await finished
    await vi.waitFor(() => assert.equal(opens, 1))
    assert.equal(exclusive.mock.calls.length, 0, 'the stale session fallback must not attach its terminal')
    assert.equal(notices.length, 0, 'the fenced fallback emits no stale terminal notice')
  } finally {
    disposeMount(app)
  }
  activeSession = undefined
})
