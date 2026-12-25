import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { TuiApp } from '../../src/tui-app.ts'
import { renderViewerSubjectBarLine } from '../../src/tui/presentation/viewer-subject-bar.ts'
import { buildCommandInput } from '../../src/domain/footer/command-protocol.ts'
import { parseUserKeybindings } from '../../src/tui/keybindings/config.ts'
import type { StatusSnapshot } from '../../src/domain/status/types.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => { disposeStartedApps() })

function sideSnapshot(overrides: {
  readonly title?: string
  readonly activity?: 'idle' | 'running'
  readonly mainActivity?: 'idle' | 'running' | 'waiting'
  readonly elapsed?: number
  readonly compacting?: boolean
  readonly model?: { readonly provider: string; readonly id: string; readonly displayName: string }
} = {}): StatusSnapshot {
  return {
    view: {
      subject: {
        kind: 'side',
        id: 'side-1',
        parentSessionId: 'main-1',
        ...(overrides.title === undefined ? {} : { title: overrides.title }),
        activity: overrides.activity ?? 'idle',
        mainActivity: overrides.mainActivity ?? 'idle',
        ...(overrides.elapsed === undefined ? {} : { mainRunningElapsedMs: overrides.elapsed }),
        ...(overrides.compacting === true ? { compacting: true } : {}),
        queuedCount: 2,
      },
    },
    surface: { focusedSeat: 'editor', fullscreen: true },
    composition: overrides.model === undefined ? {} : { model: overrides.model },
    access: {},
    collaboration: { plan: { effective: false } },
    interaction: { displayPreset: 'full' },
    workspace: { cwd: '/side' },
    activity: { phase: 'idle', busy: false, queuedCount: 0, taskCount: 0, childAgentCount: 0, todoCount: 0 },
    usage: { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, performance: { llmMs: 0 }, turns: 0, steps: 0 },
    host: { tuiVersion: '0.0.0' },
  }
}

function commitSideSubject(app: TuiApp, options: {
  readonly title?: string
  readonly activity?: 'idle' | 'running'
  readonly mainActivity?: 'idle' | 'running' | 'waiting'
  readonly elapsed?: number
  readonly compacting?: boolean
} = {}): void {
  const subject = sideSnapshot(options).view.subject
  app.commitDisplaySubject(
    {
      view: { subject },
      composition: {},
      access: {},
      collaboration: { plan: { effective: false } },
      workspace: { cwd: '/side' },
      usage: {
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        performance: { llmMs: 0 },
        turns: 1,
        steps: 1,
      },
    },
    {},
    {
      sessionId: 'side-1',
      workspaceRoot: '/side',
      title: options.title ?? '',
      todos: [],
      goal: undefined,
    },
  )
}

function startSideApp(options: {
  readonly width?: number
  readonly height?: number
  readonly onCancel?: () => void
  readonly onExit?: () => void
  readonly onRewind?: () => void
  readonly onViewerBack?: () => void
  readonly onSideToggle?: () => void
  readonly sessionActivity?: () => 'idle' | 'working' | 'unknown'
  readonly onFooterModelOpen?: () => void
  readonly footerModelAvailable?: () => boolean
  readonly initialSide?: boolean
  readonly onSteer?: (text: string) => void
  readonly onQuickTaskProbe?: (mode: 'active' | 'probe', onSettled?: (found: boolean) => void) => void
  readonly canProbeQuickTerminals?: () => boolean
} = {}): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(options.width ?? 100, options.height ?? 24)
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: options.onExit ?? (() => {}),
    ...(options.onCancel === undefined ? {} : { onCancel: options.onCancel }),
    ...(options.onRewind === undefined ? {} : { onRewind: options.onRewind }),
    ...(options.onViewerBack === undefined ? {} : { onViewerBack: options.onViewerBack }),
    ...(options.onSideToggle === undefined ? {} : { onSideToggle: options.onSideToggle }),
    ...(options.onSteer === undefined ? {} : { onSteer: options.onSteer }),
    ...(options.sessionActivity === undefined ? {} : { sessionActivity: options.sessionActivity }),
  }, {
    historySearchRead: {},
    ...(options.onFooterModelOpen === undefined ? {} : { onFooterModelOpen: options.onFooterModelOpen }),
    ...(options.footerModelAvailable === undefined ? {} : { footerModelAvailable: options.footerModelAvailable }),
    ...(options.onQuickTaskProbe === undefined ? {} : { onQuickTaskProbe: options.onQuickTaskProbe }),
    ...(options.canProbeQuickTerminals === undefined ? {} : { canProbeQuickTerminals: options.canProbeQuickTerminals }),
  })
  app.start()
  startedApps.add(app)
  if (options.initialSide !== false) {
    app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1' })
    commitSideSubject(app)
  }
  return { vt, app }
}

