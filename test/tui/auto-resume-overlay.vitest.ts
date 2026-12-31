import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import {
  registerAutoResumeCommand,
  type AutoResumeCommandDeps,
} from '../../src/tui/commands/auto-resume.ts'
import type { SessionAutoResumeDecision, SessionAutoResumePort, SessionAutoResumeSnapshot, SessionAutoResumeView } from '../../src/runtime/session-auto-resume-port.ts'
import type { SessionScope } from '../../src/app/session/scope.ts'
import type { SessionSwitchOutcome } from '../../src/app/session/runtime.ts'
import type { TuiCommandSpec } from '../../src/commands.ts'
import {
  LOCAL_COMMANDS,
  SESSIONLESS_COMMANDS,
} from '../../src/domain/command/policy.ts'
import {
  TSP_SUPPORTED_TUI_BUILTINS,
  tspBuiltinAvailability,
} from '../../src/app/command/tsp-capability.ts'
import { observeAutoResumeNotices } from '../../src/app/auto-resume-notice.ts'
import type { PluginManagerPort, PluginManagerSnapshot } from '../../src/runtime/plugin-manager-port.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { mountRemoteRunner, mountedEditor } from '../support/runner-remote-presentation-fixture.ts'

const startedApps = new Set<TuiApp>()
afterEach(() => {
  for (const app of [...startedApps]) {
    startedApps.delete(app)
    if (app.isDisposed()) continue
    try { app.dispose() } catch {}
  }
})

class TestSessionAutoResumePort implements SessionAutoResumePort {
  private snapshot: SessionAutoResumeSnapshot = { availability: 'unavailable' }
  private readonly listeners = new Set<() => void>()
  readonly decisions: SessionAutoResumeDecision[] = []
  refreshCalls = 0
  lastRefreshSignal: AbortSignal | undefined
  disposeCalls = 0
  refreshImpl: ((signal?: AbortSignal) => Promise<SessionAutoResumeSnapshot>) | undefined
  decideImpl: (decision: SessionAutoResumeDecision) => Promise<boolean> = async () => true

  constructor(initial: SessionAutoResumeSnapshot = { availability: 'unavailable' }) {
    this.snapshot = initial
  }

  getSnapshot(): SessionAutoResumeSnapshot {
    return this.snapshot
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async refresh(signal?: AbortSignal): Promise<SessionAutoResumeSnapshot> {
    this.refreshCalls += 1
    this.lastRefreshSignal = signal
    const next = this.refreshImpl === undefined ? this.snapshot : await this.refreshImpl(signal)
    this.snapshot = next
    return next
  }

  async decide(decision: SessionAutoResumeDecision): Promise<boolean> {
    this.decisions.push(decision)
    return await this.decideImpl(decision)
  }

  dispose(): void {
    this.disposeCalls += 1
    this.listeners.clear()
  }

  publish(next: SessionAutoResumeSnapshot): void {
    this.snapshot = next
    for (const listener of [...this.listeners]) listener()
  }

  setView(view: SessionAutoResumeView | null): void {
    this.publish({ availability: 'available', view })
  }
}

function autoView(overrides: Partial<SessionAutoResumeView> = {}): SessionAutoResumeView {
  return {
    previousRun: 'settled',
    selectionLimit: 10,
    items: [],
    earlierRuns: [],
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

function mount(options: { columns?: number; rows?: number; fullscreen?: boolean } = {}): {
  vt: VirtualTerminal
  app: TuiApp
} {
  const vt = new VirtualTerminal(options.columns ?? 100, options.rows ?? 30)
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    runOwned: (_label, task, settle) => {
      Promise.resolve().then(() => task()).then(
        result => settle.onResult?.(result),
        error => settle.onError?.(error),
      )
    },
  }, { displayState: { preset: 'full' } })
  app.start()
  startedApps.add(app)
  if (options.fullscreen === true) app.setFullscreen(true)
  return { vt, app }
}

function plainLines(vt: VirtualTerminal): string[] {
  return vt.getViewport().map(line => stripTerminalSequences(line))
}

function plainView(vt: VirtualTerminal): string {
  return plainLines(vt).join('\n')
}

function findCell(vt: VirtualTerminal, text: string): { row: number; col: number; line: string } | undefined {
  const lines = plainLines(vt)
  for (let row = 0; row < lines.length; row += 1) {
    const line = lines[row]!
    const index = line.indexOf(text)
    if (index < 0) continue
    return { row, col: visibleWidth(line.slice(0, index)), line }
  }
  return undefined
}

function pressAt(vt: VirtualTerminal, row: number, col: number): void {
  vt.sendInput(`\x1b[<0;${col + 1};${row + 1}M`)
}

function releaseAt(vt: VirtualTerminal, row: number, col: number): void {
  vt.sendInput(`\x1b[<0;${col + 1};${row + 1}m`)
}

async function clickText(vt: VirtualTerminal, text: string): Promise<void> {
  const cell = findCell(vt, text)
  assert.ok(cell !== undefined, `expected ${JSON.stringify(text)} in viewport:\n${plainView(vt)}`)
  pressAt(vt, cell.row, cell.col)
  releaseAt(vt, cell.row, cell.col)
  await vt.waitForRender()
}

async function waitForText(vt: VirtualTerminal, text: string, attempts = 60): Promise<void> {
  for (let index = 0; index < attempts; index += 1) {
    await vt.waitForRender()
    if (plainView(vt).includes(text)) return
  }
  assert.fail(`expected ${JSON.stringify(text)} after waiting:\n${plainView(vt)}`)
}

async function waitFor(label: string, predicate: () => boolean, attempts = 200): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (predicate()) return
    await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
  }
  assert.fail(`timed out waiting for ${label}`)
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

