import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { createRenderingHarness } from '../support/rendering-harness.ts'
import { parseUserKeybindings } from '../../src/tui/keybindings/config.ts'
import { HostKeybindingManager } from '../../src/tui/keybindings/manager.ts'
import { KeybindingEditorPanel } from '../../src/tui/keybindings/ui/list.ts'
import { buildKeybindingEditorModel } from '../../src/tui/keybindings/ui/model.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { mountEmbeddedPage } from '../support/embedded-page-harness.ts'

/** Re-vendor lifecycle follow-up P3: every TuiApp started in this file is
 * stopped after each test — the process's single-live-TUI slot (the
 * vendored keybindings are process-global) is held only by LIVE surfaces,
 * so a test that starts an app must not leak the slot into the next test
 * (see src/tui/process-slot.ts). */
const { startedApps, disposeStartedApps, startApp, viewport, startAppWithWrites, clickCell } = createRenderingHarness()
afterEach(() => {
  disposeStartedApps()
})


test('askQuestions collects a single selection', async () => {
  const { vt, app } = startApp()
  const promise = app.askQuestions([{
    id: 'q1',
    question: 'Continue?',
    options: [{ label: 'Yes' }, { label: 'No' }],
  }])
  let view = await viewport(vt)
  assert.ok(view.includes('Continue?'), `question missing:\n${view}`)
  assert.ok(view.includes('[1] Yes'), `option missing:\n${view}`)
  vt.sendInput('2')
  await viewport(vt)
  vt.sendInput('\r')
  assert.deepEqual(await promise, [{ id: 'q1', selected: ['No'] }])
})

test('question dialog wraps long text, keeps descriptions on their own lines, and never ellipsizes', async () => {
  const { vt, app } = startApp()
  const longQuestion = 'AGENTS.md 硬规则「fire-and-forget 走 runDetached,禁止裸 void」与现状存在分歧,如何解决?这一句非常长,必须换行显示而不能被对话框截断。'
  const promise = app.askQuestions([{
    id: 'q1',
    question: longQuestion,
    options: [{ label: '方案 3:新增 runOwned', description: '新增 runOwned(label, task, { onResult, onCancel, onError }) 用于 result-consuming 主流程,这段描述同样很长需要换行' }],
  }])
  const view = await viewport(vt)
  // The full question text must be visible (wrapped, never ellipsized).
  assert.ok(view.includes('对话框截断'), `question text truncated:\n${view}`)
  assert.ok(!view.includes('…'), `question dialog ellipsized content:\n${view}`)
  // The description renders on its own wrapped line, not crammed after the label.
  const lines = view.split('\n')
  const labelIdx = lines.findIndex(line => line.includes('方案 3:新增 runOwned'))
  assert.ok(labelIdx >= 0, `option label missing:\n${view}`)
  assert.ok(lines[labelIdx + 1]?.includes('新增 runOwned(label'), `description not on its own line:\n${view}`)
  assert.ok(!lines[labelIdx]!.includes('result-consuming 主流程'), `description crammed on the label row:\n${view}`)
  await vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
})

test('question dialog docks in the editor seat at full width above the footer', async () => {
  // Issue #3 follow-up: the dialog used to be a centered 85%-wide × 26-row
  // modal that covered the whole transcript on common terminals. It now
  // spans the full terminal width and sits in the EDITOR SEAT (kimi's
  // mountEditorReplacement), with the footer (status line) still visible
  // BELOW it.
  const { vt, app } = startApp(160)
  app.setStatus({ model: 'my-model', cwd: 'c' })
  const promise = app.askQuestions([{ id: 'q1', question: 'Pick', options: [{ label: 'A' }] }])
  const view = await viewport(vt)
  const lines = view.split('\n')
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  const qIdx = lines.findIndex(line => strip(line).includes('Pick'))
  assert.ok(qIdx >= 0, `question missing:\n${view}`)
  let topIdx = -1
  let bottomIdx = -1
  for (let i = qIdx; i >= 0; i--) {
    const s = strip(lines[i] ?? '')
    if (s.includes('╭') && s.includes('╮')) { topIdx = i; break }
  }
  for (let i = qIdx; i < lines.length; i++) {
    const s = strip(lines[i] ?? '')
    if (s.includes('╰') && s.includes('╯')) { bottomIdx = i; break }
  }
  assert.ok(topIdx >= 0 && bottomIdx >= 0, `question frame missing:\n${view}`)
  // Full width: the border spans all 160 columns.
  const top = strip(lines[topIdx]!)
  assert.equal(top.lastIndexOf('╮') - top.indexOf('╭') + 1, 160, `frame must span the full 160 cols:\n${view}`)
  // The dialog is docked at the bottom, not centered: its bottom border sits
  // immediately above the footer's first row.
  const footerIdx = lines.findIndex(line => strip(line).includes('my-model'))
  assert.ok(footerIdx >= 0, `footer missing:\n${view}`)
  assert.equal(bottomIdx + 1, footerIdx, `dialog bottom border must sit directly above the footer:\n${view}`)
  assert.ok(topIdx > 0, `dialog must not start at row 0 (docked, not centered):\n${view}`)
  await vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
})

/** Measure the question frame's span (bottom border row - top border row + 1).
 * The question frame is the BOTTOM-MOST frame in the viewport (the editor
 * seat sits above the footer); frames above it (welcome card, header) are
 * ignored. Returns -1 when no frame is found. */
