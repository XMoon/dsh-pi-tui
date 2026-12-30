/**
 * Mounted PiTui chrome, plan placeholder and screen transition contracts.
 * @module @xmoon76/dsh-pi-tui/experience.test
 */

import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { visibleWidth, wrapTextWithAnsi } from '@xmoon76/pi-tui'
import { darkColors } from '../../src/domain/display/theme.ts'
import { setTheme } from '../../src/tui/theme/runtime.ts'
import { WorkingIndicator } from '../../src/tui/components/working-indicator.ts'
import { createRenderingHarness } from '../support/rendering-harness.ts'
import { enterChildDisplaySubject, exitChildDisplaySubject } from '../support/display-subject.ts'
import type { TranscriptViewportAnchor } from '../../src/tui-app.ts'
import type { DisplayWelcomeWorkspace } from '../../src/app/surface/display-seam.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

/** Re-vendor lifecycle follow-up P3: every TuiApp started in this file is
 * stopped after each test — the process's single-live-TUI slot (the
 * vendored keybindings are process-global) is held only by LIVE surfaces,
 * so a test that starts an app must not leak the slot into the next test
 * (see src/tui/process-slot.ts). */
const { startedApps, disposeStartedApps, startApp, startAppWithWrites, viewport } = createRenderingHarness()
afterEach(() => {
  disposeStartedApps()
  vi.useRealTimers()
  setTheme('dark')
})

test('mounted footer retains model and workspace when partial usage updates arrive', async () => {
  const { vt, app } = startApp()
  app.setStatus({
    model: 'opencode-go/deepseek-v4-flash',
    cwd: 'project/me/dsh-pi-tui',
    branch: 'main',
    contextTokens: 25_000,
    contextWindow: 100_000,
    // M1: the footer composes the stats line from the STRUCTURED usage
    // facts (never a preformatted compatibility string).
    usage: {
      tokens: { input: 1200, output: 3400, cacheRead: 0, cacheWrite: 0 },
      performance: { llmMs: 8100, firstTokenMs: 8_100, tokensPerSec: 0, sessionTokensPerSec: 44 },
      turns: 2,
      steps: 5,
    },
  })
  app.setStatus({ turns: 2, steps: 5 })
  const view = await viewport(vt)
  assert.ok(view.includes('[opencode-go/deepseek-v4-flash]'), `model missing:\n${view}`)
  // The cwd item shortens the workspace to its last two segments.
  assert.ok(view.includes('me/dsh-pi-tui'), `cwd missing:\n${view}`)
  assert.ok(view.includes(' main '), `branch missing:\n${view}`)
  assert.ok(view.includes('t2/s5'), `counters missing:\n${view}`)
  // The default layout renders the context pressure in its FULL form at
  // the stats row's right edge (the legacy bar style stays available to
  // custom layouts).
  assert.ok(view.includes('25k/100k (25%)'), `context pressure missing:\n${view}`)
  // TPS plan PR-3: the default speed placement shows the labelled pair, so a
  // measured-zero recent rate still renders beside the whole-Session figure.
  assert.ok(view.includes('↑1.2k ↓3.4k  TTFB 8.1s  R5 0 · All 44 tok/s'), `stats line missing:\n${view}`)
  app.setFooterPreset('compact')
  const compact = await viewport(vt)
  assert.ok(compact.includes('[opencode-go/deepseek-v4-flash]'))
  assert.ok(!compact.includes('TTFB 8.1s'))
  app.setFooterPreset('full')
  assert.ok((await viewport(vt)).includes('TTFB 8.1s'))
})

test('plan mode hints the EMPTY composer draft and never a non-empty or pending-mislabeled one', async () => {
  const { vt, app } = startApp()
  app.setStatus({ model: 'm', cwd: 'c' })
  // Effective plan mode: the empty draft shows the describe hint.
  app.setPlanMode(true)
  await vt.waitForRender()
  let view = await viewport(vt)
  assert.match(view, /🐋  dsh-pi-tui \[plan\]/u)
  assert.ok(view.includes('Plan mode · describe the task'), `empty-draft plan hint missing:\n${view}`)
  // A NON-empty draft hides the hint (typing replaces it).
  vt.sendInput('hello')
  await vt.waitForRender()
  view = await viewport(vt)
  assert.ok(!view.includes('describe the task'), `the hint must hide behind a non-empty draft:\n${view}`)
  // Clearing the draft brings the hint back.
  for (let i = 0; i < 5; i += 1) vt.sendInput('\x7f')
  await vt.waitForRender()
  assert.ok((await viewport(vt)).includes('Plan mode · describe the task'), 'clearing the draft restores the hint')
  // Pending enter (plan off, a selection awaiting the next step): the hint
  // never claims the mode is already committed.
  app.setPlanMode(false, true)
  await vt.waitForRender()
  view = await viewport(vt)
  assert.ok(!view.includes('Plan mode · describe'), `a pending-enter session must not claim committed plan mode:\n${view}`)
  assert.ok(view.includes('Plan requested · pending'), `the pending-enter hint missing:\n${view}`)
  // Effective + pending change: the change note, still not silent.
  app.setPlanMode(true, true)
  await vt.waitForRender()
  view = await viewport(vt)
  assert.ok(view.includes('Plan mode · change pending'), `the pending-change hint missing:\n${view}`)
  // Leaving plan mode clears the hint entirely.
  app.setPlanMode(false)
  await vt.waitForRender()
  view = await viewport(vt)
  assert.doesNotMatch(view, /\[plan\]/u)
  assert.ok(!view.includes('Plan mode'), `the hint survived plan-off:\n${view}`)
})