function commandHarness(port: TestSessionAutoResumePort, app: TuiApp, options: {
  readonly switchSessionOutcome?: (sessionId: string, scope: SessionScope | undefined) => Promise<SessionSwitchOutcome>
} = {}): {
  readonly spec: TuiCommandSpec
  readonly notices: Array<{ readonly text: string; readonly kind: string | undefined }>
  readonly scopes: SessionScope[]
  readonly superseded: string[]
  readonly switches: Array<{ readonly sessionId: string; readonly scope: SessionScope | undefined }>
} {
  let spec: TuiCommandSpec | undefined
  const notices: Array<{ readonly text: string; readonly kind: string | undefined }> = []
  const scopes: SessionScope[] = []
  const superseded: string[] = []
  const switches: Array<{ readonly sessionId: string; readonly scope: SessionScope | undefined }> = []
  const scope = { sessionId: 'origin', generation: 1 } as unknown as SessionScope
  const runner: AutoResumeCommandDeps['runner'] = {
    sessionAutoResume: port,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    currentSessionId: 'origin',
    signal: new AbortController().signal,
    captureSessionScope: () => {
      scopes.push(scope)
      return scope
    },
    supersedeFirstActivation: (reason) => {
      superseded.push(reason)
    },
    switchSessionOutcome: async (sessionId, expectedScope) => {
      switches.push({ sessionId, scope: expectedScope })
      return options.switchSessionOutcome === undefined
        ? { kind: 'committed', sessionId }
        : await options.switchSessionOutcome(sessionId, expectedScope)
    },
    switchSession: async () => undefined,
  }
  registerAutoResumeCommand({
    app,
    runner,
    notify: (text, kind) => {
      notices.push({ text, kind })
    },
    registerTuiCommand: (next) => {
      spec = next
    },
  })
  assert.ok(spec !== undefined, 'the command registered a spec')
  return { spec, notices, scopes, superseded, switches }
}