function rows(vt: VirtualTerminal): string[] {
  return vt.getViewport().map(row => stripTerminalSequences(row).trimEnd())
}

test('side subject bar: 44/60/80/120 cols never overflow and Main Waiting outranks title', () => {
  const title = 'A very long side conversation title that must be elided in the middle'
  for (const width of [44, 60, 80, 120]) {
    const snapshot = sideSnapshot({ title, mainActivity: 'waiting', elapsed: 34_000 })
    const bar = renderViewerSubjectBarLine({ snapshot, width, toggleKeyHint: 'Alt+S' })
    assert.ok(visibleWidth(bar.text) <= width, `${width}: bar overflows: ${bar.text}`)
    assert.ok(bar.text.includes('Main: ‣ Waiting'), `${width}: waiting status must be preserved`)
    assert.ok(bar.text.includes('‹ back'), `${width}: navigation stays intact`)
    assert.equal(bar.navigationCells, visibleWidth('‹ back'))
    assert.ok(!bar.text.includes('\n'))
  }
  const full = renderViewerSubjectBarLine({
    snapshot: sideSnapshot({ title: 'Short', mainActivity: 'running', elapsed: 34_000 }),
    width: 120,
    toggleKeyHint: 'Alt+S',
  }).text
  assert.ok(full.includes('Short'))
  assert.ok(full.includes('(34s)'))
  assert.ok(full.includes('Alt+S'))
  assert.ok(full.indexOf('Side') < full.indexOf('Short'))
  assert.ok(full.indexOf('Short') < full.indexOf('Main: ‣ Running'))
  assert.ok(full.indexOf('Main: ‣ Running') < full.indexOf('Alt+S'))

  const waitingAt44 = renderViewerSubjectBarLine({
    snapshot: sideSnapshot({ title, mainActivity: 'waiting' }),
    width: 44,
    toggleKeyHint: 'Alt+S',
  }).text
  assert.ok(waitingAt44.includes('Main: ‣ Waiting'), '44 cols keeps Main Waiting')
  assert.ok(!waitingAt44.includes('Alt+S'), '44 cols drops the key hint first')
  const idleAt44 = renderViewerSubjectBarLine({
    snapshot: sideSnapshot({ title, mainActivity: 'idle' }),
    width: 44,
    toggleKeyHint: 'Alt+S',
  }).text
  assert.ok(!idleAt44.includes('Main: idle'), '44 cols drops Main: idle before the title')
  assert.ok(idleAt44.includes('Side'), '44 cols keeps the Side identity')
  const idleAt60 = renderViewerSubjectBarLine({
    snapshot: sideSnapshot({ title, mainActivity: 'idle' }),
    width: 60,
    toggleKeyHint: 'Alt+S',
  }).text
  assert.ok(idleAt60.includes('Main: idle') && (idleAt60.includes('…') || idleAt60.includes(title)),
    '60 cols keeps Main: idle and a shortened or full title')

  const dynamic = renderViewerSubjectBarLine({
    snapshot: sideSnapshot({ mainActivity: 'idle' }),
    width: 80,
    toggleKeyHint: 'Ctrl+X',
  }).text
  assert.ok(dynamic.includes('Ctrl+X'), 'the dynamic key hint is rendered')
  assert.ok(dynamic.includes('Main: idle'))
})

test('command protocol exposes side subject and side activity facts', () => {
  const payload = buildCommandInput(sideSnapshot({ title: 'x', activity: 'running' }), 100, 24)
  assert.equal(payload.view.subject, 'side')
  assert.equal(payload.activity.phase, 'idle')
  assert.equal(payload.workspace.cwd, '/side')
})