test('the auto session title shows in the header and clears', async () => {
  const { vt, app } = startApp()
  app.setSessionTitle('fix the read card')
  const view = await viewport(vt)
  assert.ok(view.includes('🐋  dsh-pi-tui · fix the read card'), `title missing from header:\n${view}`)
  app.setSessionTitle(undefined)
  const cleared = await viewport(vt)
  assert.ok(!cleared.includes('fix the read card'), `title survived:\n${cleared}`)
})

test('fullscreen renders content with the editor pinned to the bottom', async () => {
  const vt = new VirtualTerminal(100, 24)
  const changes: boolean[] = []
  const submissions: string[] = []
  const app = new TuiApp(vt, { onSubmit: text => submissions.push(text), onExit: () => {}, onFullscreenChange: value => changes.push(value) })
  app.start()
  startedApps.add(app)
  app.setTranscript([{ kind: 'user', turn: 0, text: 'hello' }])
  await viewport(vt)
  app.setFullscreen(true)
  app.setFullscreen(true) // no duplicate transition or notification
  const full = await viewport(vt)
  assert.ok(full.includes('hello'), `content missing in fullscreen:\n${full}`)
  // A transcript taller than the screen must scroll INSIDE the middle pane:
  // the editor border stays pinned to the bottom of the viewport.
  app.setTranscript(Array.from({ length: 40 }, (_, i) => ({ kind: 'user', turn: i, text: `line ${i}` })))
  await viewport(vt)
  const scrolled = vt.getViewport().join('\n')
  const lines = scrolled.split('\n')
  // The editor frame must survive the shrink pass in FULL: both borders
  // visible near the bottom, never compressed to a single row.
  const editorTop = lines.findIndex(line => line.includes('─'.repeat(10)))
  assert.ok(editorTop !== -1, `editor border missing:\n${scrolled}`)
  assert.ok(
    editorTop >= lines.length - 5,
    `editor must sit at the viewport bottom, found at ${editorTop}/${lines.length}:\n${scrolled}`,
  )
  assert.ok(
    lines.slice(editorTop + 1).some(line => line.includes('─'.repeat(10))),
    `editor bottom border missing (frame compressed):\n${scrolled}`,
  )
  vt.sendInput('in fullscreen')
  vt.sendInput('\r')
  await viewport(vt)
  assert.deepEqual(submissions, ['in fullscreen'])
  app.setFullscreen(false)
  const regular = await viewport(vt)
  assert.ok(regular.includes('line 39'), `content missing after exit fullscreen:\n${regular}`)
  vt.sendInput('in regular')
  vt.sendInput('\r')
  await viewport(vt)
  assert.deepEqual(submissions, ['in fullscreen', 'in regular'])
  assert.deepEqual(changes, [true, false])
})

const WHALE_MARKERS = [".--'---._", '.------._', '.-------.', ".---'--.", '/ /~~~~~~']
const hasWhale = (view: string): boolean => WHALE_MARKERS.some(marker => view.includes(marker))

test('Welcome invites the first message until actual facts arrive, and reflows across its three layouts', async () => {
  const { vt, app } = startApp()
  app.setWelcomeIdle(true)
  for (const width of [100, 60, 23]) {
    vt.resize(width, 24)
    const view = await viewport(vt)
    const joined = view.replace(/[│╭╮╰╯]/g, '').replace(/\s+/g, ' ')
    assert.ok(joined.includes('Working directory unavailable'))
    assert.ok(joined.includes('/sessions to choose a directory or resume'))
    assert.ok(!joined.includes('type a message to start a session'))
    assert.ok(!joined.includes('Choose directory'))
    assert.ok(!joined.includes('choose one below'))
    assert.equal(hasWhale(view), width >= 24)
  }
  app.setWelcomeWorkspace({ path: '/ws', status: 'confirmed' })
  for (const width of [100, 60, 23]) {
    vt.resize(width, 24)
    const view = await viewport(vt)
    const joined = view.replace(/[│╭╮╰╯]/g, '').replace(/\s+/g, ' ')
    assert.ok(joined.includes('Host directory: /ws'))
    assert.ok(joined.includes('/sessions to choose a directory or resume'))
    assert.ok(joined.includes('type a message to start a session'))
    assert.ok(!joined.includes('Choose directory'))
    assert.ok(!joined.includes('choose one below'))
    assert.equal(hasWhale(view), width >= 24)
    assert.ok(view.split('\n').every(row => visibleWidth(row) <= width))
  }
  app.setWelcomeCard({ cwd: '/ws', sessionId: 'session-1', model: 'p/m', version: '0.1.0', preset: 'code' })
  for (const width of [23, 60, 100]) {
    vt.resize(width, 24)
    const view = await viewport(vt)
    assert.equal(hasWhale(view), width >= 24)
    assert.equal(view.includes('🐋 dsh-pi-tui'), width < 24)
    for (const fact of ['session-1', 'p/m', 'code', '/ws', '0.1.0']) assert.ok(view.includes(fact), fact)
    assert.ok(!view.includes('type a message to start'))
    assert.ok(!view.includes('…'))
    assert.ok(view.split('\n').every(row => visibleWidth(row) <= width))
    if (width === 60) {
      const rows = view.split('\n')
      assert.ok(rows.findIndex(row => row.includes('dsh-pi-tui') && !row.includes('🐋')) > rows.findIndex(hasWhale))
    }
  }
  app.setWelcomeCard({ cwd: '/ws', sessionId: 'sess1', version: '0.1.0' })
  for (const width of [100, 23, 20]) {
    vt.resize(width, 24)
    const view = await viewport(vt)
    assert.ok(view.includes('sess1'))
    assert.ok(!/unconfigured|no model|model[ \t]*\S|preset[ \t]*\S/.test(view))
  }
})