function questionFrameSpan(view: string): number {
  const lines = view.split('\n')
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  let top = -1
  let bottom = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    const s = strip(lines[i] ?? '')
    if (bottom === -1 && s.includes('╰') && s.includes('╯')) bottom = i
    if (top === -1 && s.includes('╭') && s.includes('╮')) top = i
    if (top !== -1 && bottom !== -1) break
  }
  return top >= 0 && bottom >= 0 ? bottom - top + 1 : -1
}

test('the question dialog height cap tracks the terminal height', async () => {
  // The cap is 60% of the terminal height (8..24 content rows + 2 borders).
  // The fixture must FILL the budget (7 long-description options), and the
  // assertion measures the question frame's ACTUAL span — a short question
  // renders fewer rows and proves nothing about the cap.
  const cases: Array<[number, number]> = [[16, 10], [24, 14], [40, 24], [60, 26]]
  for (const [rows, maxSpan] of cases) {
    const vt = new VirtualTerminal(100, rows)
    const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
    app.start()

    startedApps.add(app)
    const promise = app.askQuestions([{
      id: 'q1',
      question: 'Pick one',
      options: Array.from({ length: 7 }, (_, i) => ({
        label: `Option ${i + 1}`,
        description: 'd'.repeat(800),
      })),
    }])
    const view = await viewport(vt)
    const span = questionFrameSpan(view)
    assert.ok(span > 4, `dialog missing at ${rows} rows:\n${view}`)
    assert.ok(span <= maxSpan, `dialog span ${span} > ${maxSpan} at ${rows} rows:\n${view}`)
    assert.ok(view.includes('→'), `pointer pushed out at ${rows} rows:\n${view}`)
    assert.ok(view.includes('esc cancel'), `hint pushed out at ${rows} rows:\n${view}`)
    assert.ok(view.includes('more lines'), `truncation marker missing at ${rows} rows:\n${view}`)
    await vt.sendInput('\x1b')
    await assert.rejects(promise, /cancelled/)
    // Re-vendor lifecycle follow-up P3: the process slot is released only
    // by the FINAL dispose — dispose this iteration's app before the next
    // case starts (a stopped-but-alive app still owns the slot).
    app.dispose()
  }
})

test('long descriptions cannot hide the highlighted option while moving the cursor', async () => {
  const { vt, app } = startApp()
  // Review repro: 7 options, each with an ~800-char description. Rows above
  // the cursor used to consume the whole option budget, so after a few Downs
  // the page showed only the rows above the cursor and the `→` pointer
  // vanished. The current option's label is anchored: every step must show
  // the pointer.
  const promise = app.askQuestions([{
    id: 'q1',
    question: 'Pick one',
    options: Array.from({ length: 7 }, (_, i) => ({
      label: `Option ${i + 1}`,
      description: 'd'.repeat(800),
    })),
  }])
  for (let step = 0; step < 6; step++) {
    const view = await viewport(vt)
    assert.ok(view.includes('→'), `highlighted option vanished at step ${step}:\n${view}`)
    assert.ok(view.includes('esc cancel'), `hint vanished at step ${step}:\n${view}`)
    vt.sendInput('\x1b[B') // Down
  }
  const view = await viewport(vt)
  assert.ok(view.includes('→'), `highlighted option vanished after the final Down:\n${view}`)
  await vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
})

test('the highlighted question option stays visible at narrow terminal widths', async () => {
  for (const width of [50, 60, 70]) {
    const { vt, app } = startApp(width)
    const promise = app.askQuestions([{
      id: 'q1',
      question: 'Pick one',
      options: Array.from({ length: 7 }, (_, i) => ({
        label: `Option ${i + 1}`,
        description: 'd'.repeat(800),
      })),
    }])
    for (let step = 0; step < 7; step++) {
      const view = await viewport(vt)
      assert.ok(view.includes('→'), `highlighted option vanished at width ${width}, step ${step}:\n${view}`)
      if (step < 6) vt.sendInput('\x1b[B')
    }
    vt.sendInput('\x1b')
    await assert.rejects(promise, /cancelled/)
    // Re-vendor lifecycle follow-up P3: the process slot is released only
    // by the FINAL dispose — dispose this iteration's app before the next
    // width starts (a stopped-but-alive app still owns the slot).
    app.dispose()
  }
})

test('review page stays inside the dialog: the hint survives long answers', async () => {
  const { vt, app } = startApp()
  // Review repro: 3 questions, each ~900 chars, answered — the old review
  // page wrapped every question/answer unbudgeted (54+ rows) and the overlay
  // clipped the action row at row 53. The budgeted review page must keep the
  // hint visible no matter how long the answers are; the Submit/Cancel
  // two-choice row is gone (plan item 4 — Enter submits, Esc cancels).
  const longQuestion = 'q'.repeat(900)
  const promise = app.askQuestions([
    { id: 'q1', question: longQuestion, options: [{ label: 'A' }] },
    { id: 'q2', question: longQuestion, options: [{ label: 'B' }] },
    { id: 'q3', question: longQuestion, options: [{ label: 'C' }] },
  ])
  await viewport(vt)
  vt.sendInput('1')
  await viewport(vt)
  vt.sendInput('\x1b[C') // → next question
  await viewport(vt)
  vt.sendInput('1')
  await viewport(vt)
  vt.sendInput('\x1b[C') // → next question
  await viewport(vt)
  vt.sendInput('1')
  await viewport(vt)
  vt.sendInput('\x1b[C') // → review page
  const view = await viewport(vt)
  assert.ok(view.includes('Review your answer before submit'), `review page missing:\n${view}`)
  assert.ok(!view.includes('○ Submit') && !view.includes('✓ Submit'), `the old Submit stage tab is gone:\n${view}`)
  assert.ok(!view.includes('Cancel'), `the two-choice Cancel action is gone:\n${view}`)
  assert.ok(view.includes('esc cancel'), `hint missing:\n${view}`)
  await vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
})