test('/auto-resume is sessionless/local and handles arguments, unavailable, empty and hot-enable', async () => {
  assert.equal(SESSIONLESS_COMMANDS.has('auto-resume'), true)
  assert.equal(LOCAL_COMMANDS.has('auto-resume'), true)
  assert.equal(TSP_SUPPORTED_TUI_BUILTINS.has('auto-resume'), false)
  assert.deepEqual(
    tspBuiltinAvailability({ kind: 'client-command', source: 'tui' }, 'auto-resume', {}, ''),
    { kind: 'unsupported' },
  )
  const { vt, app } = mount()
  const port = new TestSessionAutoResumePort()
  const harness = commandHarness(port, app)
  const refused = await harness.spec.handler(invocation(' now'))
  assert.equal(refused.kind, 'error')
  assert.equal(refused.kind === 'error' ? refused.text : '', '/auto-resume does not take arguments.')
  assert.equal(port.refreshCalls, 0)

  port.refreshImpl = async () => ({ availability: 'unavailable' })
  const disabled = invocation('')
  assert.deepEqual(await harness.spec.handler(disabled), { kind: 'success' })
  assert.equal(port.refreshCalls, 1)
  assert.equal(port.lastRefreshSignal, disabled.signal)
  assert.deepEqual(harness.notices.at(-1), {
    text: 'Session auto-resume is not enabled on the Host. Enable @deepseek-ai/dsh-session-auto-resume via /plugins.',
    kind: 'info',
  })
  assert.equal(app.isAutoResumeOverlayOpen(), false)

  port.refreshImpl = async () => ({ availability: 'available', view: autoView() })
  assert.deepEqual(await harness.spec.handler(invocation('')), { kind: 'success' })
  assert.deepEqual(harness.notices.at(-1), {
    text: 'No interrupted sessions or unclosed auto-resume reports.',
    kind: 'info',
  })
  assert.equal(app.isAutoResumeOverlayOpen(), false)

  port.publish({ availability: 'unavailable' })
  const enabledView = autoView({
    items: [{ sessionId: 'session-a', title: 'Alpha', status: 'awaiting-decision' }],
  })
  port.refreshImpl = async () => ({ availability: 'available', view: enabledView })
  const noticesBefore = harness.notices.length
  assert.deepEqual(await harness.spec.handler(invocation('')), { kind: 'success' })
  assert.equal(app.isAutoResumeOverlayOpen(), true)
  await waitForText(vt, 'Session auto-resume')
  assert.equal(harness.notices.length, noticesBefore)
  app.closeAutoResumeOverlay()
})

test('single-select mode defaults all selected, supports Space/a and sends selected plus excluded', async () => {
  const port = new TestSessionAutoResumePort({
    availability: 'available',
    view: autoView({
      selectionLimit: 10,
      items: [
        { sessionId: 'a', title: 'Alpha', status: 'awaiting-decision' },
        { sessionId: 'b', title: 'Beta', status: 'awaiting-decision' },
        { sessionId: 'c', title: 'Gamma', status: 'awaiting-decision' },
      ],
    }),
  })
  const { vt, app } = mount()
  const harness = commandHarness(port, app)
  assert.deepEqual(await harness.spec.handler(invocation('')), { kind: 'success' })
  await waitForText(vt, 'Resume selected (3)')
  let view = plainView(vt)
  assert.match(view, /> \[x\] Alpha/u)
  assert.equal((view.match(/\[x\]/gu) ?? []).length, 3)

  vt.sendInput('a')
  await vt.waitForRender()
  await waitForText(vt, 'Resume selected (0)')
  assert.match(plainView(vt), /select a session/u)
  assert.match(plainView(vt), /\[ \] Alpha/u)
  vt.sendInput('a')
  await vt.waitForRender()
  await waitForText(vt, 'Resume selected (3)')

  vt.sendInput(' ')
  await vt.waitForRender()
  await waitForText(vt, 'Resume selected (2)')
  for (let index = 0; index < 3; index += 1) {
    vt.sendInput('\x1b[B')
    await vt.waitForRender()
  }
  vt.sendInput('\r')
  await waitFor('single decision', () => port.decisions.length === 1)
  assert.deepEqual(port.decisions, [{ resume: ['b', 'c'], dismiss: ['a'] }])

  port.setView(autoView({
    selectionLimit: 10,
    items: [{ sessionId: 'b', title: 'Beta', status: 'awaiting-decision' }],
  }))
  await vt.waitForRender()
  port.publish({ availability: 'unavailable' })
  await waitFor('auto-close on unavailable', () => !app.isAutoResumeOverlayOpen())
})