test('sessionless Welcome guidance follows every Host workspace state across widths and fullscreen', async () => {
  type WorkspaceState = {
    readonly workspace: DisplayWelcomeWorkspace | undefined
    readonly directory: string
    readonly guidance: string
    readonly error?: string
  }
  const hostilePath = '/host/\u001b[31mred\u001b[0m\u001b[12;34r\u009b31m\u001b]52;c;YXR0YWNr\u0007bad'
  const hostileError = 'Host path refused: \u001b[77;88H\u001b]2;ZXZpbA\u0007reason'
  const states: readonly WorkspaceState[] = [
    {
      workspace: undefined,
      directory: 'Working directory unavailable',
      guidance: 'Use /sessions to choose a directory or resume',
    },
    {
      workspace: { path: '', status: 'unselected' },
      directory: 'No Host workspace selected',
      guidance: 'Use /sessions to choose a directory or resume',
    },
    {
      workspace: { path: '/host/proposed', status: 'proposed' },
      directory: 'Proposed directory: /host/proposed',
      guidance: 'Type a message to verify and start a session',
    },
    {
      workspace: { path: '/host/verifying', status: 'verifying' },
      directory: 'Checking Host directory: /host/verifying',
      guidance: 'Verifying workspace before starting a session',
    },
    {
      workspace: { path: hostilePath, status: 'rejected', error: hostileError },
      directory: 'Host directory unavailable: /host/redbad',
      guidance: 'Use /sessions to choose a directory or resume',
      error: 'Host path refused: reason',
    },
    {
      workspace: { path: '/host/refused', status: 'rejected' },
      directory: 'Host directory unavailable: /host/refused',
      guidance: 'Use /sessions to choose a directory or resume',
    },
    {
      workspace: { path: '/host/confirmed', status: 'confirmed' },
      directory: 'Host directory: /host/confirmed',
      guidance: 'type a message to start a session',
    },
  ]
  const { vt, app, writes } = startAppWithWrites(100, 30)
  app.setWelcomeIdle(true)
  for (const state of states) {
    const stateName = state.workspace?.status ?? 'undefined'
    app.setWelcomeWorkspace(state.workspace)
    for (const fullscreen of [false, true]) {
      app.setFullscreen(fullscreen)
      for (const width of [100, 60, 44, 23]) {
        vt.resize(width, 30)
        const view = await viewport(vt)
        const joined = view.replace(/[│╭╮╰╯]/g, '').replace(/\s+/g, ' ')
        assert.ok(joined.includes(state.directory),
          `${stateName} ${width} ${String(fullscreen)}: directory row missing:\n${view}`)
        assert.ok(joined.includes(state.guidance),
          `${stateName} ${width} ${String(fullscreen)}: guidance row missing:\n${view}`)
        if (state.error !== undefined) {
          assert.ok(joined.includes(state.error),
            `${stateName} ${width} ${String(fullscreen)}: sanitized error row missing:\n${view}`)
        }
        assert.equal(joined.split('/sessions to choose a directory or resume').length - 1, 1,
          `${stateName} ${width} ${String(fullscreen)}: /sessions guidance must appear once:\n${view}`)
        assert.equal(joined.includes('type a message to start a session'), state.workspace?.status === 'confirmed',
          `${stateName} ${width} ${String(fullscreen)}: only confirmed invites the first message:\n${view}`)
        assert.ok(!joined.includes('Choose directory'),
          `${stateName} ${width} ${String(fullscreen)}: fake button copy:\n${view}`)
        assert.ok(!joined.includes('choose one below'),
          `${stateName} ${width} ${String(fullscreen)}: fake button copy:\n${view}`)
        if (state.workspace?.status === 'rejected' && state.error === undefined) {
          assert.ok(!joined.includes('Host path refused: reason'),
            `${stateName} ${width} ${String(fullscreen)}: an errorless rejected state drops the previous error:\n${view}`)
        }
        assert.ok(view.split('\n').every(row => visibleWidth(row) <= width),
          `${stateName} ${width} ${String(fullscreen)}: row overflows terminal width:\n${view}`)
      }
    }
  }
  const stream = writes.join('')
  assert.ok(!stream.includes('YXR0YWNr'), 'no path OSC payload reaches the TTY')
  assert.ok(!stream.includes('ZXZpbA'), 'no error OSC payload reaches the TTY')
  assert.ok(!stream.includes('\u001b]52'), 'no path OSC introducer reaches the TTY')
  assert.ok(!stream.includes('\u001b]2;'), 'no error OSC introducer reaches the TTY')
  assert.ok(!stream.includes('\u009b'), 'no C1 CSI reaches the TTY')
  assert.ok(!stream.includes('\u001b[12;34r'), 'no path CSI reaches the TTY')
  assert.ok(!stream.includes('\u001b[77;88H'), 'no error CSI reaches the TTY')
})