test('a long unbroken question detail is row-budgeted so the hint stays visible and options stay reachable', async () => {
  const { vt, app } = startApp()
  // 3000 chars on ONE line: without a physical-row budget this wraps to
  // dozens of rows and pushes the options + hint out of the dialog.
  const longDetail = 'x'.repeat(3000)
  const promise = app.askQuestions([{
    id: 'q1',
    question: 'Pick a side',
    detail: longDetail,
    options: [{ label: 'Alpha' }, { label: 'Beta' }],
  }])
  let view = await viewport(vt)
  // The unified scrollport shows the TOP of the page: the wrapped detail
  // fills the region and the options sit below the fold — but the hint stays
  // pinned and the marker proves the content continues.
  assert.ok(!view.includes('Alpha'), `options must sit below the fold while the detail fills the region:\n${view}`)
  assert.ok(view.includes('esc cancel'), `hint pushed out of the dialog:\n${view}`)
  assert.ok(view.includes('more lines') || view.includes('more content hidden'), `truncation marker missing:\n${view}`)
  // PageDown reaches the options — nothing is unreachable on a small screen.
  for (let page = 0; page < 6 && !view.includes('Alpha'); page++) {
    vt.sendInput('\x1b[6~')
    await vt.waitForRender()
    view = await viewport(vt)
  }
  assert.ok(view.includes('Alpha'), `options unreachable by scrolling:\n${view}`)
  await vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
})

test('an active question re-budgets when the terminal resizes', async () => {
  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  const promise = app.askQuestions([{
    id: 'q1',
    question: 'Pick one',
    options: Array.from({ length: 7 }, (_, i) => ({
      label: `Option ${i + 1}`,
      description: 'd'.repeat(800),
    })),
  }])
  let view = await viewport(vt)
  assert.ok(questionFrameSpan(view) <= 24, `dialog must fit 24 rows at 40 rows:\n${view}`)
  vt.resize(100, 16)
  view = await viewport(vt)
  const span = questionFrameSpan(view)
  assert.ok(span <= 10, `dialog must re-budget to 10 rows after resize (span ${span}):\n${view}`)
  assert.ok(view.includes('→'), `pointer lost after resize:\n${view}`)
  assert.ok(view.includes('esc cancel'), `hint lost after resize:\n${view}`)
  await vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
})

test('a queued question budgets against the terminal height at presentation', async () => {
  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  const first = app.askQuestions([{ id: 'q1', question: 'First?', options: [{ label: 'A' }] }])
  const second = app.askQuestions([{ id: 'q2', question: 'Second?', options: [
    ...Array.from({ length: 7 }, (_, i) => ({ label: `Option ${i + 1}`, description: 'd'.repeat(800) })),
  ] }])
  await viewport(vt)
  // Resize while the FIRST flow is active: the queued flow must present at
  // the CURRENT height, not the height captured at askQuestions time.
  vt.resize(100, 16)
  await viewport(vt)
  vt.sendInput('1')
  await viewport(vt)
  vt.sendInput('\r')
  await first
  const view = await viewport(vt)
  assert.ok(view.includes('Second?'), `queued question must take the seat:\n${view}`)
  const span = questionFrameSpan(view)
  assert.ok(span <= 10, `queued dialog must budget at the current height (span ${span}):\n${view}`)
  assert.ok(view.includes('esc cancel'), `hint lost:\n${view}`)
  await vt.sendInput('\x1b')
  await assert.rejects(second, /cancelled/)
})

test('the previous assistant reply stays visible above the question dialog', async () => {
  const { vt, app } = startApp()
  app.setTranscript([{ kind: 'assistant', turn: 0, text: 'Here is the plan I propose: step one, step two, step three.' }])
  const promise = app.askQuestions([{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }])
  const view = await viewport(vt)
  assert.ok(view.includes('Here is the plan I propose'), `reply hidden behind the dialog:\n${view}`)
  assert.ok(view.includes('Proceed?'), `question missing:\n${view}`)
  await vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
})

test('question dialog invariants hold under saturated chrome', async () => {
  // Busy indicator + queue + todo + dock content are pinned rows above the
  // seat; the dialog must keep its own invariants (height cap, pointer,
  // hint) even when the transcript is squeezed out entirely. Transcript
  // visibility is best-effort — it is NOT asserted here.
  const { vt, app } = startApp()
  app.setTodoSummary([
    { content: 'todo one', status: 'in_progress' },
    { content: 'todo two', status: 'pending' },
  ])
  app.setTasks([{ id: 't1', label: 'sleep 10', status: 'running' }])
  const promise = app.askQuestions([{
    id: 'q1',
    question: 'Pick one',
    options: Array.from({ length: 7 }, (_, i) => ({
      label: `Option ${i + 1}`,
      description: 'd'.repeat(800),
    })),
  }])
  const view = await viewport(vt)
  const span = questionFrameSpan(view)
  assert.ok(span <= 14, `dialog overflowed under chrome (span ${span}):\n${view}`)
  assert.ok(view.includes('→'), `pointer pushed out under chrome:\n${view}`)
  assert.ok(view.includes('esc cancel'), `hint pushed out under chrome:\n${view}`)
  await vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
})