test('Side draft isolation, parked main draft, and restoreMainDraft:false clear the parent draft', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  app.setEditorText('main draft')
  app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1' })
  assert.equal(app.mainDraft(), 'main draft')
  assert.equal(app.getDraft(), '')
  app.setEditorText('side draft')
  assert.equal(app.getDraft(), 'side draft')
  assert.equal(app.mainDraft(), 'main draft')
  assert.deepEqual(new Set(app.getAllLiveDrafts()), new Set(['main draft', 'side draft']))

  app.setSideMode(undefined)
  assert.equal(app.getDraft(), 'main draft')
  assert.deepEqual(new Set(app.getAllLiveDrafts()), new Set(['main draft', 'side draft']))
  app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1' })
  assert.equal(app.getDraft(), 'side draft')
  app.setSideMode(undefined, { restoreMainDraft: false })
  assert.equal(app.getDraft(), '')
  assert.equal(app.mainDraft(), '', 'the old parent main draft is cleared')
  await vt.waitForRender()
})

test('Side idle Esc is a no-op; Side busy Esc cancels Side; Main busy never cancels from idle Side', async () => {
  const calls: { cancels: number; rewinds: number; exits: number; escapes: number } = { cancels: 0, rewinds: 0, exits: 0, escapes: 0 }
  const { vt, app } = startSideApp({
    onCancel: () => { calls.cancels += 1 },
    onRewind: () => { calls.rewinds += 1 },
    onExit: () => { calls.exits += 1 },
    sessionActivity: () => 'working',
  })
  app.setBusy(true)
  commitSideSubject(app, { activity: 'idle' })
  await vt.waitForRender()
  vt.sendInput('\x1b')
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(calls.cancels, 0, 'idle Side Esc never cancels the background main session')
  assert.equal(calls.rewinds, 0, 'idle Side double-Esc never opens Main rewind')
  assert.equal(calls.exits, 0)

  commitSideSubject(app, { activity: 'running' })
  await vt.waitForRender()
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(calls.cancels, 1, 'busy Side Esc cancels the displayed Side')
  assert.equal(calls.rewinds, 0)
})

test('Ctrl+C on idle Side with background Main working arms exit instead of cancelling Main; busy Side cancels', async () => {
  let cancels = 0
  let exits = 0
  const { vt, app } = startSideApp({
    onCancel: () => { cancels += 1 },
    onExit: () => { exits += 1 },
    sessionActivity: () => 'working',
  })
  commitSideSubject(app, { activity: 'idle' })
  await vt.waitForRender()
  vt.sendInput('\x03')
  await vt.waitForRender()
  assert.equal(cancels, 0, 'idle displayed Side does not cancel Main')
  assert.ok(rows(vt).join('\n').includes('Press Ctrl+C again to exit'),
    'the armed Side exit confirmation paints its footer hint')
  vt.sendInput('\x03')
  await vt.waitForRender()
  assert.equal(exits, 1, 'second Ctrl+C reaches the joint exit-intent path')

  commitSideSubject(app, { activity: 'running' })
  await vt.waitForRender()
  vt.sendInput('\x03')
  await vt.waitForRender()
  assert.equal(cancels, 1, 'busy Side Ctrl+C cancels Side')
})

test('activityStatus and working row never borrow Main working/compacting facts on a Side', async () => {
  const { vt, app } = startSideApp()
  app.setWorking(true)
  app.setBusy(true)
  app.setCompactionPhase('summarizing')
  commitSideSubject(app, { activity: 'idle', mainActivity: 'running' })
  await vt.waitForRender()
  let view = rows(vt).join('\n')
  assert.ok(!view.includes('Working...'), 'main working row must not leak into the idle Side')
  assert.ok(!view.includes('Compacting'), 'main compaction must not leak into the idle Side')

  commitSideSubject(app, { activity: 'idle', compacting: true })
  await vt.waitForRender()
  view = rows(vt).join('\n')
  assert.ok(view.includes('Working...'), 'the Side own compaction shows its working row')
})

test('Alt+S toggles through onSideToggle and the painted back glyph uses onViewerBack', async () => {
  let toggles = 0
  let backs = 0
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onSideToggle: () => { toggles += 1 },
    onViewerBack: () => { backs += 1 },
  })
  app.start()
  startedApps.add(app)
  app.setFullscreen(true)
  app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1' })
  commitSideSubject(app, { activity: 'idle' })
  await vt.waitForRender()
  await vt.waitForRender()
  const view = rows(vt)
  const barRow = view.findIndex(row => row.includes('‹ back'))
  assert.ok(barRow >= 0, `side subject bar must paint:\n${view.join('\n')}`)
  vt.sendInput('\x1b[<0;2;' + (barRow + 1) + 'M')
  vt.sendInput('\x1b[<0;2;' + (barRow + 1) + 'm')
  await vt.waitForRender()
  assert.equal(backs, 1, 'the painted back cells use the dedicated onViewerBack callback')

  // Alt+S reaches the semantic host action while no blocking modal is up.
  vt.sendInput('\x1bs')
  await vt.waitForRender()
  assert.equal(toggles, 1)
})