test('active session facts replace idle guidance and the welcome card hides and restores around a child viewer', async () => {
  const { vt, app } = startApp()
  app.setWelcomeIdle(true)
  app.setWelcomeWorkspace({ path: '/ws', status: 'confirmed' })
  let view = await viewport(vt)
  assert.ok(view.includes('Host directory: /ws'))
  assert.ok(view.includes('type a message to start a session'))
  enterChildDisplaySubject(app, {
    id: 'child-1', label: 'child', mode: 'continuable', activity: 'running',
    cwd: '/child-ws', turns: 1, steps: 1, model: { provider: 'deepseek', model: 'child-model' },
  })
  view = await viewport(vt)
  assert.ok(!view.includes('Host directory: /ws'), 'idle workspace row leaves the child viewer')
  assert.ok(!view.includes('type a message to start a session'), 'idle guidance leaves the child viewer')
  exitChildDisplaySubject(app, { model: 'p/m', cwd: '/ws', turns: 1, steps: 1 })
  view = await viewport(vt)
  assert.ok(view.includes('Host directory: /ws'), 'idle workspace row returns on main')
  assert.ok(view.includes('type a message to start a session'), 'idle guidance returns on main')

  app.setWelcomeCard({ cwd: '/ws', sessionId: 'session-1', model: 'p/m', version: '0.1.0' })
  view = await viewport(vt)
  assert.ok(view.includes('session-1'))
  assert.ok(view.includes('p/m'))
  assert.ok(!view.includes('type a message to start a session'), 'active facts replace idle guidance')
  assert.ok(!view.includes('Host directory: /ws'), 'active facts replace the idle workspace row')
  assert.ok(!view.includes('/sessions to choose a directory or resume'), 'active facts drop the idle command hint')
  enterChildDisplaySubject(app, {
    id: 'child-2', label: 'child', mode: 'continuable', activity: 'running',
    cwd: '/child-ws', turns: 1, steps: 1, model: { provider: 'deepseek', model: 'child-model' },
  })
  view = await viewport(vt)
  assert.ok(!view.includes('session-1'), 'active facts leave the child viewer')
  assert.ok(!view.includes('p/m'), 'active model fact leaves the child viewer')
  exitChildDisplaySubject(app, { model: 'p/m', cwd: '/ws', turns: 1, steps: 1 })
  view = await viewport(vt)
  assert.ok(view.includes('session-1'), 'active facts return on main')
  assert.ok(view.includes('p/m'), 'active model fact returns on main')
})

test('Working animates in the active surface, follows icon changes, and removes its row when idle', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const { vt, app } = startApp()
  app.setWorking(true)
  for (const fullscreen of [false, true, false]) {
    app.setFullscreen(fullscreen)
    const working = async () => {
      const rows = (await viewport(vt)).split('\n')
      const index = rows.findIndex(row => row.includes('Working'))
      assert.ok(index >= 0)
      assert.ok(rows[index]!.includes('── ') && rows[index]!.includes('─'.repeat(10)),
        `working status must sit on the editor top border:\n${rows.join('\n')}`)
      assert.ok(rows[index + 1]?.includes('❯'), `prompt row must follow the top border:\n${rows.join('\n')}`)
      assert.ok(rows.slice(index + 1).some(row => row.includes('─'.repeat(10))),
        `editor bottom border missing:\n${rows.join('\n')}`)
      return rows[index]!
    }
    const first = await working()
    vi.advanceTimersByTime(500)
    const second = await working()
    assert.notEqual(first, second)
    assert.ok(first.includes('🐋') || first.includes('🐳'))
    assert.ok(second.includes('🐋') || second.includes('🐳'))
  }
  for (const style of ['symbols', 'minimal'] as const) {
    app.setIconStyle(style)
    const view = await viewport(vt)
    assert.match(view, /[∙◦] +Working/)
  }
  app.setWorking(false)
  assert.ok(!(await viewport(vt)).includes('Working'))
})

