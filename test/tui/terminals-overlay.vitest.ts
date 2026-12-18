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
import { TerminalsOverlay } from '../../src/tui/components/terminals-overlay.ts'
import { color } from '../../src/tui/theme/runtime.ts'
import { ACTION_BAR_SEPARATOR } from '../../src/tui/presentation/action-bar.ts'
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

function directOverlay(port: TestTerminalPort): { readonly overlay: TerminalsOverlay; readonly closed: () => number } {
  let closeCalls = 0
  const overlay = new TerminalsOverlay({
    sessionId: 'session-1',
    port,
    attachTerminal: async () => ({ ok: false }),
    notify: () => {},
    close: () => { closeCalls += 1 },
    requestRender: () => {},
    runOwned: (label, task, settle) => runOwned(label, task, { ...settle, diag }),
  })
  return { overlay, closed: () => closeCalls }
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
  attachTerminal: (id: WebTerminalId) => Promise<
    | { readonly ok: true; readonly value: TerminalAttachResult }
    | { readonly ok: false }
  > = async () => ({ ok: true, value: { reason: 'detached' } }),
): Promise<void> {
  const result = app.openTerminalsOverlay({
    sessionId: 'session-1',
    port,
    attachTerminal,
    notify: (text, kind) => notices.push({ text, kind }),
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

test('a one-row overlay footer keeps a clickable Esc instead of dropping every hint', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo({
    id: AGENT_ID,
    title: 'Agent term',
    origin: 'agent',
    control: 'user',
    state: 'running',
  })]
  let closed = 0
  const overlay = new TerminalsOverlay({
    sessionId: 'session-1',
    port,
    attachTerminal: async () => ({ ok: false }),
    notify: () => {},
    close: () => { closed += 1 },
    requestRender: () => {},
    runOwned: (label, task, settle) => runOwned(label, task, { ...settle, diag }),
  })
  try {
    overlay.setMaxRows(3)
    await vi.waitFor(() => {
      assert.ok(stripTerminalSequences(overlay.render(40).join('\n')).includes('[agent]'))
    })
    overlay.setMaxRows(1)
    const rows = overlay.render(40)
    const plain = rows.map(line => stripTerminalSequences(line)).join('\n')
    assert.match(plain, /Esc close/u)
    const row = rows.length - 1
    const col = visibleWidth(stripTerminalSequences(rows[row]!).slice(0, stripTerminalSequences(rows[row]!).indexOf('Esc close')))
    const event = (type: 'press' | 'click'): TuiMouseEvent => ({
      type,
      button: 'left',
      x: col,
      y: row,
      screenX: col,
      screenY: row,
      width: 40,
      height: rows.length,
      shift: false,
      alt: false,
      ctrl: false,
    })
    overlay.handleMouse(event('press'))
    overlay.handleMouse(event('click'))
    assert.equal(closed, 1)
  } finally {
    overlay.dispose()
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
      ok: true,
      value: { reason: 'detached', info: agentTerm },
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
  await openOverlay(app, port, notices, () => app.runExclusiveTerminal(() => gate.promise))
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
    assert.match(lines.join('\n'), /Press n to create one · Ctrl\+\] detaches once attached\./u)
    assert.ok(lines.filter(line => /^\s*│ ─+ │\s*$/u.test(line)).length >= 2,
      'header, body and action bar are separated by Role 15 rules')

    port.publish([
      terminalInfo({
        title: 'Build log',
        shell: { path: '/bin/zsh', args: [], name: 'zsh' },
        cwd: '/Users/xmoon/project/dsh-pi-tui/.agents/worktrees/feat/dsh-030-phase3b-pr3b-terminal-ux',
        cols: 80,
        rows: 23,
      }),
      terminalInfo({
        id: AGENT_ID,
        title: 'Agent term',
        shell: { path: '/bin/bash', args: [], name: 'bash' },
        cwd: '/Users/xmoon/project/dsh-pi-tui/examples/very-long-terminal-project',
        cols: 100,
        rows: 24,
        state: 'exited',
        exitCode: 7,
        origin: 'agent',
        control: 'user',
      }),
    ])
    await waitForText(vt, 'Agent term')
    await vt.waitForRender()
    lines = plainLines(vt)
    const view = lines.join('\n')
    assert.match(view, /2 terminals/u)
    const firstMain = lines.find(line => line.includes('Build log'))
    assert.ok(firstMain !== undefined)
    assert.match(firstMain, /│ > Build log\s+.*running/u)
    assert.equal(firstMain.includes('[agent]'), false)
    const firstDetail = lines.find(line => line.includes('zsh ·'))
    assert.ok(firstDetail !== undefined)
    assert.ok(firstDetail.includes('/Users/…/dsh-030-phase3b-pr3b-terminal-ux'))
    assert.ok(firstDetail.includes('80×23'))
    const secondMain = lines.find(line => line.includes('Agent term'))
    assert.ok(secondMain !== undefined)
    assert.match(secondMain, /\[agent\] · \[user control\] · exited \(7\)/u)
    assert.equal(secondMain.includes('[user]'), false, 'ordinary user terminals carry no [user] chip')
    assert.equal(secondMain.includes('> Agent term'), false)
    const secondDetail = lines.find(line => line.includes('bash ·'))
    assert.ok(secondDetail !== undefined)
    assert.ok(secondDetail.includes('/Users/…/very-long-terminal-project'))
    assert.ok(secondDetail.includes('100×24'))
  } finally {
    disposeMount(app)
  }
})