test('bulk mode renders Resume all / Dismiss all and sends the whole awaiting set', async () => {
  const awaiting = [
    { sessionId: 'a', title: 'Alpha', status: 'awaiting-decision' as const },
    { sessionId: 'b', title: 'Beta', status: 'awaiting-decision' as const },
    { sessionId: 'c', title: 'Gamma', status: 'awaiting-decision' as const },
  ]
  const port = new TestSessionAutoResumePort({
    availability: 'available',
    view: autoView({ selectionLimit: 1, items: awaiting }),
  })
  const { vt, app } = mount({ fullscreen: true })
  const harness = commandHarness(port, app)
  assert.deepEqual(await harness.spec.handler(invocation('')), { kind: 'success' })
  await waitForText(vt, 'Resume all (3)')
  assert.match(plainView(vt), /Bulk mode/u)
  assert.match(plainView(vt), /Dismiss all/u)

  vt.sendInput('\r')
  await waitFor('bulk resume all decision', () => port.decisions.length === 1)
  assert.deepEqual(port.decisions[0], { resume: ['a', 'b', 'c'], dismiss: [] })
  port.setView(autoView({ selectionLimit: 1, items: awaiting }))
  await vt.waitForRender()
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  vt.sendInput('\r')
  await waitFor('bulk dismiss all decision', () => port.decisions.length === 2)
  assert.deepEqual(port.decisions[1], { resume: [], dismiss: ['a', 'b', 'c'] })
})

test('a decision is single-flight; false or rejected recovery restores controls and keeps excluded', async () => {
  const port = new TestSessionAutoResumePort({
    availability: 'available',
    view: autoView({
      selectionLimit: 10,
      items: [
        { sessionId: 'a', title: 'Alpha', status: 'awaiting-decision' },
        { sessionId: 'b', title: 'Beta', status: 'awaiting-decision' },
      ],
    }),
  })
  const first = deferred<boolean>()
  port.decideImpl = async () => await first.promise
  const { vt, app } = mount({ fullscreen: true })
  const harness = commandHarness(port, app)
  assert.deepEqual(await harness.spec.handler(invocation('')), { kind: 'success' })
  await waitForText(vt, 'Resume selected (2)')
  vt.sendInput(' ')
  await vt.waitForRender()
  await waitForText(vt, 'Resume selected (1)')
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  vt.sendInput('\r')
  await waitFor('first decision in flight', () => port.decisions.length === 1)
  await waitForText(vt, 'sending')
  vt.sendInput('\r')
  await vt.waitForRender()
  await clickText(vt, 'Resume selected (1)')
  await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
  assert.equal(port.decisions.length, 1, 'a second activation while pending is refused')
  first.resolve(false)
  await waitForText(vt, 'The Host did not accept the decision.')
  assert.match(plainView(vt), /\[ \] Alpha/u)
  await waitForText(vt, 'Resume selected (1)')

  const second = deferred<boolean>()
  port.decideImpl = async () => await second.promise
  await clickText(vt, 'Resume selected (1)')
  await waitFor('second decision in flight', () => port.decisions.length === 2)
  assert.deepEqual(port.decisions[1], { resume: ['b'], dismiss: ['a'] })
  second.reject(new Error('boom'))
  await waitForText(vt, 'Auto-resume failed: boom')
  assert.match(plainView(vt), /\[ \] Alpha/u)
  assert.match(plainView(vt), /Resume selected \(1\)/u)
})