test('a custom Working indicator keeps its frames and owns exactly one timer through changes and disposal', () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const renders: string[] = []
  const indicator = new WorkingIndicator(() => renders.push(indicator.render(80).join('')), { frames: ['❄️'], intervalMs: 10 })
  try {
    indicator.start()
    indicator.setIconStyleFrames(['•', '◦'])
    assert.ok(renders.at(-1)?.includes('❄️'))
    assert.equal(vi.getTimerCount(), 0)
    const dark = renders.at(-1)
    setTheme('light')
    indicator.refresh()
    assert.notEqual(renders.at(-1), dark)
    indicator.setFrames(['a', 'b'])
    indicator.start()
    assert.equal(vi.getTimerCount(), 1)
    const before = renders.length
    vi.advanceTimersByTime(10)
    assert.equal(renders.length, before + 1)
    indicator.setFrames([])
    assert.equal(vi.getTimerCount(), 0)
    const cleared = renders.length
    vi.advanceTimersByTime(100)
    assert.equal(renders.length, cleared)
    indicator.setFrames(['a', 'b'])
    assert.equal(vi.getTimerCount(), 1)
  } finally {
    indicator.dispose()
  }
  assert.equal(vi.getTimerCount(), 0)
  const stopped = renders.length
  indicator.refresh()
  assert.equal(renders.length, stopped)
})
test('welcome card shows the whale and full facts in the wide layout', async () => {
  const { vt, app } = startApp()
  // Values long enough to wrap inside the ~76-col side-by-side facts column.
  const longCwd = `/very/long/working/directory/that/keeps/going/${'segment/'.repeat(12)}end`
  const longSession = `session-${'x'.repeat(100)}`
  app.setWelcomeCard({
    cwd: longCwd,
    sessionId: longSession,
    model: 'opencode-go/deepseek-v4-flash',
    version: '0.1.0-rc.6',
    preset: 'standard',
  })
  const view = await viewport(vt)
  // Facts render in full: the session id is never truncated, and long lines
  // wrap instead of ending in an ellipsis. The side-by-side facts column is
  // 72 cells at width 100 (inner 96 − widest whale 20 − gap 4); recompute
  // the actual wrap segments (label + value) and check each survives in the
  // stripped viewport.
  const factsColumn = 100 - 4 - 24
  const plain = view.split('\n').map(line => line.replace(/\x1b\[[0-9;]*m/g, '')).join('\n')
  for (const segment of wrapTextWithAnsi(`session  ${longSession}`, factsColumn)) {
    assert.ok(plain.includes(segment), `session id segment truncated:\n${view}`)
  }
  for (const segment of wrapTextWithAnsi(`cwd      ${longCwd}`, factsColumn)) {
    assert.ok(plain.includes(segment), `cwd segment truncated:\n${view}`)
  }
  assert.ok(view.includes('deepseek-v4-flash'), `model missing:\n${view}`)
  assert.ok(view.includes('standard'), `preset missing:\n${view}`)
  assert.ok(view.includes('0.1.0-rc.6'), `version missing:\n${view}`)
  assert.ok(!view.includes('…'), `facts ellipsized:\n${view}`)
  // 100 >= 72: the whale mascot renders side-by-side with the facts.
  assert.ok(hasWhale(view), `whale missing:\n${view}`)
  // No physical row overflows the terminal width (ANSI-aware).
  for (const line of view.split('\n')) {
    assert.ok(visibleWidth(line) <= 100, `row overflows terminal width:\n${view}`)
  }
  // The full-width box frames the card.
  assert.ok(view.includes('╭'), `box top missing:\n${view}`)
  assert.ok(view.includes('╰'), `box bottom missing:\n${view}`)
  assert.ok(view.includes('│'), `box sides missing:\n${view}`)
})

test('theme switch repaints the welcome card: whale gradient stays, facts follow the palette', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  app.setWelcomeCard({ cwd: '/ws', sessionId: 'session-x', model: 'p/m', version: '0.0.0' })
  await vt.waitForRender()
  const lines = vt.getViewport()
  const whaleRow = lines.findIndex(line => WHALE_MARKERS.some(marker => line.includes(marker)))
  assert.ok(whaleRow >= 0, `welcome card missing:\n${lines.join('\n')}`)
  // The whale gradient is a fixed brand ramp: the first glyph of the
  // marker row (skipping the box's `│ ` prefix) paints one of the six
  // ramp colors (the variant is random).
  const whaleCol = lines[whaleRow]!.slice(2).search(/\S/) + 2
  const ramp = [0x63c7d1, 0x5dbbd4, 0x56afd7, 0x50a3d9, 0x4996da, 0x4389d8]
  const darkWhale = vt.getCellFgRgb(whaleRow, whaleCol)
  assert.ok(darkWhale !== undefined && ramp.includes(darkWhale), `whale must paint a brand ramp color, got ${darkWhale}:\n${lines.join('\n')}`)
  // The facts title is the welcome card's own row (the header also reads
  // "dsh-pi-tui", so exclude the 🐋 header row).
  const titleRow = lines.findIndex(line => line.includes('dsh-pi-tui') && !line.includes('🐋'))
  assert.ok(titleRow >= 0, `facts title missing:\n${lines.join('\n')}`)
  const titleCol = lines[titleRow]!.indexOf('dsh-pi-tui')
  assert.equal(vt.getCellFgRgb(titleRow, titleCol), 0xf5f5f5, 'dark title must be #F5F5F5 (textStrong)')
  app.applyTheme('light')
  await vt.waitForRender()
  // Facts follow the live palette; the whale gradient stays fixed (the
  // width cache must not freeze the old ANSI).
  assert.equal(vt.getCellFgRgb(titleRow, titleCol), 0x1a1a1a, 'light title must be #1A1A1A (textStrong)')
  assert.equal(vt.getCellFgRgb(whaleRow, whaleCol), darkWhale, 'whale gradient must survive the theme switch')
  app.stop()
})