test('narrow detail rows keep the first and tail cwd segments while fitting the content width', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo({
    title: 'Build',
    shell: { path: '/bin/zsh', args: [], name: 'zsh' },
    cwd: '/Users/xmoon/project/dsh-pi-tui/.agents/worktrees/feat/dsh-030-phase3b-pr3b-terminal-ux',
  })]
  const { overlay } = directOverlay(port)
  try {
    overlay.setMaxRows(10)
    await vi.waitFor(() => {
      assert.ok(overlay.render(40).map(line => stripTerminalSequences(line)).join('\n').includes('Build'))
    })
    const rows = overlay.render(40)
    const detail = rows.map(line => stripTerminalSequences(line)).find(line => line.includes('zsh ·'))
    assert.ok(detail !== undefined)
    assert.ok(detail.startsWith('  zsh · /Users/…/dsh-030-phase3'))
    assert.ok(detail.endsWith('… · 80×24'))
    assert.ok(visibleWidth(detail) <= 40)
  } finally {
    overlay.dispose()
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
    await vi.waitFor(() => {
      assert.ok(overlay.render(84).map(line => stripTerminalSequences(line)).join('\n').includes('Beta'))
    })
    let rows = overlay.render(84)
    const footerRaw = rows.at(-1)!
    const footerPlain = stripTerminalSequences(footerRaw)
    assert.equal(footerPlain, '↑↓ move · Enter attach · n new · x close · Esc close')
    for (const hint of ['↑↓ move', 'Enter attach', 'n new', 'x close', 'Esc close']) {
      assert.ok(footerRaw.includes(color.textMuted(hint)), `${hint} uses textMuted`)
    }
    assert.equal(footerRaw.includes(color.primary('Esc close')), false, 'Esc close never takes the primary ink')

    const move = directCell(rows, '↑↓ move')!
    overlay.handleMouse(directMouse('press', move.col, move.row, 84, rows.length))
    overlay.handleMouse(directMouse('click', move.col, move.row, 84, rows.length))
    assert.match(overlay.render(84).map(line => stripTerminalSequences(line)).join('\n'), /> Build/u,
      'the move hint is non-clickable')

    overlay.handleMouse(directMouse('wheel', 0, 0, 84, rows.length, { wheelDelta: 1 }))
    assert.match(overlay.render(84).map(line => stripTerminalSequences(line)).join('\n'), /> Beta/u)
    overlay.handleMouse(directMouse('wheel', 0, 0, 84, rows.length, { wheelDelta: -1 }))
    assert.match(overlay.render(84).map(line => stripTerminalSequences(line)).join('\n'), /> Build/u)

    assert.equal(stripTerminalSequences(overlay.render(40).at(-1)!), 'Enter · n new · x close · Esc close')
    assert.equal(stripTerminalSequences(overlay.render(30).at(-1)!), 'Enter · n new · Esc close')

    rows = overlay.render(84)
    let closeCell = directCell(rows, 'x close')!
    const noPrompt = (): void => {
      assert.equal(stripTerminalSequences(overlay.render(84).join('\n')).includes('Close "Build"?'), false)
    }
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
    assert.ok(stripTerminalSequences(overlay.render(84).join('\n')).includes('Close "Build"?'))

    overlay.handleInput('n')
    const truncated = overlay.render(8)
    assert.ok(stripTerminalSequences(truncated.at(-1)!).includes('Esc clo'))
    directClick(overlay, 8, 'Esc clo')
    assert.equal(closed(), 1, 'the truncated action bar falls back to a whole-row clickable Esc')
  } finally {
    overlay.dispose()
  }
})