test('a question flow preserves the editor draft across cancel', async () => {
  const { vt, app } = startApp()
  app.setDraft('my precious draft')
  const promise = app.askQuestions([{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] }])
  await viewport(vt)
  vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
  // The SAME editor instance swaps back into the seat — the draft survives.
  assert.equal(app.getDraft(), 'my precious draft')
})

test('aborting a question restores the editor without any key input', async () => {
  const { vt, app } = startApp()
  const controller = new AbortController()
  const promise = app.askQuestions([{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] }], controller.signal)
  let view = await viewport(vt)
  assert.ok(view.includes('Proceed?'), `question missing:\n${view}`)
  // The AbortSignal path never passes through handleQuestionKey's repaint:
  // the settle must request the repaint itself.
  controller.abort()
  await assert.rejects(promise, /cancelled/)
  view = await viewport(vt)
  assert.ok(!view.includes('Proceed?'), `stale question frame after abort:\n${view}`)
})

test('a question flow suspends the settings panel and restores it on settle', async () => {
  const { vt, app } = startApp()
  app.openSettings(
    [{ id: 'a', label: 'Settings row A', description: 'desc', currentValue: '' }],
    () => {},
    () => {},
  )
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  let view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('Settings row A'), `settings missing before question:\n${view}`)
  const promise = app.askQuestions([{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] }])
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('Proceed?'), `question missing:\n${view}`)
  assert.ok(!view.includes('Settings row A'), `settings must be suspended while the question is up:\n${view}`)
  // The question is answerable while the settings panel is hidden.
  vt.sendInput('1')
  await vt.waitForRender()
  vt.sendInput('\r')
  assert.deepEqual(await promise, [{ id: 'q1', selected: ['Yes'] }])
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('Settings row A'), `settings must return after the question:\n${view}`)
})

test('an approval arriving during a question is suspended and revealed in order', async () => {
  const { vt, app } = startApp()
  app.openSettings(
    [{ id: 'a', label: 'Settings row A', description: 'desc', currentValue: '' }],
    () => {},
    () => {},
  )
  await vt.waitForRender()
  const question = app.askQuestions([{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] }])
  await vt.waitForRender()
  const approval = app.showApprovalPrompt({ toolName: 'bash', reason: 'run a command' })
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  let view = vt.getViewport().map(strip).join('\n')
  assert.ok(!view.includes('Approve bash?'), `approval must stay hidden under the question:\n${view}`)
  // Settle the question: the approval appears (it was created while the
  // question owned the modal front), the settings stay hidden beneath it.
  vt.sendInput('1')
  await vt.waitForRender()
  vt.sendInput('\r')
  await question
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('Approve bash?'), `approval must appear after the question:\n${view}`)
  assert.ok(!view.includes('Settings row A'), `settings must stay hidden under the approval:\n${view}`)
  // Rejecting the approval restores the settings beneath it.
  vt.sendInput('n')
  assert.equal(await approval, 'rejected')
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('Settings row A'), `settings must return after the approval:\n${view}`)
})

test('closing a suspended overlay during a question must not revive it', async () => {
  const { vt, app } = startApp()
  const close = app.openSettings(
    [{ id: 'a', label: 'Settings row A', description: 'desc', currentValue: '' }],
    () => {},
    () => {},
  )
  await vt.waitForRender()
  const promise = app.askQuestions([{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] }])
  await vt.waitForRender()
  // Close the suspended settings programmatically while the question is up.
  close()
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  let view = vt.getViewport().map(strip).join('\n')
  assert.ok(!view.includes('Settings row A'), `settings must stay hidden:\n${view}`)
  // Settling the question must NOT revive the closed overlay.
  vt.sendInput('1')
  await vt.waitForRender()
  vt.sendInput('\r')
  await promise
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(!view.includes('Settings row A'), `a closed overlay must not revive after the question:\n${view}`)
})

test('the embedded keybindings page keeps its query/detail and its ONE last-row bar', async () => {
  // The page is the same Settings body: the root owns the chrome, the page owns
  // its query/detail state and ends on exactly ONE semantic bar. The standalone
  // cap (rows - 4) still bounds the page unless the parent grant is smaller.
  const { app } = startApp(120, 40)
  const vt = new VirtualTerminal(120, 40)
  const manager = new HostKeybindingManager()
  const parsed = parseUserKeybindings(undefined)
  manager.setUserConfiguration(parsed)
  const model = buildKeybindingEditorModel(manager, parsed)
  const panel = new KeybindingEditorPanel({
    model,
    onClose: () => {},
    runMutation: () => {},
    maxRows: () => app.keybindingEditorMaxRows(),
  })
  const mount = mountEmbeddedPage(vt, panel)
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  try {
    await vt.waitForRender()
    let lines = vt.getViewport().map(strip)
    assert.match(lines[lines.length - 1]!, /Back \[Esc\]/, 'the page bar must be the physical last row')
    assert.ok(!lines.some(line => line.includes('╭') || line.includes('╰')), 'the page paints no overlay Frame')
    assert.ok(panel.render(84).length <= app.keybindingEditorMaxRows(), 'the standalone cap still bounds the page')
    // Search/navigation still works end to end.
    for (const character of 'submit') {
      vt.sendInput(character)
      await vt.waitForRender()
    }
    lines = vt.getViewport().map(strip)
    assert.ok(lines.some(line => line.includes('Search: submit')), `the query must render:\n${lines.join('\n')}`)
    vt.sendInput('\r')
    await vt.waitForRender()
    lines = vt.getViewport().map(strip)
    assert.ok(lines.some(line => line.includes('Action ID:')), `the detail must open:\n${lines.join('\n')}`)
    vt.sendInput('\x1b')
    await vt.waitForRender()
    lines = vt.getViewport().map(strip)
    assert.ok(lines.some(line => line.includes('Search: submit')), `the query must survive the return:\n${lines.join('\n')}`)
  } finally {
    mount.close()
    manager.dispose()
  }
})