test('fullscreen anchor offsets follow the welcome card height across layout breakpoints', async () => {
  const { vt, app } = startApp(100, 30)
  const messages = [
    { kind: 'user' as const, turn: 1, text: 'first user' },
    { kind: 'assistant' as const, turn: 1, text: 'first answer' },
    ...Array.from({ length: 20 }, (_, index) => ({ kind: 'assistant' as const, turn: index + 2, text: `tail ${index}` })),
  ]
  app.setWelcomeCard({ cwd: '/ws', sessionId: 'session-1', model: 'p/m', version: '0.1.0' })
  app.setTranscript(messages)
  app.setFullscreen(true)
  await viewport(vt)
  const anchor: TranscriptViewportAnchor = {
    scrollTop: 0,
    top: {
      turn: 5,
      rowKind: 'message',
      occurrence: 0,
      message: { kind: 'assistant', turn: 5, text: 'tail 3' },
      rowOffset: 0,
      viewportOffset: 0,
    },
  }
  // The anchored message must sit at the viewport top in EVERY layout: a
  // stale welcome height would shift the row mapping.
  const assertAnchored = async (label: string): Promise<void> => {
    assert.equal(app.restoreTranscriptViewportAnchor(anchor, 'top'), true)
    const view = await viewport(vt)
    assert.ok(view.includes('tail 3'), `${label} anchor message missing:\n${view}`)
    assert.ok(!view.includes('tail 2'), `${label} anchor must not leave the previous message at the top:\n${view}`)
  }
  await assertAnchored('wide')
  vt.resize(60, 30)
  await assertAnchored('stacked')
  vt.resize(23, 30)
  await assertAnchored('compact')
  app.stop()
})

test('hostile welcome-card facts never reach the TTY raw and stay one physical line each', async () => {
  const { vt, app, writes } = startAppWithWrites()
  const hostile = 'Evil\nName\r\nTabbed\tX\u001b]52;c;YXR0YWNr\u0007tail'
  const collapsed = 'Evil Name Tabbed   Xtail'
  // The card's facts are Session/model/preset/package metadata. `setWelcomeCard`
  // keeps the raw cwd as the workspace-root authority; only the DISPLAY values
  // may be projected.
  app.setWelcomeCard({
    cwd: `/root/${hostile}`,
    sessionId: hostile,
    model: `p/${hostile}`,
    version: hostile,
    preset: hostile,
  })
  const view = await viewport(vt)
  const stream = writes.join('')
  assert.ok(!stream.includes('YXR0YWNr'), `no OSC payload from welcome facts reaches the TTY:\n${view}`)
  assert.ok(!stream.includes('\u009b'), 'no raw C1 byte from welcome facts reaches the TTY')
  assert.ok(!stream.includes('\u001b]52'), 'no raw OSC introducer from welcome facts reaches the TTY')
  const plainView = view.replace(/\x1b\[[0-9;]*m/g, '')
  assert.ok(plainView.includes(collapsed), `the collapsed facts survive on one row:\n${plainView}`)
  app.stop()
})

test('live theme switch recolors every surface while the content stays identical', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  app.setStatus({ model: 'p/m', cwd: '/ws', branch: 'main', turns: 2, steps: 3 })
  app.setPlanMode(true)
  app.setTodoSummary([{ content: 'fix the theme', status: 'in_progress' }])
  app.setTasks([{ id: 'bash-1', label: 'review', status: 'running', kind: 'bash' }])
  app.setQueueItems([{ id: 'q1', text: 'hello', mode: 'followup' }])
  app.setWorking(true)
  await vt.waitForRender()
  // Locate the header row (contains the plan badge).
  const findRow = (needle: string): number => {
    const lines = vt.getViewport()
    const index = lines.findIndex(line => line.includes(needle))
    assert.ok(index !== -1, `row with ${needle} missing`)
    return index
  }
  const headerRow = findRow('[plan]')
  const badgeCol = (): number => vt.getViewport()[headerRow]!.indexOf('[plan]')
  // Dark palette: the plan badge renders with the dark warning token.
  assert.equal(vt.getCellFgRgb(headerRow, badgeCol()), 0xe8a838, 'dark plan badge must be #E8A838')
  app.applyTheme('light')
  await vt.waitForRender()
  assert.equal(vt.getCellFgRgb(headerRow, badgeCol()), 0x92660a, 'light plan badge must be #92660A')
  // Content is unchanged by the switch.
  const before = vt.getViewport().join('\n')
  app.applyTheme('dark')
  await vt.waitForRender()
  assert.equal(vt.getViewport().join('\n'), before, 'theme switch must not change content')
  // A custom palette applies too; unset tokens keep the base.
  app.applyPalette({ ...darkColors, primary: '#123456' })
  await vt.waitForRender()
  assert.equal(vt.getCellFgRgb(headerRow, badgeCol()), 0xe8a838, 'unset tokens keep the base palette')
  app.applyTheme('dark')
  app.setWorking(false)
  app.stop()
})

test('notices preserve their severity through repaint and retire on input or expiration', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { notifyDurationMs: 1000 })
  app.start()
  startedApps.add(app)
  app.notify('steering 2 messages')
  assert.ok((await viewport(vt)).includes('ℹ steering 2 messages'))
  app.notify('resume failed', 'error')
  assert.ok((await viewport(vt)).includes('✗ resume failed'))
  app.setTranscript([])
  assert.ok((await viewport(vt)).includes('✗ resume failed'))
  vt.sendInput('hello')
  vt.sendInput('\r')
  assert.ok(!(await viewport(vt)).includes('resume failed'))

  app.notify('transient note')
  assert.ok((await viewport(vt)).includes('ℹ transient note'))
  await vi.waitFor(async () => {
    assert.ok(!(await viewport(vt)).includes('transient note'))
  }, { timeout: 2000 })
})