test('inline confirmation paints warning, primary and muted roles and degrades to one or zero prompt rows', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo({ title: 'Build' })]
  const { overlay, closed } = directOverlay(port)
  try {
    overlay.setMaxRows(10)
    await vi.waitFor(() => {
      assert.ok(overlay.render(84).map(line => stripTerminalSequences(line)).join('\n').includes('Build'))
    })
    overlay.handleInput('x')
    let rows = overlay.render(84)
    assert.equal(stripTerminalSequences(rows.at(-2)!), 'Close "Build"? Terminates the running process.')
    assert.equal(stripTerminalSequences(rows.at(-1)!), 'y confirm · n cancel · Esc cancel')
    const prompt = rows.at(-2)!
    const action = rows.at(-1)!
    assert.ok(prompt.includes(color.warning('Close')))
    assert.ok(prompt.includes(color.textStrong('"Build"')))
    assert.ok(prompt.includes(color.warning('?')))
    assert.ok(prompt.includes(color.textDim(' Terminates the running process.')))
    assert.ok(action.includes(color.primary('y confirm')))
    assert.ok(action.includes(color.textMuted('n cancel')))
    assert.ok(action.includes(color.textMuted('Esc cancel')))
    assert.equal(action.includes(color.primary('Esc cancel')), false)

    overlay.setMaxRows(3)
    rows = overlay.render(84)
    assert.equal(rows.length, 3)
    assert.equal(stripTerminalSequences(rows.at(-1)!),
      'Close "Build"? Terminates the running process. · y confirm · n cancel · Esc cancel')
    assert.ok(rows.at(-1)!.includes(color.warning('Close "Build"? Terminates the running process.')))
    assert.ok(rows.at(-1)!.includes(color.primary('y confirm')))
    assert.ok(rows.at(-1)!.includes(color.textMuted('Esc cancel')))

    rows = overlay.render(30)
    assert.equal(stripTerminalSequences(rows.at(-1)!), 'y confirm · Esc cancel')
    assert.ok(rows.at(-1)!.includes(color.primary('y confirm')))
    assert.ok(rows.at(-1)!.includes(color.textMuted('Esc cancel')))
    directClick(overlay, 30, 'Esc cancel')
    assert.equal(stripTerminalSequences(overlay.render(30).join('\n')).includes('y confirm'), false)
    assert.equal(closed(), 0)

    overlay.handleInput('x')
    overlay.setMaxRows(1)
    rows = overlay.render(40)
    assert.equal(rows.length, 1)
    assert.equal(stripTerminalSequences(rows[0]!), 'y confirm · n cancel · Esc cancel')
    directClick(overlay, 40, 'Esc cancel')
    assert.equal(stripTerminalSequences(overlay.render(40).join('\n')).includes('y confirm'), false)
    assert.equal(closed(), 0)

    overlay.handleInput('x')
    rows = overlay.render(40)
    assert.ok(stripTerminalSequences(rows[0]!).includes('Esc cancel'))
    directClick(overlay, 40, 'y confirm')
    await vi.waitFor(() => {
      assert.deepEqual(port.closeCalls, [TERM_ID])
    })
  } finally {
    overlay.dispose()
  }
})