test('a question renders and restores inside fullscreen', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  const promise = app.askQuestions([{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] }])
  const view = await viewport(vt)
  assert.ok(view.includes('Proceed?'), `question missing in fullscreen:\n${view}`)
  vt.sendInput('1')
  await vt.waitForRender()
  vt.sendInput('\r')
  assert.deepEqual(await promise, [{ id: 'q1', selected: ['Yes'] }])
  await vt.waitForRender()
  const after = await viewport(vt)
  assert.ok(!after.includes('Proceed?'), `stale question frame in fullscreen:\n${after}`)
})

test('setFullscreen during an active question keeps the question mounted', async () => {
  const { vt, app } = startApp()
  const promise = app.askQuestions([{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] }])
  await vt.waitForRender()
  // Direct toggle (not reachable through Ctrl+F — question input wins — but
  // the public method must not crash or lose the question).
  app.setFullscreen(true)
  let view = await viewport(vt)
  assert.ok(view.includes('Proceed?'), `question must survive the toggle:\n${view}`)
  vt.sendInput('1')
  await vt.waitForRender()
  vt.sendInput('\r')
  assert.deepEqual(await promise, [{ id: 'q1', selected: ['Yes'] }])
  await vt.waitForRender()
  app.setFullscreen(false)
  view = await viewport(vt)
  assert.ok(!view.includes('Proceed?'), `stale question frame after leaving fullscreen:\n${view}`)
})

test('fullscreen toggle clears the overlay tracking graph (no stale handles)', async () => {
  // The toggle destroys the OLD screen's overlays — including ones suspended
  // under an active question. The tracking graph (overlayHandles,
  // overlayDependents, the question's suspension set) must be cleared at the
  // toggle. This is a GRAPH assertion: stale handles are behaviorally
  // invisible (settleQuestions guards revival with overlayHandles.has()), so
  // a screen-output test cannot distinguish the leak from the fix — only the
  // graph sizes can.
  const { vt, app } = startApp()
  app.openSettings(
    [{ id: 'a', label: 'Settings row A', description: 'desc', currentValue: '' }],
    () => {},
    () => {},
  )
  await vt.waitForRender()
  const promise = app.askQuestions([{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] }])
  await vt.waitForRender()
  // Before the toggle: the settings overlay is suspended under the question.
  assert.deepEqual(app.overlayGraphState(), { handles: 1, dependents: 0, suspended: 1 })
  app.setFullscreen(true)
  let view = await viewport(vt)
  assert.ok(view.includes('Proceed?'), `question must survive the toggle:\n${view}`)
  // After the toggle: the destroyed overlays leave NO dead handles behind
  // (this assertion fails on the pre-fix code, which kept stale
  // overlayDependents / suspendedOverlays entries across the toggle).
  assert.deepEqual(app.overlayGraphState(), { handles: 0, dependents: 0, suspended: 0 })
  // Settle the question: the destroyed settings must not revive.
  vt.sendInput('1')
  await vt.waitForRender()
  vt.sendInput('\r')
  assert.deepEqual(await promise, [{ id: 'q1', selected: ['Yes'] }])
  await vt.waitForRender()
  assert.deepEqual(app.overlayGraphState(), { handles: 0, dependents: 0, suspended: 0 })
  view = await viewport(vt)
  assert.ok(!view.includes('Settings row A'), `destroyed settings must not revive:\n${view}`)
})

/** Long detail: distinct lines that fit one row at width 100 (the app-level
 * fixtures run at 100 cols) — a deterministic scrollport fixture. */
function longDetailLines(n: number): string {
  return Array.from({ length: n }, (_, i) => `detail-${String(i).padStart(2, '0')} ` + 'y'.repeat(70)).join('\n')
}

test('the question body scrolls with PageUp/PageDown', async () => {
  const { vt, app } = startApp()
  const promise = app.askQuestions([{
    id: 'q1',
    question: 'Pick a side',
    detail: longDetailLines(60),
    options: [{ label: 'Alpha' }, { label: 'Beta' }],
  }])
  let view = await viewport(vt)
  assert.ok(view.includes('detail-00'), `top content missing:\n${view}`)
  assert.ok(view.includes('↓ '), `down marker missing:\n${view}`)
  assert.ok(!view.includes('detail-09'), `deep content must be clipped compact:\n${view}`)
  vt.sendInput('\x1b[6~') // PageDown
  await vt.waitForRender()
  view = await viewport(vt)
  assert.ok(!view.includes('detail-00'), `top content must scroll away:\n${view}`)
  assert.ok(view.includes('↑ '), `up marker missing after scrolling:\n${view}`)
  vt.sendInput('\x1b[5~') // PageUp
  await vt.waitForRender()
  view = await viewport(vt)
  assert.ok(view.includes('detail-00'), `PageUp must return to the top:\n${view}`)
  await vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
})