test('a fixed-width task overlay fills its resolved width across screen, resize and theme changes', async () => {
  const { vt, app } = startApp(80, 24)
  const openBrowser = (): void => {
    app.openTaskBrowser(
      [{ value: 'job:1', label: 'bash · build', status: 'running', startedAt: Date.now(), group: 'jobs' }],
      () => 'close',
      () => {},
      { mode: 'full', header: 'tasks', width: 72, maxHeight: 16 },
    )
  }
  const assertRightEdge = (label: string, width = 72): void => {
    const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '')
    const lines = vt.getViewport().map(strip)
    const rowIndex = lines.findIndex(line => line.includes('bash · build'))
    assert.ok(rowIndex >= 0, `${label}: task row missing:\n${lines.join('\n')}`)
    let top = rowIndex
    while (top > 0 && !lines[top]!.includes('╭')) top -= 1
    let bottom = rowIndex
    while (bottom < lines.length - 1 && !lines[bottom]!.includes('╰')) bottom += 1
    const box = lines.slice(top, bottom + 1)
    const left = box[0]!.indexOf('╭')
    for (const line of box) {
      const expectedRight = line[left] === '╭' ? '╮' : line[left] === '╰' ? '╯' : '│'
      assert.equal(line[left + width - 1], expectedRight,
        `${label}: frame right edge must sit at column ${left + width - 1} (declared ${width}):\n${box.join('\n')}`)
    }
  }
  openBrowser()
  await vt.waitForRender()
  assertRightEdge('regular')
  for (const columns of [40, 120, 200, 80]) {
    vt.resize(columns, 24)
    await vt.waitForRender()
    assertRightEdge(`regular ${columns} columns`, Math.min(72, columns - 2))
  }
  // Fullscreen hides existing overlays (the surface migration clears the
  // stack), so the browser is opened again under the alt screen — the same
  // compositor contract applies there.
  app.setFullscreen(true)
  await vt.waitForRender()
  openBrowser()
  await vt.waitForRender()
  assertRightEdge('fullscreen')
  // Resize while the overlay is up: the frame re-renders at the new width.
  vt.resize(100, 30)
  await vt.waitForRender()
  assertRightEdge('post-resize')
  // Palette switches do not disturb the geometry.
  app.applyTheme('light')
  await vt.waitForRender()
  assertRightEdge('light theme')
  app.stop()
})

test('a narrow short terminal prefers Esc back over the Stop hint', async () => {
  const { vt, app } = startApp(80, 24)
  // One content row AND a width too small for `S stop · Esc back`: the full
  // hint word-wraps, and its first line is all Stop — the close/back verb
  // must win instead.
  vt.resize(20, 2)
  await vt.waitForRender()
  const view = (): string => vt.getViewport().join('\n')
  app.openOutputViewer({
    title: 'job detail',
    initial: 'body',
    refresh: () => 'body',
    onStop: () => {},
    canStop: () => true,
    closeHint: 'back',
  })
  await vt.waitForRender()
  assert.ok(view().includes('Esc back'), `the close/back verb must survive a narrow short terminal:\n${view()}`)
  assert.ok(!view().includes('stop'), `Stop must degrade away first:\n${view()}`)
  app.dispose()
})

test('overlay frame borders stay aligned when content is narrower than the panel', async () => {
  const { vt, app } = startApp(80, 24)
  app.openPicker(
    [
      { value: 's1', label: 'short label one' },
      { value: 's2', label: 'short label two' },
    ],
    () => {},
    () => {},
  )
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '')
  const lines = vt.getViewport().map(strip)
  // Locate the picker box around its first row, not the welcome card above it.
  const pickerRow = lines.findIndex(line => line.includes('short label one'))
  assert.ok(pickerRow >= 0, `picker row missing:\n${lines.join('\n')}`)
  let top = pickerRow
  while (top > 0 && !lines[top]!.includes('╭')) top -= 1
  let bottom = pickerRow
  while (bottom < lines.length - 1 && !lines[bottom]!.includes('╰')) bottom += 1
  const box = lines.slice(top, bottom + 1)
  assert.ok(box.length >= 4, `frame too small:\n${box.join('\n')}`)
  const widths = new Set(box.map(line => line.length))
  assert.equal(widths.size, 1, `frame rows must match the border width:\n${box.join('\n')}`)
})