test('completed progress closes its report, earlier runs acknowledge, and Enter opens a listed session', async () => {
  const run = {
    runId: 'run-1',
    startedAt: Date.UTC(2026, 11, 17, 12, 0),
    items: [
      { sessionId: 's3', title: 'Old', status: 'resumed' as const },
    ],
  }
  const progressView = autoView({
    items: [
      { sessionId: 's1', title: 'One', status: 'resumed' },
      { sessionId: 's2', title: 'Two', status: 'failed', errorCode: 'session/agent-busy', error: 'busy' },
    ],
    earlierRuns: [run],
  })
  const port = new TestSessionAutoResumePort({ availability: 'available', view: progressView })
  const { vt, app } = mount({ columns: 100, rows: 30 })
  const opened: string[] = []
  assert.equal(app.openAutoResumeOverlay({ port, openSession: (sessionId) => { opened.push(sessionId) } }).kind, 'success')
  await waitForText(vt, 'Progress (2/2)')
  let view = plainView(vt)
  assert.match(view, /One/u)
  assert.match(view, /Two/u)
  assert.match(view, /The session is busy\. Try continuing it later\./u)
  assert.match(view, /Restart at/u)
  assert.match(view, /Resumed 1 · Failed 0/u)
  assert.match(view, /Old/u)

  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  vt.sendInput('\r')
  await waitFor('close report decision', () => port.decisions.length === 1)
  assert.deepEqual(port.decisions[0], { resume: [], dismiss: ['s1', 's2'] })

  port.setView(autoView({ earlierRuns: [run] }))
  await vt.waitForRender()
  await waitForText(vt, 'Acknowledge')
  vt.sendInput('\x1b[H')
  await vt.waitForRender()
  vt.sendInput('\r')
  await waitFor('open earlier item', () => opened.length === 1)
  assert.deepEqual(opened, ['s3'])
  vt.sendInput('\x1b[F')
  await vt.waitForRender()
  vt.sendInput('\r')
  await waitFor('acknowledge decision', () => port.decisions.length === 2)
  assert.deepEqual(port.decisions[1], { resume: [], dismiss: [], acknowledge: ['run-1'] })
})

test('Enter on a progress row switches through the runner, closes the overlay and sanitizes a failure notice', async () => {
  const port = new TestSessionAutoResumePort({
    availability: 'available',
    view: autoView({
      items: [{ sessionId: 's1', title: 'One', status: 'resumed' }],
    }),
  })
  const { vt, app } = mount()
  const harness = commandHarness(port, app, {
    switchSessionOutcome: async (sessionId) => ({
      kind: 'failed',
      message: `${sessionId} switch failed \u001b[31mred`,
    }),
  })
  assert.deepEqual(await harness.spec.handler(invocation('')), { kind: 'success' })
  await waitForText(vt, 'One')
  vt.sendInput('\r')
  await waitFor('session switch settlement', () => harness.notices.length === 1)
  assert.equal(app.isAutoResumeOverlayOpen(), false)
  assert.equal(harness.superseded.length, 1)
  assert.equal(harness.superseded[0], 'navigation')
  assert.equal(harness.scopes.length, 1)
  assert.deepEqual(harness.switches, [{ sessionId: 's1', scope: harness.scopes[0] }])
  assert.equal(harness.notices[0]?.kind, 'error')
  assert.equal(harness.notices[0]?.text, 's1 switch failed red')
  assert.equal(harness.notices[0]?.text.includes('\u001b'), false)
})

test('the overlay paints only sanitized Host text and stays within narrow terminal widths', async () => {
  const port = new TestSessionAutoResumePort({
    availability: 'available',
    view: autoView({
      items: [
        { sessionId: 's\u0007id', title: 'T\u001b[31mred\nLine', status: 'awaiting-decision' },
        { sessionId: 'p1', title: 'P\u001b]52;c;Zm9v\u0007', status: 'failed', error: 'err\u001b[2Jmore' },
      ],
    }),
  })
  const { vt, app } = mount({ columns: 44, rows: 18 })
  assert.equal(app.openAutoResumeOverlay({ port, openSession: () => {} }).kind, 'success')
  await waitForText(vt, 'Session auto-resume')
  const raw = vt.getViewport().join('\n')
  assert.equal(raw.includes(']52;c'), false)
  assert.equal(raw.includes('\u0007'), false)
  assert.equal(raw.includes('\u001b[2J'), false)
  const plain = plainView(vt)
  assert.match(plain, /Tred Line/u)
  assert.match(plain, /errmore/u)
  for (const line of plainLines(vt)) {
    assert.ok(visibleWidth(line) <= 44, `overflow at 44 columns: ${JSON.stringify(line)}`)
  }
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.ok(plainView(vt).includes('Session auto-resume'))
  assert.ok(plainView(vt).includes('Esc close'))
})

