/**
 * Mounted PiTui chrome, plan placeholder and screen transition contracts.
 * @module @xmoon76/dsh-pi-tui/experience.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'vitest'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

/** Re-vendor lifecycle follow-up P3: every TuiApp started in this file is
 * stopped after each test — the process's single-live-TUI slot (the
 * vendored keybindings are process-global) is held only by LIVE surfaces,
 * so a test that starts an app must not leak the slot into the next test
 * (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

function startApp(): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  return { vt, app }
}

async function viewport(vt: VirtualTerminal): Promise<string> {
  await vt.waitForRender()
  return vt.getViewport().join('\n')
}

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