test('the one-shot subagent viewer covers the editor, consumes input, and restores the draft on exit', async () => {
  const vt = new VirtualTerminal(80, 24)
  const submitted: string[] = []
  let singleEscapes = 0
  const app = new TuiApp(vt, {
    onSubmit: (text) => submitted.push(text),
    onExit: () => {},
    onSingleEscape: () => { singleEscapes += 1; return true },
  })
  app.start()

  startedApps.add(app)
  app.setDraft('my precious draft')
  await vt.waitForRender()
  app.setViewerMode({ parentSessionId: 'session-main', childSessionId: 'child-1', label: 'research', mode: 'one-shot', activity: 'running' })
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('viewing subagent: research — one-shot · read-only · Esc returns'), `placeholder missing:\n${view}`)
  // DECISION B (viewer UX plan §1.2): the header no longer badges the
  // viewer. The child identity lives in the subject bar, which follows the
  // COMMITTED display subject — a bare setViewerMode does not commit one.
  assert.ok(!view.includes('[viewing subagent'), `the retired header badge must never render:\n${view}`)
  // Typing goes nowhere, Enter does not submit, ↓ does not open anything.
  vt.sendInput('hello')
  vt.sendInput('\r')
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(!view.includes('hello'), `typed text leaked into the editor:\n${view}`)
  assert.ok(view.includes('viewing subagent: research'), `placeholder must survive keys:\n${view}`)
  assert.equal(submitted.length, 0, `Enter must not submit while viewing`)
  // The preserved draft is still the real draft.
  assert.equal(app.getDraft(), 'my precious draft')
  app.setTranscriptDetailExpanded(false)
  vt.sendInput('\x0f') // Ctrl+O remains a viewer transcript action
  await vt.waitForRender()
  assert.equal(app.isTranscriptDetailExpanded(), true)
  // Esc exits through onSingleEscape while the viewer is up.
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(singleEscapes, 1, `Esc must reach onSingleEscape while viewing`)
  // Leaving the viewer restores the draft and drops the badge.
  app.setViewerMode(undefined)
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('my precious draft'), `draft not restored:\n${view}`)
  assert.ok(!view.includes('[viewing subagent') && !view.includes('‹ back'), `the viewer identity survived leaving:\n${view}`)
  app.stop()
})

test('a nonCapturing overlay does not suppress the Host shortcut ladder (↓ Task Quick)', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
  })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  // B4-B: the admission needs the Quick projection alongside the badge.
  app.setQuickTaskItems([{ value: 'job:job-1', label: 'build', status: 'running', source: 'job' }])
  app.setTasks([{ id: 'job:1', label: 'build', status: 'running' }])
  await vt.waitForRender()
  // A nonCapturing notice owns no keyboard: the ↓ admission (focusedSeat
  // 'editor' + tasksActive + the Quick projection) must still reach the
  // resolver.
  app.showExtensionOverlay({ kind: 'text', spans: [{ text: 'HUD notice' }] }, { nonCapturing: true })
  await vt.waitForRender()
  vt.sendInput('\x1b[B') // down
  await vt.waitForRender()
  assert.equal(app.taskQuickFocusedForTest(), true, '↓ must enter Task Quick under a nonCapturing overlay')
  // B4-B: leave Quick before the capturing witness.
  vt.sendInput('\x1b')
  await vt.waitForRender()
  // A capturing overlay HOLDS the keyboard: the same ↓ belongs to it, so the
  // conditional affordance must be refused while it is focused.
  const capturing = app.showExtensionOverlay({ kind: 'text', spans: [{ text: 'modal notice' }] })
  await vt.waitForRender()
  assert.equal(app.focusSeatForTest(), 'overlay', 'the capturing overlay must own the seat')
  vt.sendInput('\x1b[B') // down
  await vt.waitForRender()
  assert.equal(app.taskQuickFocusedForTest(), false, 'a focused capturing overlay must own ↓')
  // Releasing it restores the editor's ↓ route.
  capturing.close()
  await vt.waitForRender()
  vt.sendInput('\x1b[B') // down
  await vt.waitForRender()
  assert.equal(app.taskQuickFocusedForTest(), true, '↓ must open Quick Tasks again once the capturing overlay closes')
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(app.taskQuickFocusedForTest(), false)
  vt.sendInput('\x06') // Ctrl+F opens transcript search despite the HUD
  await vt.waitForRender()
  assert.equal(app.isSearching(), true)
  app.stop()
})

test('the editor carries a terminal-prompt ❯ with continuation indent', async () => {
  const { vt, app } = startApp(80, 24)
  await vt.waitForRender()
  app.setDraft('line one\nline two')
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  const lines = view.split('\n')
  const promptRow = lines.findIndex(line => line.includes('❯ line one'))
  assert.ok(promptRow >= 0, `editor prompt row missing:\n${view}`)
  // The prompt reads exactly like the transcript's user messages: the ❯
  // leads the FIRST line, continuation lines indent under it and never
  // repeat the marker.
  assert.ok(lines[promptRow + 1]?.includes('line two'), `continuation row missing:\n${view}`)
  assert.ok(lines[promptRow + 1]!.startsWith('  '), `continuation must indent under the prompt:\n${view}`)
  assert.ok(!lines[promptRow + 1]!.includes('❯'), `continuation must not repeat the prompt:\n${view}`)
})

test('a scrolled draft drops the editor prompt (top row is a continuation)', async () => {
  const { vt, app } = startApp(80, 24)
  await vt.waitForRender()
  // 10 draft lines exceed the editor's 7 visible rows: the draft scrolls and
  // the fork paints an `↑ N more` indicator as the top border. The first
  // visible row is then a continuation, so no prompt may float on it.
  app.setDraft(Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n'))
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('↑'), `scrolled editor must show the ↑ indicator:\n${view}`)
  assert.equal((view.match(/❯/g) ?? []).length, 0, 'a scrolled draft must not show a floating prompt:\n${view}')
})