test('e expands the question panel and collapses it back', async () => {
  const { vt, app } = startApp()
  const promise = app.askQuestions([{
    id: 'q1',
    question: 'Pick a side',
    detail: longDetailLines(60),
    options: [{ label: 'Alpha' }, { label: 'Beta' }],
  }])
  let view = await viewport(vt)
  const compactSpan = questionFrameSpan(view)
  assert.ok(compactSpan <= 14, `compact panel must respect the 60% cap (span ${compactSpan}):\n${view}`)
  assert.ok(!view.includes('detail-09'), `deep content must be clipped compact:\n${view}`)
  vt.sendInput('e')
  await vt.waitForRender()
  view = await viewport(vt)
  const expandedSpan = questionFrameSpan(view)
  assert.ok(expandedSpan > compactSpan, `expand must grow the panel (${compactSpan} -> ${expandedSpan}):\n${view}`)
  assert.ok(expandedSpan <= 20, `expanded panel must respect the 80% cap (span ${expandedSpan}):\n${view}`)
  assert.ok(view.includes('detail-09'), `expand must reveal deeper content:\n${view}`)
  // The pointer follows the cursor: moving it scrolls the option (with its
  // description) into the viewport — the pointer never gets stranded
  // off-screen while paging the unified scrollport.
  vt.sendInput('j')
  await vt.waitForRender()
  view = await viewport(vt)
  assert.ok(view.includes('→'), `pointer must follow the cursor into view:\n${view}`)
  vt.sendInput('e')
  await vt.waitForRender()
  view = await viewport(vt)
  assert.equal(questionFrameSpan(view), compactSpan, `collapse must restore the panel size:\n${view}`)
  await vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
})

test('e reveals cut option descriptions on a small screen', async () => {
  // Regression: on a 24-row terminal with a SHORT body, option descriptions
  // were cut by the window budget and 'e' no-oped (its guard only looked at
  // the BODY overflow) — descriptions were unreachable. 'e' must now grow
  // the panel and let the extra rows flow to the option window.
  const { vt, app } = startApp()
  const promise = app.askQuestions([{
    id: 'q1',
    question: 'Pick a side',
    options: Array.from({ length: 4 }, (_, i) => ({
      label: `Option ${i + 1}`,
      description: 'x'.repeat(700) + `TAIL${i}`,
    })),
  }])
  let view = await viewport(vt)
  assert.ok(view.includes('more lines'), `descriptions must be cut compact:\n${view}`)
  assert.ok(!view.includes('TAIL0'), `description tail must be hidden compact:\n${view}`)
  const compactSpan = questionFrameSpan(view)
  vt.sendInput('e')
  await vt.waitForRender()
  view = await viewport(vt)
  const expandedSpan = questionFrameSpan(view)
  assert.ok(expandedSpan > compactSpan, `e must grow the panel (${compactSpan} -> ${expandedSpan}):\n${view}`)
  assert.ok(view.includes('TAIL0'), `e must reveal the cut description:\n${view}`)
  assert.ok(view.includes('→'), `pointer must survive expand:\n${view}`)
  vt.sendInput('e')
  await vt.waitForRender()
  view = await viewport(vt)
  assert.equal(questionFrameSpan(view), compactSpan, `collapse must restore the panel size:\n${view}`)
  await vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
})

test('a question resize refreshes the click geometry in both dimensions', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  const promise = app.askQuestions([{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] }])
  let view = await viewport(vt)
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  const yesRow = (): number => view.split('\n').findIndex(line => strip(line).includes('[1] Yes'))
  assert.ok(yesRow() >= 0, `option row missing:\n${view}`)
  vt.resize(120, 30)
  await vt.waitForRender()
  view = await viewport(vt)
  const movedIdx = view.split('\n').findIndex(line => strip(line).includes('[1] Yes'))
  assert.ok(movedIdx >= 0, `option row missing after resize:\n${view}`)
  clickCell(vt, 10, movedIdx)
  await vt.waitForRender()
  view = await viewport(vt)
  assert.ok(view.includes('Review your answer before submit'), `a post-resize click must select the option:\n${view}`)
  await vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
})

test('a fullscreen click on the body scroll marker expands the panel', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  const promise = app.askQuestions([{
    id: 'q1',
    question: 'Pick a side',
    detail: longDetailLines(60),
    options: [{ label: 'Alpha' }],
  }])
  let view = await viewport(vt)
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  const lines = view.split('\n')
  const markerIdx = lines.findIndex(line => strip(line).includes('↓ '))
  assert.ok(markerIdx >= 0, `scroll marker missing:\n${view}`)
  const compactSpan = questionFrameSpan(view)
  clickCell(vt, 10, markerIdx)
  await vt.waitForRender()
  view = await viewport(vt)
  const expandedSpan = questionFrameSpan(view)
  assert.ok(expandedSpan > compactSpan, `marker click must expand the panel (${compactSpan} -> ${expandedSpan}):\n${view}`)
  await vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
})

test('a fullscreen click toggles a multi-select option', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  const promise = app.askQuestions([{
    id: 'q1',
    question: 'Pick some',
    multiSelect: true,
    options: [{ label: 'A' }, { label: 'B' }],
  }])
  let view = await viewport(vt)
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  const aIdx = view.split('\n').findIndex(line => strip(line).includes('[ ] A'))
  assert.ok(aIdx >= 0, `option A row missing:\n${view}`)
  clickCell(vt, 10, aIdx)
  await vt.waitForRender()
  view = await viewport(vt)
  assert.ok(view.includes('[✓] A'), `click must toggle A on:\n${view}`)
  const bIdx = view.split('\n').findIndex(line => strip(line).includes('[ ] B'))
  assert.ok(bIdx >= 0, `option B row missing:\n${view}`)
  clickCell(vt, 10, bIdx)
  await vt.waitForRender()
  view = await viewport(vt)
  assert.ok(view.includes('[✓] B'), `click must toggle B on:\n${view}`)
  // Multi-select stays on the question; the second click on A toggles it off.
  const aOn = view.split('\n').findIndex(line => strip(line).includes('[✓] A'))
  clickCell(vt, 10, aOn)
  await vt.waitForRender()
  view = await viewport(vt)
  assert.ok(view.includes('[ ] A'), `click must toggle A back off:\n${view}`)
  await vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
})