test('pointer journey toggles a row, activates an action, respects the press/release fence and closes by painted Esc', async () => {
  const port = new TestSessionAutoResumePort({
    availability: 'available',
    view: autoView({
      selectionLimit: 10,
      items: [
        { sessionId: 'a', title: 'Alpha', status: 'awaiting-decision' },
        { sessionId: 'b', title: 'Beta', status: 'awaiting-decision' },
      ],
    }),
  })
  const { vt, app } = mount({ columns: 100, rows: 24, fullscreen: true })
  assert.equal(app.openAutoResumeOverlay({ port, openSession: () => {} }).kind, 'success')
  await waitForText(vt, 'Resume selected (2)')

  const alpha = findCell(vt, 'Alpha')
  assert.ok(alpha !== undefined)
  pressAt(vt, alpha.row, alpha.col)
  vt.sendInput(`\x1b[<64;${alpha.col + 1};${alpha.row + 1}M`)
  await vt.waitForRender()
  releaseAt(vt, alpha.row, alpha.col)
  await vt.waitForRender()
  assert.match(plainView(vt), /\[x\] Alpha/u, 'wheel revokes a held press')

  await clickText(vt, 'Alpha')
  await waitForText(vt, 'Resume selected (1)')
  assert.match(plainView(vt), /\[ \] Alpha/u)
  await clickText(vt, 'Resume selected (1)')
  await waitFor('pointer decision', () => port.decisions.length === 1)
  assert.deepEqual(port.decisions[0], { resume: ['b'], dismiss: ['a'] })
  port.setView(autoView({
    items: [{ sessionId: 'a', title: 'Alpha', status: 'awaiting-decision' }],
  }))
  await waitForText(vt, 'Esc close')
  await clickText(vt, 'Esc close')
  await waitFor('painted Esc closes overlay', () => !app.isAutoResumeOverlayOpen())
})

test('observer emits one informational notice per actionable transition without opening the overlay', async () => {
  const { vt, app } = mount()
  const port = new TestSessionAutoResumePort()
  const notices: Array<{ text: string; kind: string }> = []
  const dispose = observeAutoResumeNotices(port, {
    isOverlayOpen: () => app.isAutoResumeOverlayOpen(),
    notify: (text, kind) => {
      notices.push({ text, kind })
      app.notify(text, kind)
    },
  })
  try {
    port.setView(autoView({ items: [{ sessionId: 'a', title: 'Alpha', status: 'awaiting-decision' }] }))
    await vt.waitForRender()
    assert.deepEqual(notices, [{
      text: '1 interrupted session(s) awaiting auto-resume — run /auto-resume',
      kind: 'info',
    }])
    assert.equal(app.isAutoResumeOverlayOpen(), false)
    assert.equal(plainView(vt).includes('Session auto-resume'), false)
    port.setView(autoView({ items: [{ sessionId: 'a', title: 'Alpha', status: 'resumed' }] }))
    await vt.waitForRender()
    assert.equal(notices.length, 1, 'progress frames do not repeat the notice')
    port.publish({ availability: 'unavailable' })
    port.setView(autoView({
      earlierRuns: [{
        runId: 'r1',
        startedAt: Date.UTC(2026, 11, 17, 12, 0),
        items: [],
      }],
    }))
    await vt.waitForRender()
    assert.equal(notices.at(-1)?.text, '1 unclosed auto-resume report(s) — run /auto-resume')
    port.publish({ availability: 'unavailable' })
    port.setView(autoView({
      items: [
        { sessionId: 'q1', status: 'queued' },
        { sessionId: 'q2', status: 'resuming' },
      ],
    }))
    await vt.waitForRender()
    assert.equal(notices.at(-1)?.text, 'Auto-resuming 2 session(s) — run /auto-resume')
    assert.equal(app.isAutoResumeOverlayOpen(), false)
  } finally {
    dispose()
  }
})