test('Side footer model placement is clickable and opens the current Side model picker', async () => {
  let opened = 0
  const { vt, app } = startSideApp({
    width: 120,
    height: 28,
    onFooterModelOpen: () => { opened += 1 },
    footerModelAvailable: () => true,
  })
  app.commitDisplaySubject(
    {
      view: { subject: sideSnapshot().view.subject },
      composition: { model: { provider: 'deepseek', id: 'deepseek-v4-flash', displayName: 'DeepSeek V4 Flash' } },
      access: {},
      collaboration: { plan: { effective: false } },
      workspace: { cwd: '/side' },
      usage: { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, performance: { llmMs: 0 }, turns: 1, steps: 1 },
    },
    {},
    { sessionId: 'side-1', workspaceRoot: '/side', title: '', todos: [], goal: undefined },
  )
  app.setFullscreen(true)
  await vt.waitForRender()
  await vt.waitForRender()
  const lines = rows(vt)
  let cell: { row: number; x: number } | undefined
  for (let row = lines.length - 1; row >= 0; row -= 1) {
    const index = lines[row]!.indexOf('deepseek/deepseek-v4-flash')
    if (index >= 0) { cell = { row, x: index + 1 }; break }
  }
  assert.ok(cell, `model placement must paint in the side footer:\n${lines.join('\n')}`)
  vt.sendInput(`\x1b[<0;${cell!.x + 1};${cell!.row + 1}M`)
  vt.sendInput(`\x1b[<0;${cell!.x + 1};${cell!.row + 1}m`)
  await vt.waitForRender()
  assert.equal(opened, 1, 'clicking the side footer model placement opens the Side model picker')
})

test('Side rejects Ctrl+R history search and Alt+S while an overlay is in front', async () => {
  let toggles = 0
  const { vt, app } = startSideApp({ onSideToggle: () => { toggles += 1 } })
  await vt.waitForRender()
  vt.sendInput('\x12')
  await vt.waitForRender()
  assert.ok(rows(vt).join('\n').includes('Input history is unavailable in a side conversation'),
    'Ctrl+R is explicitly refused inside a Side')
  app.openSettings(
    [{ id: 'a', label: 'alpha', currentValue: '', values: ['✓'] }],
    () => {},
    () => {},
  )
  await vt.waitForRender()
  vt.sendInput('\x1bs')
  await vt.waitForRender()
  assert.equal(toggles, 0, 'a frontmost overlay blocks the Side toggle key')
})

