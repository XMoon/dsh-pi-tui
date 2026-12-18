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
    return {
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
  }

  watch(_sessionId: string, signal: AbortSignal): AsyncIterable<readonly WebTerminalInfo[]> {
    this.watchCalls += 1
    this.watchSignals.push(signal)
    const initial = this.terminals
    const port = this
    return {
      [Symbol.asyncIterator]: async function* () {
        try {
          yield initial
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve()
            else signal.addEventListener('abort', () => resolve(), { once: true })
          })
        } finally {
          port.watchClosed += 1
        }
      },
    }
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
  assert.match(plainView(vt), /agent · user control/u)

  vt.sendInput('h')
  await vi.waitFor(() => {
    assert.equal(port.handBackCalls.length, 1)
  })
  assert.deepEqual(port.handBackCalls[0], { terminalId: AGENT_ID, confirmed: false })
  await waitForText(vt, 'Hand back "Agent term"?')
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

test('the footer drops hints progressively and keeps a clickable Esc at 64 and 44 columns', async () => {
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
      await waitForText(vt, 'Agent term')
      await vt.waitForRender()
      const view = plainView(vt)
      assert.match(view, /Esc close/u)
      if (columns === 44) assert.match(view, /Enter attach/u, '44 cols keeps the primary attach hint')
      const cell = findCell(vt, 'Esc close')
      assert.ok(cell !== undefined, `Esc close must be painted at ${columns} columns`)
      pressAt(vt, cell.row, cell.col)
      releaseAt(vt, cell.row, cell.col)
      await vt.waitForRender()
      await vi.waitFor(() => {
        assert.equal(port.watchSignals.at(-1)!.aborted, true)
      })
      assert.equal(plainView(vt).includes('Agent term'), false)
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
      assert.ok(stripTerminalSequences(overlay.render(40).join('\n')).includes('Agent term'))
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