test('observer suppresses a false to true notice while the overlay is already open', () => {
  const port = new TestSessionAutoResumePort()
  const notices: string[] = []
  let overlayOpen = true
  const dispose = observeAutoResumeNotices(port, {
    isOverlayOpen: () => overlayOpen,
    notify: (text) => { notices.push(text) },
  })
  try {
    port.setView(autoView({ items: [{ sessionId: 'a', status: 'awaiting-decision' }] }))
    assert.deepEqual(notices, [], 'an open overlay owns the decision; no notice is posted')
    overlayOpen = false
    port.setView(autoView({ items: [{ sessionId: 'a', status: 'queued' }] }))
    assert.deepEqual(notices, [], 'remaining actionable does not re-announce after the overlay closes')
    port.publish({ availability: 'unavailable' })
    port.setView(autoView({ items: [{ sessionId: 'a', status: 'awaiting-decision' }] }))
    assert.equal(notices.length, 1)
    assert.equal(notices[0], '1 interrupted session(s) awaiting auto-resume — run /auto-resume')
  } finally {
    dispose()
  }
})

function pluginManagerPort(): PluginManagerPort {
  const snapshot: PluginManagerSnapshot = {
    bundles: [{
      name: 'probe-bundle',
      title: 'Probe Bundle',
      official: false,
      availability: 'profile',
      installed: true,
      enabled: true,
      optional: false,
      removable: false,
      rows: [],
      overrides: [],
    }],
    plugins: [],
    registries: { registry: null, fallbackRegistries: [], resolved: null },
    exemptions: [],
    exemptionWarnings: [],
  }
  return {
    snapshot: async () => snapshot,
    readInventory: async () => {
      const { bundles, plugins } = snapshot
      return { bundles, plugins }
    },
    readPluginRows: async () => snapshot.plugins,
    subscribeInstall: () => () => {},
    subscribeUpdate: () => () => {},
    subscribeInvalidation: () => () => {},
  } as unknown as PluginManagerPort
}

test('plugin inventory commit refreshes an unavailable auto-resume port through the runner', { timeout: 60_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const autoResume = new TestSessionAutoResumePort({ availability: 'unavailable' })
  const fixture = await mountRemoteRunner(life, {
    beforeRunnerMount: (_presentation, aggregate) => {
      const backend = aggregate.selected.backend as {
        sessionAutoResume: SessionAutoResumePort
        pluginManager: PluginManagerPort
      }
      backend.sessionAutoResume = autoResume
      backend.pluginManager = pluginManagerPort()
    },
  })
  assert.equal(autoResume.refreshCalls, 0)
  const editor = mountedEditor(fixture)
  editor.setDraft('/plugins')
  editor.submitDraft()
  await waitFor('the committed Plugins inventory', () => fixture.vt.getViewport().join('\n').includes('Probe Bundle'), 20_000)
  await waitFor('the auto-resume plugin-inventory refresh', () => autoResume.refreshCalls === 1, 20_000)
  assert.equal(autoResume.lastRefreshSignal?.aborted, false)
})

test('plugin inventory commit does not refresh an already available auto-resume port', { timeout: 60_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const autoResume = new TestSessionAutoResumePort({ availability: 'available', view: autoView() })
  const fixture = await mountRemoteRunner(life, {
    beforeRunnerMount: (_presentation, aggregate) => {
      const backend = aggregate.selected.backend as {
        sessionAutoResume: SessionAutoResumePort
        pluginManager: PluginManagerPort
      }
      backend.sessionAutoResume = autoResume
      backend.pluginManager = pluginManagerPort()
    },
  })
  const editor = mountedEditor(fixture)
  editor.setDraft('/plugins')
  editor.submitDraft()
  await waitFor('the committed Plugins inventory', () => fixture.vt.getViewport().join('\n').includes('Probe Bundle'), 20_000)
  await new Promise<void>(resolve => { setImmediate(resolve) })
  assert.equal(autoResume.refreshCalls, 0)
})