test('close and hand-back prompts omit the running explanation when not applicable and preserve narrow titles', async () => {
  const exitedPort = new TestTerminalPort()
  exitedPort.terminals = [terminalInfo({ state: 'exited', exitCode: 2, title: 'Old' })]
  const exited = directOverlay(exitedPort)
  try {
    exited.overlay.setMaxRows(10)
    await vi.waitFor(() => {
      assert.ok(exited.overlay.render(84).map(line => stripTerminalSequences(line)).join('\n').includes('Old'))
    })
    exited.overlay.handleInput('x')
    let rows = exited.overlay.render(84)
    assert.equal(stripTerminalSequences(rows.at(-2)!), 'Close "Old"?')
    assert.equal(rows.at(-2)!.includes('Terminates'), false)
    assert.ok(rows.at(-2)!.includes(color.warning('Close')))
    assert.ok(rows.at(-2)!.includes(color.textStrong('"Old"')))
    assert.ok(rows.at(-1)!.includes(color.primary('y confirm')))
  } finally {
    exited.overlay.dispose()
  }

  const agentPort = new TestTerminalPort()
  agentPort.terminals = [terminalInfo({ id: AGENT_ID, title: 'Agent term', origin: 'agent', control: 'user' })]
  agentPort.handBackOutcomes = ['needs-confirmation', 'returned']
  const agent = directOverlay(agentPort)
  try {
    agent.overlay.setMaxRows(10)
    await vi.waitFor(() => {
      assert.ok(agent.overlay.render(84).map(line => stripTerminalSequences(line)).join('\n').includes('Agent term'))
    })
    agent.overlay.handleInput('h')
    await vi.waitFor(() => {
      assert.ok(stripTerminalSequences(agent.overlay.render(84).join('\n')).includes('y confirm'))
    })
    const agentRows = agent.overlay.render(84)
    assert.equal(stripTerminalSequences(agentRows.at(-2)!), 'Hand back "Agent term" to the Agent?')
    assert.equal(agentRows.at(-2)!, color.textStrong('Hand back "Agent term" to the Agent?'))
    assert.ok(agentRows.at(-1)!.includes(color.primary('y confirm')))
    assert.ok(agentRows.at(-1)!.includes(color.textMuted('Esc cancel')))
  } finally {
    agent.overlay.dispose()
  }

  const narrowPort = new TestTerminalPort()
  narrowPort.terminals = [terminalInfo({ title: 'A very long terminal title that exceeds narrow width' })]
  const narrow = directOverlay(narrowPort)
  try {
    narrow.overlay.setMaxRows(10)
    await vi.waitFor(() => {
      assert.ok(stripTerminalSequences(narrow.overlay.render(84).join('\n')).includes('A very long terminal'))
    })
    narrow.overlay.handleInput('x')
    const mediumPrompt = stripTerminalSequences(narrow.overlay.render(50).at(-2)!)
    assert.ok(mediumPrompt.startsWith('Close "'))
    assert.ok(mediumPrompt.includes('…'))
    assert.ok(mediumPrompt.endsWith('"? Terminates the running process.'))
    assert.ok(visibleWidth(mediumPrompt) <= 50)
    const basePrompt = stripTerminalSequences(narrow.overlay.render(40).at(-2)!)
    assert.ok(basePrompt.startsWith('Close "'))
    assert.ok(basePrompt.includes('…'))
    assert.ok(basePrompt.endsWith('"?'))
    assert.equal(basePrompt.includes('Terminates'), false)
    assert.ok(visibleWidth(basePrompt) <= 40)
  } finally {
    narrow.overlay.dispose()
  }
})