test('a fullscreen click on the "Type something." row enters free-text mode', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  const promise = app.askQuestions([{ id: 'q1', question: 'Pick', options: [{ label: 'A' }] }])
  let view = await viewport(vt)
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  const otherIdx = view.split('\n').findIndex(line => strip(line).includes('Type something.'))
  assert.ok(otherIdx >= 0, `free-text row missing:\n${view}`)
  clickCell(vt, 10, otherIdx)
  await vt.waitForRender()
  // Free-text mode is active: typed text lands in the row's real Input.
  vt.sendInput('custom answer')
  await vt.waitForRender()
  view = await viewport(vt)
  assert.ok(view.includes('custom answer'), `typed text must land in the free-text row:\n${view}`)
  // A second click on the SAME row must not reset the in-progress text.
  const editIdx = view.split('\n').findIndex(line => strip(line).includes('custom answer'))
  clickCell(vt, 10, editIdx)
  await vt.waitForRender()
  view = await viewport(vt)
  assert.ok(view.includes('custom answer'), `re-click must not discard the typed text:\n${view}`)
  // Esc leaves free-text mode (a second Esc cancels the flow).
  await vt.sendInput('\x1b')
  await vt.waitForRender()
  await vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
})

test('askQuestions toggles multi-select options', async () => {
  const { vt, app } = startApp()
  const promise = app.askQuestions([{
    id: 'q1',
    question: 'Pick some',
    multiSelect: true,
    options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }],
  }])
  await viewport(vt)
  vt.sendInput('1')
  await viewport(vt)
  vt.sendInput('3')
  await viewport(vt)
  vt.sendInput('1') // toggle A off again
  await viewport(vt)
  vt.sendInput('2') // toggle B on
  await viewport(vt)
  // Multi-select digits toggle; → pages to the review page, Enter submits.
  vt.sendInput('\x1b[C')
  await viewport(vt)
  vt.sendInput('\r')
  assert.deepEqual(await promise, [{ id: 'q1', selected: ['C', 'B'] }])
})

test('askQuestions collects free text for option-less questions', async () => {
  const { vt, app } = startApp()
  const promise = app.askQuestions([{ id: 'q1', question: 'Your name?' }])
  await viewport(vt)
  vt.sendInput('alice')
  vt.sendInput('\r') // commit the typed answer
  await viewport(vt)
  vt.sendInput('\r') // review page: submit the batch
  assert.deepEqual(await promise, [{ id: 'q1', selected: [], custom: 'alice' }])
})

test('askQuestions walks through multiple questions', async () => {
  const { vt, app } = startApp()
  const promise = app.askQuestions([
    { id: 'q1', question: 'First?', options: [{ label: 'A' }] },
    { id: 'q2', question: 'Second?', options: [{ label: 'B' }, { label: 'C' }] },
  ])
  let view = await viewport(vt)
  assert.ok(view.includes('First?'), `first question missing:\n${view}`)
  // A single-select Enter advances immediately (Web parity).
  vt.sendInput('1')
  await viewport(vt)
  view = await viewport(vt)
  assert.ok(view.includes('Second?'), `second question missing:\n${view}`)
  vt.sendInput('2')
  await viewport(vt)
  // The review page: Enter submits the whole batch.
  vt.sendInput('\r')
  assert.deepEqual(await promise, [
    { id: 'q1', selected: ['A'] },
    { id: 'q2', selected: ['C'] },
  ])
})

test('esc cancels an askQuestions flow with a rejection', async () => {
  const { vt, app } = startApp()
  const promise = app.askQuestions([{ id: 'q1', question: 'Continue?', options: [{ label: 'Yes' }] }])
  await viewport(vt)
  vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
})

test('a queued askQuestions flow aborted while waiting rejects without ever showing', async () => {
  const { vt, app } = startApp()
  const first = app.askQuestions([{ id: 'q1', question: 'First?', options: [{ label: 'A' }] }])
  const controller = new AbortController()
  const second = app.askQuestions([{ id: 'q2', question: 'Second?', options: [{ label: 'B' }] }], controller.signal)
  await viewport(vt)
  controller.abort() // cancelled while queued: never presented, promise settles
  await assert.rejects(second, /cancelled/)
  await viewport(vt)
  let view = vt.getViewport().join('\n')
  assert.ok(!view.includes('Second?'), 'the aborted flow must never be presented')
  vt.sendInput('1')
  await viewport(vt)
  vt.sendInput('\r')
  assert.deepEqual(await first, [{ id: 'q1', selected: ['A'] }])
  view = vt.getViewport().join('\n')
  assert.ok(!view.includes('Second?'), 'no ghost overlay after the first settles')
})

test('aborting the ACTIVE flow rejects it and shows the next queued flow', async () => {
  const { vt, app } = startApp()
  const controller = new AbortController()
  const first = app.askQuestions([{ id: 'q1', question: 'First?', options: [{ label: 'A' }] }], controller.signal)
  const second = app.askQuestions([{ id: 'q2', question: 'Second?', options: [{ label: 'B' }] }])
  await viewport(vt)
  controller.abort()
  await assert.rejects(first, /cancelled/)
  await viewport(vt)
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('Second?'), `the queued flow must take the screen after the active one aborts:\n${view}`)
  vt.sendInput('1')
  await viewport(vt)
  vt.sendInput('\r')
  assert.deepEqual(await second, [{ id: 'q2', selected: ['B'] }])
})