test('Side local shell cards show only in their own Side; Main never sees them and they return on re-entry', async () => {
  const { vt, app } = startSideApp({ initialSide: false })
  const mainTranscript = [{ kind: 'assistant', turn: 0, text: 'main answer' } as const]
  const sideTranscript = [{ kind: 'assistant', turn: 0, text: 'side answer' } as const]
  app.setTranscript([...mainTranscript])
  await vt.waitForRender()
  app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: '!!main-only', result: 'main-output', status: 'ok',
  })
  await vt.waitForRender()
  assert.ok(rows(vt).join('\n').includes('!!main-only'), 'precondition: the Main card shows in Main')

  app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1' })
  app.setTranscript([...sideTranscript])
  await vt.waitForRender()
  app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: '!side-only', result: 'side-output', status: 'ok',
  })
  app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: '!!side-excluded', result: 'side-excluded-output', status: 'ok',
  })
  app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: '!side-beginning', result: 'beginning-output', status: 'ok',
  }, { anchor: undefined, turn: undefined, target: 'beginning', acceptedOrder: 990, sideSessionId: 'side-1' })
  app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: '!side-deferred', result: 'deferred-output', status: 'ok',
  }, { anchor: undefined, turn: undefined, target: 'deferred-to-latest', acceptedOrder: 991, sideSessionId: 'side-1' })
  await vt.waitForRender()
  let view = rows(vt).join('\n')
  assert.ok(view.includes('!side-only') && view.includes('side-output'), 'the Side own card is visible in Side')
  assert.ok(view.includes('!!side-excluded') && view.includes('side-excluded-output'),
    'the session-excluded !! card is visible in its Side')
  assert.ok(view.includes('!side-beginning'), 'a beginning Side card is visible in Side')
  assert.ok(view.includes('!side-deferred'), 'a deferred Side card is visible in Side')
  assert.ok(!view.includes('!!main-only') && !view.includes('main-output'),
    'Main local shell cards never leak into Side')

  app.setSideMode(undefined)
  app.setTranscript([...mainTranscript])
  await vt.waitForRender()
  view = rows(vt).join('\n')
  assert.ok(view.includes('!!main-only') && view.includes('main-output'), 'the Main card returns on Main')
  assert.ok(!view.includes('!side-only') && !view.includes('side-output'), 'Side A cards never leak into Main')
  assert.ok(!view.includes('!side-beginning') && !view.includes('!side-deferred'),
    `beginning/deferred Side cards also stay out of Main:\n${view}`)
  assert.ok(!view.includes('!!side-excluded'), 'Side excluded cards also stay out of Main')

  app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1' })
  app.setTranscript([...sideTranscript])
  await vt.waitForRender()
  view = rows(vt).join('\n')
  assert.ok(view.includes('!side-only') && view.includes('!side-beginning') && view.includes('!side-deferred'),
    'the Side cards return when the same Side is re-entered')

  app.setSideMode(undefined)
  app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-2' })
  app.setTranscript([{ kind: 'assistant', turn: 0, text: 'side B answer' }])
  await vt.waitForRender()
  app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: '!side-b-only', result: 'side-b-output', status: 'ok',
  })
  await vt.waitForRender()
  view = rows(vt).join('\n')
  assert.ok(view.includes('!side-b-only'), 'the second Side shows its own card')
  assert.ok(!view.includes('!side-only') && !view.includes('!side-beginning') && !view.includes('!side-deferred'),
    'Side A cards never leak into Side B')
})

test('a running Side local shell keeps the idle Side busy for Escape cancel', async () => {
  let cancels = 0
  const { vt, app } = startSideApp({ onCancel: () => { cancels += 1 } })
  commitSideSubject(app, { activity: 'idle' })
  app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: 'sleep 30', result: '', status: 'running',
  })
  await vt.waitForRender()
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(cancels, 1, 'running Side local shell is part of the displayed Side busy state')
})

test('Side and Subagent Viewer are strictly mutually exclusive; Side allows parent Steer when busy', async () => {
  const steered: string[] = []
  const { vt, app } = startSideApp({ onSteer: text => { steered.push(text) } })
  commitSideSubject(app, { activity: 'running' })
  app.setEditorText('steer this side')
  await vt.waitForRender()
  vt.sendInput('\x13')
  await vt.waitForRender()
  assert.deepEqual(steered, ['steer this side'], 'Ctrl+S is live in a Side instead of being viewer-blocked')
  assert.throws(() => {
    app.setViewerMode({ parentSessionId: 'main-1', childSessionId: 'child-1', label: 'child', mode: 'one-shot', activity: 'inactive' })
  }, /mutually exclusive/)
  app.setSideMode(undefined)
  app.setViewerMode({ parentSessionId: 'main-1', childSessionId: 'child-1', label: 'child', mode: 'one-shot', activity: 'inactive' })
  assert.throws(() => {
    app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1' })
  }, /mutually exclusive/)
  app.setViewerMode(undefined)
})

test('an active Question modal blocks the Side back glyph and Alt+S', async () => {
  let backs = 0
  let toggles = 0
  const { vt, app } = startSideApp({
    onViewerBack: () => { backs += 1 },
    onSideToggle: () => { toggles += 1 },
  })
  app.setFullscreen(true)
  await vt.waitForRender()
  app.askQuestions([{ id: 'q1', question: 'Proceed?', options: [{ label: 'yes' }, { label: 'no' }] }]).catch(() => {})
  await vt.waitForRender()
  const view = rows(vt)
  const barRow = view.findIndex(row => row.includes('‹ back'))
  assert.ok(barRow >= 0, `the Side bar stays visible under the Question:\n${view.join('\n')}`)
  vt.sendInput(`\x1b[<0;1;${barRow + 1}M`)
  vt.sendInput(`\x1b[<0;1;${barRow + 1}m`)
  await vt.waitForRender()
  assert.equal(backs, 0, 'back glyph click is inert during the Question modal')
  vt.sendInput('\x1bs')
  await vt.waitForRender()
  assert.equal(toggles, 0, 'Alt+S is inert during the Question modal')
})