test('vertical layout drops rules and secondary chrome while preserving header, body and Esc', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo({ title: 'Build' })]
  const { overlay } = directOverlay(port)
  try {
    overlay.setMaxRows(10)
    await vi.waitFor(() => {
      assert.ok(overlay.render(84).map(line => stripTerminalSequences(line)).join('\n').includes('Build'))
    })
    const rule = '─'.repeat(84)
    const plainRows = (rows: readonly string[]): string[] => rows.map(line => stripTerminalSequences(line))
    overlay.handleInput('x')
    overlay.setMaxRows(6)
    let rows = overlay.render(84)
    let plain = plainRows(rows)
    assert.equal(rows.length, 6)
    assert.equal(plain.filter(line => line === rule).length, 2)

    overlay.setMaxRows(5)
    rows = overlay.render(84)
    plain = plainRows(rows)
    assert.equal(rows.length, 5)
    assert.equal(plain.includes(rule), false, 'two-row confirmation drops both rules before chrome')
    assert.ok(plain.at(-2)!.startsWith('Close "Build"?'))

    overlay.setMaxRows(4)
    rows = overlay.render(84)
    plain = plainRows(rows)
    assert.equal(rows.length, 4)
    assert.equal(plain.includes(rule), false)
    assert.equal(plain.at(-1), 'y confirm · n cancel · Esc cancel')

    overlay.setMaxRows(3)
    rows = overlay.render(84)
    plain = plainRows(rows)
    assert.equal(rows.length, 3)
    assert.ok(plain.at(-1)!.includes('y confirm'))
    assert.ok(plain.at(-1)!.includes('Esc cancel'))

    overlay.setMaxRows(2)
    rows = overlay.render(84)
    plain = plainRows(rows)
    assert.equal(rows.length, 2)
    assert.match(plain[0]!, /Terminals/u)
    assert.ok(plain[1]!.includes('Esc cancel'))

    overlay.setMaxRows(1)
    rows = overlay.render(84)
    assert.equal(rows.length, 1)
    assert.equal(stripTerminalSequences(rows[0]!),
      'Close "Build"? Terminates the running process. · y confirm · n cancel · Esc cancel')

    overlay.handleInput('n')
    overlay.setMaxRows(4)
    rows = overlay.render(84)
    plain = plainRows(rows)
    assert.equal(rows.length, 4, 'compact regular layout omits rules but keeps header, two body rows and action bar')
    assert.equal(plain.includes(rule), false)
    assert.ok(plain.at(-1)!.includes('Esc close'))

    overlay.setMaxRows(5)
    rows = overlay.render(84)
    plain = plainRows(rows)
    assert.equal(rows.length, 5)
    assert.equal(plain.filter(line => line === rule).length, 2)
    assert.ok(plain.at(-1)!.includes('Esc close'))

    overlay.setMaxRows(1)
    rows = overlay.render(40)
    assert.equal(rows.length, 1)
    assert.ok(stripTerminalSequences(rows[0]!).includes('Esc close'))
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
        return { ok: true, value: { reason: 'detached', info: port.terminals[0]! } }
      })
      await waitForText(vt, 'Enter attach')
      await clickViewportText(vt, 'Enter attach')
      await vi.waitFor(() => {
        assert.equal(attachCalls, 1)
      })
      assert.equal(attachedId, TERM_ID)
      await vi.waitFor(() => {
        assert.equal(port.watchSignals[0]!.aborted, true)
      })
    } finally {
      disposeMount(app)
    }
  }

  for (const initiallyEmpty of [false, true]) {
    const port = new TestTerminalPort()
    port.terminals = initiallyEmpty ? [] : [terminalInfo({ title: 'Build' })]
    const { vt, app, notices } = mount({ columns: 100, rows: 30, fullscreen: true })
    try {
      let attachCalls = 0
      await openOverlay(app, port, notices, async () => {
        attachCalls += 1
        return { ok: false }
      })
      if (initiallyEmpty) await waitForText(vt, 'No terminals in this session.')
      else await waitForText(vt, 'Build')
      await clickViewportText(vt, 'n new')
      await vi.waitFor(() => {
        assert.equal(port.createCalls.length, 1)
      })
      await waitForText(vt, 'New terminal')
      await vt.waitForRender()
      const view = plainView(vt)
      assert.match(view, /│ > New terminal/u, 'the created terminal gets the cursor without attaching')
      assert.equal(attachCalls, 0, 'creating a terminal never auto-attaches')
      assert.equal(port.watchSignals.at(-1)!.aborted, false, 'the overlay stays open after create')
      assert.equal(port.watchClosed, 0)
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
      await clickViewportText(vt, 'n cancel')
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
      return { ok: true, value: { reason: 'detached', info: port.terminals[1]! } }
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