test('stop() cancels every pending askQuestions flow with a rejection', async () => {
  const { vt, app } = startApp()
  const first = app.askQuestions([{ id: 'q1', question: 'First?', options: [{ label: 'A' }] }])
  const second = app.askQuestions([{ id: 'q2', question: 'Second?', options: [{ label: 'B' }] }])
  await viewport(vt)
  app.stop()
  await assert.rejects(first, /cancelled/)
  await assert.rejects(second, /cancelled/)
})

test('askQuestions marks recommended options and renders detail blocks', async () => {
  const { vt, app } = startApp()
  const promise = app.askQuestions([{
    id: 'q1',
    question: 'Pick one?',
    detail: 'Some context about the choice.',
    options: [
      { label: 'Plain' },
      { label: 'Best (recommended)' },
    ],
  }])
  let view = await viewport(vt)
  assert.ok(view.includes('Some context about the choice.'), `detail missing:\n${view}`)
  assert.ok(view.includes('[recommended]'), `recommended badge missing:\n${view}`)
  assert.ok(!view.includes('(recommended)'), `suffix must be stripped from the display:\n${view}`)
  vt.sendInput('\r') // the recommended row is the default highlight → review
  await viewport(vt)
  vt.sendInput('\r') // review: submit
  assert.deepEqual(await promise, [{ id: 'q1', selected: ['Best (recommended)'] }])
})

test('askQuestions skip pages through and preserves drafts', async () => {
  const { vt, app } = startApp()
  const promise = app.askQuestions([
    { id: 'q1', question: 'First?', options: [{ label: 'A' }] },
    { id: 'q2', question: 'Second?' },
  ])
  await viewport(vt)
  vt.sendInput('\x1b[C') // → skip Q1 (empty answer)
  await viewport(vt)
  let view = await viewport(vt)
  assert.ok(view.includes('Second?'), `skipped past the first question:\n${view}`)
  vt.sendInput('hello')
  vt.sendInput('\r') // commit the typed answer → review page
  await viewport(vt)
  // ← returns from the review page; drafts survive the round trip.
  vt.sendInput('\x1b[D')
  await viewport(vt)
  view = await viewport(vt)
  assert.ok(view.includes('Second?'), `back to the second question:\n${view}`)
  assert.ok(view.includes('hello'), `the committed draft survives the review round trip:\n${view}`)
  // Q2 is an OPTIONLESS question: ←/→ are TEXT cursor keys in edit mode —
  // they never page back to Q1, commit or advance (the WP1 ownership fix).
  vt.sendInput('\x1b[D') // ← moves the text cursor (no page-back)
  await viewport(vt)
  view = await viewport(vt)
  assert.ok(view.includes('Second?'), `← must stay on the optionless question:\n${view}`)
  assert.ok(!view.includes('First?'), `← must not page back to Q1 in text mode:\n${view}`)
  vt.sendInput('\x1b[C') // → moves the text cursor (no commit/advance)
  await viewport(vt)
  view = await viewport(vt)
  assert.ok(view.includes('Second?'), `→ must stay on the optionless question:\n${view}`)
  assert.ok(!view.includes('Review your answer'), `→ must not advance in text mode:\n${view}`)
  vt.sendInput('\r') // Enter commits → review
  await viewport(vt)
  vt.sendInput('\r') // submit
  assert.deepEqual(await promise, [
    { id: 'q1', selected: [] },
    { id: 'q2', selected: [], custom: 'hello' },
  ])
})

test('askQuestions review page shows every answer before submitting', async () => {
  const { vt, app } = startApp()
  const promise = app.askQuestions([
    { id: 'q1', question: 'One?', options: [{ label: 'X' }] },
    { id: 'q2', question: 'Two?', options: [{ label: 'Y' }] },
  ])
  await viewport(vt)
  vt.sendInput('1')
  await viewport(vt)
  vt.sendInput('1')
  await viewport(vt)
  const view = await viewport(vt)
  assert.ok(view.includes('Review your answer before submit'), `review page missing:\n${view}`)
  assert.ok(view.includes('One?'), `Q1 answer missing:\n${view}`)
  assert.ok(view.includes('Two?'), `Q2 answer missing:\n${view}`)
  assert.ok(view.includes('X'), `Q1 value missing:\n${view}`)
  assert.ok(view.includes('Y'), `Q2 value missing:\n${view}`)
  vt.sendInput('\r') // submit
  assert.deepEqual(await promise, [
    { id: 'q1', selected: ['X'] },
    { id: 'q2', selected: ['Y'] },
  ])
})

test('hostile question text never reaches the TTY raw', async () => {
  const { vt, app, writes } = startAppWithWrites()
  const hostile = 'evil\u001b]52;c;YXR0YWNr\u0007\u001b[2J\u009b2Jname'
  const pending = app.askQuestions([{
    id: 'q1',
    question: hostile,
    header: hostile,
    detail: hostile,
    options: [{ label: hostile, description: hostile }],
  }])
  const view = await viewport(vt)
  const stream = writes.join('')
  assert.ok(!stream.includes('YXR0YWNr'), `no OSC 52 payload from question text reaches the TTY:\n${view}`)
  assert.ok(!stream.includes('\u009b'), 'no raw C1 byte from question text reaches the TTY')
  assert.match(view, /evil/, `the readable question text survives:\n${view}`)
  vt.sendInput('\x1b')
  await pending.catch(() => {})
  app.stop()
})