function commitMainSubject(app: TuiApp): void {
  app.commitDisplaySubject(
    {
      view: { subject: { kind: 'main' } },
      composition: {},
      access: {},
      collaboration: { plan: { effective: false } },
      workspace: { cwd: '/main' },
      usage: {
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        performance: { llmMs: 0 },
        turns: 1,
        steps: 1,
      },
    },
    {},
    undefined,
  )
}

test('Side default footer paints display-preset and follows the active display preset', async () => {
  const { vt, app } = startSideApp({ width: 120, height: 30 })
  app.commitDisplaySubject(
    {
      view: { subject: sideSnapshot().view.subject },
      composition: { model: { provider: 'deepseek', id: 'deepseek-v4-flash', displayName: 'DeepSeek V4 Flash' } },
      access: {},
      collaboration: { plan: { effective: false } },
      workspace: { cwd: '/side' },
      usage: { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, performance: { llmMs: 0 }, turns: 1, steps: 1 },
    },
    {},
    { sessionId: 'side-1', workspaceRoot: '/side', title: '', todos: [], goal: undefined },
  )
  await vt.waitForRender()
  const footerRow = (): string => rows(vt).find(row => row.includes('deepseek/deepseek-v4-flash')) ?? ''
  assert.ok(footerRow().endsWith('full'), `the Side footer must paint display-preset:\n${footerRow()}`)
  assert.equal(app.setDisplayPreset('compact').kind, 'applied')
  await vt.waitForRender()
  assert.ok(footerRow().endsWith('compact'), `the Side footer must follow the display preset:\n${footerRow()}`)
  assert.equal(app.setDisplayPreset('full').kind, 'applied')
  await vt.waitForRender()
  assert.ok(footerRow().endsWith('full'))
})

test('Side shows the pending leader which-key hint in the footer', async () => {
  const { vt, app } = startSideApp({ width: 100, height: 30 })
  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({
    leader: 'ctrl+x',
    bindings: { 'app.transcript.toggleFullscreen': '<leader>n' },
  }))
  await vt.waitForRender()
  vt.sendInput('\x18')
  await vt.waitForRender()
  assert.equal(app.keybindingsManager().leaderMachine()?.pending, true)
  assert.ok(rows(vt).join('\n').includes('Leader: waiting for key'),
    'the Side footer must show the pending leader hint')
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(app.keybindingsManager().leaderMachine()?.pending, false)
  assert.ok(!rows(vt).join('\n').includes('Leader: waiting for key'))
})

test('Side refuses the Work Task Quick ↓ entry and restores it after returning to Main', async () => {
  const { vt, app } = startSideApp({ width: 120, height: 40 })
  await vt.waitForRender()
  app.setQuickTaskItems([{ value: 'job:job-1', label: 'pnpm build', status: 'running', source: 'job' }])
  app.setTasks([{ id: 'job-1', label: 'pnpm build', status: 'running', kind: 'job' }])
  await vt.waitForRender()
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  assert.equal(app.taskQuickFocusedForTest(), false, 'Side never enters Task Quick from the Footer down hint')
  app.setSideMode(undefined)
  commitMainSubject(app)
  await vt.waitForRender()
  assert.ok(rows(vt).join('\n').includes('↓ view'), 'Main restores the Work-only ↓ view hint')
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  assert.equal(app.taskQuickFocusedForTest(), true, 'leaving Side restores the ↓ Task Quick entry')
})

test('Side never starts the on-demand terminal probe from ↓ and Main restores it', async () => {
  const probes: Array<'active' | 'probe'> = []
  const { vt, app } = startSideApp({
    width: 120,
    height: 40,
    canProbeQuickTerminals: () => true,
    onQuickTaskProbe: mode => { probes.push(mode) },
  })
  await vt.waitForRender()
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  assert.deepEqual(probes, [], 'Side never invokes the terminal probe')
  assert.equal(app.taskQuickFocusedForTest(), false)
  app.setSideMode(undefined)
  commitMainSubject(app)
  await vt.waitForRender()
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  assert.deepEqual(probes, ['probe'], 'Main restores the on-demand terminal probe entry')
})
