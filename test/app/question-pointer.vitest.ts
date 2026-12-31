/**
 * PR1 Question pointer journey on the REAL PiTui application route: a real
 * `TuiApp`, the real `TuiAltScreen` SGR mouse listener and the real
 * `QuestionFlow`/`QuestionFrame` — no mock app and no direct handler call.
 *
 * Evidence level: application/headless (VirtualTerminal). It proves the
 * PiTui event chain and the visible painted state; it is not a physical
 * mouse check and it does not claim the DSH Host answer wire.
 *
 * @module @xmoon76/dsh-pi-tui/question-pointer.vitest
 */

import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { TuiApp } from '../../src/tui-app.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

function startApp(columns = 80, rows = 24): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(columns, rows)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  return { vt, app }
}

async function view(vt: VirtualTerminal): Promise<string[]> {
  await vt.waitForRender()
  return vt.getViewport()
}

/** One 1-based SGR cell of a painted label. */
function cellOf(lines: readonly string[], label: string): { x: number; y: number } {
  for (let index = 0; index < lines.length; index += 1) {
    const column = lines[index]!.indexOf(label)
    if (column !== -1) return { x: column + 1, y: index + 1 }
  }
  throw new Error(`label not painted: ${label}\n${lines.join('\n')}`)
}

function press(vt: VirtualTerminal, cell: { x: number; y: number }): void {
  vt.sendInput(`\x1b[<0;${cell.x};${cell.y}M`)
}

function release(vt: VirtualTerminal, cell: { x: number; y: number }): void {
  vt.sendInput(`\x1b[<0;${cell.x};${cell.y}m`)
}

function click(vt: VirtualTerminal, cell: { x: number; y: number }): void {
  press(vt, cell)
  release(vt, cell)
}

function wheel(vt: VirtualTerminal, direction: 'up' | 'down', cell: { x: number; y: number }): void {
  vt.sendInput(`\x1b[<${direction === 'up' ? 64 : 65};${cell.x};${cell.y}M`)
}

/** The painted Question frame bounds (0-based viewport row indexes). */
function frameBounds(lines: readonly string[]): { top: number; bottom: number } | undefined {
  const top = lines.findIndex(line => line.includes('╭'))
  const bottom = lines.findIndex(line => line.includes('╰'))
  return top >= 0 && bottom >= top ? { top, bottom } : undefined
}

const LONG_DETAIL = Array.from({ length: 60 }, (_, index) =>
  `detail-${String(index).padStart(2, '0')} ${'y'.repeat(70)}`).join('\n')

test('a pointer-only journey navigates tabs, reviews and submits exactly once', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await view(vt)
  let settled = false
  const answersPromise = app.askQuestions([
    { id: 'q1', question: 'FIRST-QUESTION?', options: [{ label: 'ALPHA' }, { label: 'BETA' }] },
    { id: 'q2', question: 'SECOND-QUESTION?', options: [{ label: 'GAMMA' }, { label: 'DELTA' }] },
    { id: 'q3', question: 'THIRD-QUESTION?', options: [{ label: 'EPSILON' }] },
  ]).then((answers) => {
    settled = true
    return answers
  })
  let lines = await view(vt)
  assert.ok(lines.join('\n').includes('FIRST-QUESTION?'), 'Q1 opens first')
  click(vt, cellOf(lines, 'Q2'))
  lines = await view(vt)
  assert.ok(lines.join('\n').includes('SECOND-QUESTION?'), 'the Q2 tab jumps directly to Q2')
  click(vt, cellOf(lines, 'DELTA'))
  lines = await view(vt)
  assert.ok(lines.join('\n').includes('THIRD-QUESTION?'), 'the option click advances to Q3')
  click(vt, cellOf(lines, 'Review'))
  lines = await view(vt)
  assert.ok(lines.join('\n').includes('Review your answer before submit'), 'the Review tab paints the summary')
  assert.equal(settled, false, 'the Review tab never submits')
  click(vt, cellOf(lines, 'Submit'))
  const answers = await answersPromise
  assert.equal(settled, true, 'only the bottom Submit commits')
  vt.sendInput('fresh draft')
  await view(vt)
  assert.equal(app.getDraft(), 'fresh draft', 'the original editor accepts input after settlement')
  assert.deepEqual(answers, [
    { id: 'q1', selected: [] },
    { id: 'q2', selected: ['DELTA'] },
    { id: 'q3', selected: [] },
  ])
})

test('the wheel scrolls the question body only and never the transcript behind it', async () => {
  const { vt, app } = startApp()
  // The Question wheel must use the SAME configured line step as the
  // transcript viewport (three lines per event here), never a page jump.
  app.setWheelScrollLines(3)
  app.setTranscript(Array.from({ length: 40 }, (_, index) => ({
    kind: 'user' as const,
    turn: index + 1,
    text: `TRANSCRIPT-LINE-${index}`,
  })))
  app.setFullscreen(true)
  await view(vt)
  // Put the transcript into browsing history so a background scroll would be
  // observable as a changed scrollTop.
  wheel(vt, 'up', { x: 10, y: 5 })
  await view(vt)
  const transcriptBefore = app.fullscreenScrollForTest()
  assert.ok(transcriptBefore !== undefined && transcriptBefore.scrollTop > 0,
    `precondition: the transcript is browsing history\n${JSON.stringify(transcriptBefore)}`)

  const question = app.askQuestions([{
    id: 'q1', question: 'LONG-QUESTION?', detail: LONG_DETAIL, options: [{ label: 'ALPHA' }],
  }])
  question.catch(() => {})
  let lines = await view(vt)
  const bounds = frameBounds(lines)
  assert.ok(bounds !== undefined, 'the Question frame must be painted')
  const bodyCell = { x: 10, y: bounds.top + 4 }
  wheel(vt, 'down', bodyCell)
  lines = await view(vt)
  assert.ok(lines.join('\n').includes('↑ 3 up'),
    `one wheel event must move exactly the configured three lines:\n${lines.join('\n')}`)
  for (let index = 0; index < 2; index += 1) wheel(vt, 'down', bodyCell)
  lines = await view(vt)
  assert.ok(!lines.join('\n').includes('detail-00'), `the question body must scroll:\n${lines.join('\n')}`)
  assert.equal(app.fullscreenScrollForTest()!.scrollTop, transcriptBefore.scrollTop,
    'a question-body wheel must not move the transcript')

  const scrolled = lines.join('\n')
  const currentBounds = frameBounds(lines)
  assert.ok(currentBounds !== undefined)
  // The tab strip and pinned chrome below the frame stay inert.
  wheel(vt, 'down', { x: 10, y: currentBounds.top + 2 })
  wheel(vt, 'down', { x: 10, y: currentBounds.bottom + 1 })
  lines = await view(vt)
  assert.equal(lines.join('\n'), scrolled, 'a wheel on modal chrome must not repaint anything')
  assert.equal(app.fullscreenScrollForTest()!.scrollTop, transcriptBefore.scrollTop,
    'a wheel on modal chrome must not move the transcript')

  // Fullscreen hover over the transcript above the modal scrolls the transcript
  // natively through the alt-screen viewport while the modal stays mounted.
  const transcriptBeforeHover = app.fullscreenScrollForTest()!.scrollTop
  wheel(vt, 'down', { x: 10, y: 3 })
  lines = await view(vt)
  assert.ok(app.fullscreenScrollForTest()!.scrollTop > transcriptBeforeHover,
    'a wheel above the Question frame must scroll the transcript')
  assert.ok(frameBounds(lines) !== undefined,
    'the Question remains mounted while the transcript scrolls')
})

test('a tab press cannot survive a terminal resize', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await view(vt)
  const question = app.askQuestions([
    { id: 'q1', question: 'FIRST-QUESTION?', options: [{ label: 'ALPHA' }] },
    { id: 'q2', question: 'SECOND-QUESTION?', options: [{ label: 'BETA' }] },
  ])
  question.catch(() => {})
  let lines = await view(vt)
  const cell = cellOf(lines, 'Q2')
  press(vt, cell)
  vt.resize(72, 24)
  await view(vt)
  release(vt, cell)
  lines = await view(vt)
  assert.ok(lines.join('\n').includes('FIRST-QUESTION?'), 'a resize between press and release must keep Q1')
})

test('a press from a cancelled Question cannot complete on the queued successor', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await view(vt)
  const first = app.askQuestions([
    { id: 'a1', question: 'FIRST-FLOW-Q1?', options: [{ label: 'A' }] },
    { id: 'a2', question: 'FIRST-FLOW-Q2?', options: [{ label: 'B' }] },
  ])
  const second = app.askQuestions([
    { id: 'b1', question: 'SECOND-FLOW-Q1?', options: [{ label: 'C' }] },
    { id: 'b2', question: 'SECOND-FLOW-Q2?', options: [{ label: 'D' }] },
  ])
  first.catch(() => {})
  second.catch(() => {})
  let lines = await view(vt)
  press(vt, cellOf(lines, 'Q2'))
  vt.sendInput('\x1b') // cancel the first flow; the queued flow takes the seat
  lines = await view(vt)
  assert.ok(lines.join('\n').includes('SECOND-FLOW-Q1?'), 'the queued flow is presented')
  release(vt, cellOf(lines, 'Q2'))
  lines = await view(vt)
  assert.ok(lines.join('\n').includes('SECOND-FLOW-Q1?'),
    'the cancelled flow\'s press must never navigate its successor')
  vt.sendInput('\x1b')
  await Promise.allSettled([first, second])
})

test('Regular/Main keeps no application Question pointer route', async () => {
  const { vt, app } = startApp()
  const question = app.askQuestions([
    { id: 'q1', question: 'FIRST-QUESTION?', options: [{ label: 'ALPHA' }] },
    { id: 'q2', question: 'SECOND-QUESTION?', options: [{ label: 'BETA' }] },
  ])
  question.catch(() => {})
  let lines = await view(vt)
  assert.ok(lines.some(line => line.includes('Review')))
  assert.ok(lines.some(line => line.includes('↑↓ select') && line.includes('esc cancel')))
  assert.ok(!lines.some(line => /Skip \[→\]|Continue \[→\]|Cancel \[Esc\]/.test(line)))
  click(vt, cellOf(lines, 'Q2'))
  lines = await view(vt)
  assert.ok(lines.join('\n').includes('FIRST-QUESTION?'), 'a Regular tab click must not navigate')
  const before = lines.join('\n')
  wheel(vt, 'down', { x: 10, y: 10 })
  lines = await view(vt)
  assert.equal(lines.join('\n'), before, 'a Regular wheel has no application route')
  assert.equal(app.fullscreenScrollForTest(), undefined, 'Regular has no alt-screen transcript')
})

test('a focused overlay above the Question owns the pointer plane and keeps the covered body inert', async () => {
  const { vt, app } = startApp()
  app.setTranscript(Array.from({ length: 40 }, (_, index) => ({
    kind: 'user' as const,
    turn: index + 1,
    text: `TRANSCRIPT-LINE-${index}`,
  })))
  app.setFullscreen(true)
  await view(vt)
  wheel(vt, 'up', { x: 10, y: 5 })
  await view(vt)
  const transcriptBefore = app.fullscreenScrollForTest()
  assert.ok(transcriptBefore !== undefined && transcriptBefore.scrollTop > 0)

  const question = app.askQuestions([{
    id: 'q1', question: 'LONG-QUESTION?', detail: LONG_DETAIL, options: [{ label: 'ALPHA' }],
  }])
  question.catch(() => {})
  let lines = await view(vt)
  assert.ok(lines.join('\n').includes('detail-00'), 'precondition: the question body is at its top')
  const overlay = app.showAdvancedInteractiveOverlay({
    render: () => ({ kind: 'text' as const, spans: [{ text: 'OVERLAY-COVER' }] }),
  }, { width: 30, maxHeight: 5 })
  overlay.focus()
  lines = await view(vt)
  assert.ok(lines.join('\n').includes('OVERLAY-COVER'), 'the explicit overlay must paint above the Question')
  const cell = cellOf(lines, 'OVERLAY-COVER')
  const before = lines.join('\n')
  wheel(vt, 'down', cell)
  lines = await view(vt)
  assert.equal(lines.join('\n'), before,
    'a wheel on the focused overlay plane must not scroll the covered question body')
  assert.equal(app.fullscreenScrollForTest()!.scrollTop, transcriptBefore.scrollTop,
    'the overlay wheel must not leak into the background transcript')

  overlay.close()
  lines = await view(vt)
  const bounds = frameBounds(lines)
  assert.ok(bounds !== undefined)
  wheel(vt, 'down', { x: 10, y: bounds.top + 4 })
  lines = await view(vt)
  assert.ok(lines.join('\n').includes('↑ 1 up'),
    'after the overlay closes, the question body owns the wheel again')
})

test('a real wheel scroll invalidates a pending tab or action press', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await view(vt)
  const question = app.askQuestions([
    { id: 'q1', question: 'LONG-FIRST?', detail: LONG_DETAIL, options: [{ label: 'ALPHA' }] },
    { id: 'q2', question: 'SECOND?', options: [{ label: 'BETA' }] },
  ])
  question.catch(() => {})
  let lines = await view(vt)
  const bounds = frameBounds(lines)
  assert.ok(bounds !== undefined)
  const bodyCell = { x: 10, y: bounds.top + 4 }
  // A pending tab press cannot complete after the body really scrolled.
  const q2 = cellOf(lines, 'Q2')
  press(vt, q2)
  wheel(vt, 'down', bodyCell)
  await view(vt)
  release(vt, q2)
  lines = await view(vt)
  const currentTab = (): number =>
    (app as unknown as { activeQuestions: { flow: { draftSnapshot(): { tab: number } } } })
      .activeQuestions.flow.draftSnapshot().tab
  assert.equal(currentTab(), 0, 'a tab pressed before a real wheel scroll must not navigate on release')
  // A pending action press cannot complete either.
  const skip = cellOf(lines, 'Skip')
  press(vt, skip)
  wheel(vt, 'down', bodyCell)
  await view(vt)
  release(vt, skip)
  lines = await view(vt)
  assert.equal(currentTab(), 0, 'an action pressed before a real wheel scroll must not run on release')
})

test('pointer Back and Cancel follow the existing Esc ladder without submitting or leaking the seat', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await view(vt)
  let outcome: 'pending' | 'resolved' | 'rejected' = 'pending'
  const question = app.askQuestions([
    { id: 'q1', question: 'FIRST-QUESTION?', options: [{ label: 'ALPHA' }] },
    { id: 'q2', question: 'SECOND-QUESTION?', options: [{ label: 'BETA' }] },
  ]).then(
    (answers) => { outcome = 'resolved'; return answers },
    (error: unknown) => { outcome = 'rejected'; throw error },
  )
  question.catch(() => {})
  let lines = await view(vt)
  click(vt, cellOf(lines, 'Q2'))
  lines = await view(vt)
  assert.ok(lines.join('\n').includes('SECOND-QUESTION?'), 'precondition: Q2 is current')
  click(vt, cellOf(lines, 'Back'))
  lines = await view(vt)
  assert.ok(lines.join('\n').includes('FIRST-QUESTION?'), 'the painted Back span returns to Q1')
  assert.equal(outcome, 'pending', 'Back never submits or cancels')
  click(vt, cellOf(lines, 'Cancel'))
  await view(vt)
  assert.equal(outcome, 'rejected', 'the painted Cancel span runs the existing cancel path')
  assert.equal(app.focusedComponentForTest(), app.seatEditorForTest().component,
    'the editor seat is restored after a pointer cancel')
})

test('pointer Leave edit exits only the text edit and keeps the flow alive', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await view(vt)
  let outcome: 'pending' | 'resolved' | 'rejected' = 'pending'
  const question = app.askQuestions([
    { id: 'q1', question: 'TYPE-ANYTHING?', options: [] },
  ]).then(
    (answers) => { outcome = 'resolved'; return answers },
    (error: unknown) => { outcome = 'rejected'; throw error },
  )
  question.catch(() => {})
  let lines = await view(vt)
  assert.ok(lines.join('\n').includes('Leave edit'), 'precondition: the edit action bar is painted')
  click(vt, cellOf(lines, 'Leave edit'))
  lines = await view(vt)
  assert.ok(lines.join('\n').includes('TYPE-ANYTHING?'), 'Leave edit keeps the question visible')
  assert.ok(lines.join('\n').includes('Edit'), 'the navigation-layer Edit action is painted')
  assert.equal(outcome, 'pending', 'Leave edit must never cancel the flow')
  click(vt, cellOf(lines, 'Cancel'))
  await view(vt)
  assert.equal(outcome, 'rejected', 'the later Cancel still cancels exactly once')
  assert.equal(app.focusedComponentForTest(), app.seatEditorForTest().component,
    'the editor seat is restored after leaving the edit and cancelling')
})

test('a wheel in the unpainted tab/keyboard navigation window cannot scroll the new page', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await view(vt)
  const question = app.askQuestions([
    { id: 'q1', question: 'FIRST-QUESTION?', detail: LONG_DETAIL, options: [{ label: 'ALPHA' }] },
    { id: 'q2', question: 'SECOND-QUESTION?', detail: LONG_DETAIL, options: [{ label: 'BETA' }] },
  ])
  question.catch(() => {})
  let lines = await view(vt)
  const bounds = frameBounds(lines)
  assert.ok(bounds !== undefined)
  const bodyCell = { x: 10, y: bounds.top + 4 }
  const flow = (): { bodyScroll: number } =>
    (app as unknown as { activeQuestions: { flow: { bodyScroll: number } } }).activeQuestions.flow
  // Hold paint scheduling ONLY to reproduce the production deferred-paint
  // window; the SGR input route itself stays the real TuiApp/AltScreen path.
  const realRequestRender = app.requestRender.bind(app)
  let paintHeld = true
  app.requestRender = () => {
    if (!paintHeld) realRequestRender()
  }

  // SGR tab click followed immediately by an SGR wheel, with no render wait.
  click(vt, cellOf(lines, 'Q2'))
  wheel(vt, 'down', bodyCell)
  assert.equal(flow().bodyScroll, 0, 'the pre-paint tab click must not let the wheel scroll the new page')
  paintHeld = false
  realRequestRender()
  lines = await view(vt)
  assert.ok(lines.join('\n').includes('SECOND-QUESTION?'), 'the new page paints its question at the top')
  assert.ok(lines.join('\n').includes('detail-00'), 'the new page must start at its top')

  // Keyboard page navigation followed immediately by an SGR wheel.
  paintHeld = true
  vt.sendInput('\x1b[D') // ← back to Q1
  wheel(vt, 'down', bodyCell)
  assert.equal(flow().bodyScroll, 0, 'the pre-paint keyboard advance must revoke the old wheel geometry')
  paintHeld = false
  realRequestRender()
  lines = await view(vt)
  assert.ok(lines.join('\n').includes('FIRST-QUESTION?'), 'the keyboard-returned page paints at the top')
  assert.ok(lines.join('\n').includes('detail-00'), 'the returned page must also start at its top')
})

test('the real Question human latch refuses an archived owner, then settles the SAME invocation once after Unarchive', async () => {
  const { vt, app } = startApp()
  const notices: string[] = []
  const originalNotify = app.notify.bind(app)
  app.notify = (text, kind) => {
    notices.push(text)
    originalNotify(text, kind)
  }
  let admitted = false
  let commitCalls = 0
  let settlements = 0
  const answersPromise = app.askQuestions(
    [{ id: 'q1', question: 'ARCHIVE-GATE?', options: [{ label: 'ALPHA' }] }],
    undefined,
    {
      // The REAL human-commit admission the Remote delivery hands to the
      // presenter: a proven archive refuses without settling the invocation.
      commit: () => {
        commitCalls += 1
        return admitted
      },
    },
  ).then((answers) => {
    settlements += 1
    return answers
  })

  let lines = await view(vt)
  assert.ok(lines.join('\n').includes('ARCHIVE-GATE?'), 'the official form is presented')
  vt.sendInput('1')
  lines = await view(vt)
  assert.ok(lines.join('\n').includes('Review your answer'), `the single-question choice reaches the review page:\n${lines.join('\n')}`)
  assert.equal(commitCalls, 0, `the review page itself never commits (got ${commitCalls})`)
  vt.sendInput('\r')
  lines = await view(vt)
  assert.equal(commitCalls, 1, `Submit reaches the real human-commit latch exactly once (got ${commitCalls}): ${lines.join('\n')}`)
  assert.equal(settlements, 0, 'a refused commit must NOT settle the official invocation')
  assert.ok(notices.includes('Answer not sent — the Session is archived or its archive state is unknown'),
    `the refusal is stated on the real notification sink: ${JSON.stringify(notices)}`)
  assert.ok(lines.join('\n').includes('Review your answer'), 'the form stays live and re-submittable (no fake answer)')

  // Unarchive: the SAME invocation now commits. Its first real settlement is
  // the only answer — no replay and no second invocation.
  admitted = true
  vt.sendInput('\r')
  const answers = await answersPromise
  assert.equal(settlements, 1, 'exactly ONE settlement for the same invocation')
  assert.equal(commitCalls, 2, 'the second Submit re-enters the same latch (no shortcut)')
  assert.deepEqual(answers, [{ id: 'q1', selected: ['ALPHA'] }], 'the committed answer is the human selection')
  app.dispose()
})

test('question: Fullscreen Review Cancel rejects the original Request without answering', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  const answers = app.askQuestions([
    { id: 'q1', question: 'Choose a route', options: [{ label: 'A' }] },
  ])
  void answers.catch(() => {})
  await vt.waitForRender()
  click(vt, cellOf(await view(vt), '[1] A'))
  await vt.waitForRender()
  click(vt, cellOf(await view(vt), 'Cancel [Esc]'))
  await assert.rejects(answers, /question flow cancelled/u)
  assert.equal(app.focusSeatForTest(), 'editor', 'cancel restores the original editor seat')
  app.stop()
})

test('question: Fullscreen frame border and padding presses cannot transfer to Cancel on release', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  let settled = false
  const answers = app.askQuestions([
    { id: 'q1', question: 'Choose a route', options: [{ label: 'A' }] },
  ]).then(value => { settled = true; return value })
  void answers.catch(() => {})
  await vt.waitForRender()

  const cancelLocation = (viewport: string[]): { row: number; column: number } => {
    const row = viewport.findIndex(line => line.includes('Cancel [Esc]'))
    assert.ok(row >= 0, `Cancel must be painted before the probe:\n${viewport.join('\n')}`)
    const column = viewport[row]!.indexOf('Cancel [Esc]')
    assert.ok(column >= 0)
    return { row, column }
  }
  const sendMouse = (kind: 'press' | 'release', column: number, row: number): void => {
    const suffix = kind === 'press' ? 'M' : 'm'
    vt.sendInput(`\x1b[<0;${column + 1};${row + 1}${suffix}`)
  }

  for (const target of ['border', 'padding'] as const) {
    const before = vt.getViewport()
    const { row } = cancelLocation(before)
    const leftBorder = before[row]!.indexOf('│')
    assert.ok(leftBorder >= 0, `the Question frame border must be visible:\n${before.join('\n')}`)
    const column = target === 'border' ? leftBorder : leftBorder + 1
    if (target === 'padding') {
      assert.equal(before[row]![column], ' ', `the press target must be Frame padding:\n${before[row]}`)
    }
    sendMouse('press', column, row)
    await vt.waitForRender()

    // Resolve the release cell from the current viewport, not the press frame.
    const afterPress = vt.getViewport()
    const release = cancelLocation(afterPress)
    sendMouse('release', release.column, release.row)
    await vt.waitForRender()
    const view = vt.getViewport()
    assert.ok(view.some(line => line.includes('Choose a route')), `${target} press must not close the Question:\n${view.join('\n')}`)
    assert.equal(settled, false, `${target} press released over Cancel must not settle the flow`)
  }

  vt.sendInput('\x1b')
  await vt.waitForRender()
  await assert.rejects(answers, /question flow cancelled/u)
  app.stop()
})

test('question: a queued same-id flow cannot consume a stale Review Submit release', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  const answers1 = app.askQuestions([
    { id: 'same', question: 'Confirm?', options: [{ label: 'A' }] },
  ])
  const answers2 = app.askQuestions([
    { id: 'same', question: 'Confirm?', options: [{ label: 'A' }] },
  ])
  void answers1.catch(() => {})
  void answers2.catch(() => {})
  await vt.waitForRender()
  click(vt, cellOf(vt.getViewport(), '[1] A'))
  await vt.waitForRender()

  let view = vt.getViewport()
  const submitRow = view.findIndex(line => line.includes('Submit [Enter]'))
  assert.ok(submitRow >= 0, `the first flow must reach Review before the press:\n${view.join('\n')}`)
  const submitColumn = view[submitRow]!.indexOf('Submit [Enter]')
  assert.ok(submitColumn >= 0)
  vt.sendInput(`\x1b[<0;${submitColumn + 1};${submitRow + 1}M`)
  await vt.waitForRender()

  vt.sendInput('\r') // keyboard Submit hands the seat to the queued flow
  await vt.waitForRender()
  assert.deepEqual(await answers1, [{ id: 'same', selected: ['A'] }])
  vt.sendInput('\r') // answer the queued same-id question and reach Review
  await vt.waitForRender()
  view = vt.getViewport()
  const nextSubmitRow = view.findIndex(line => line.includes('Submit [Enter]'))
  assert.equal(nextSubmitRow, submitRow, `the queued Review action must occupy the pressed row:\n${view.join('\n')}`)
  const nextSubmitColumn = view[nextSubmitRow]!.indexOf('Submit [Enter]')
  assert.equal(nextSubmitColumn, submitColumn, `the queued Review action must occupy the pressed span:\n${view.join('\n')}`)

  vt.sendInput(`\x1b[<0;${submitColumn + 1};${submitRow + 1}m`)
  await vt.waitForRender()
  view = vt.getViewport()
  assert.ok(view.some(line => line.includes('Review your answer before submit')),
    `the old flow's press must not Submit the queued flow:\n${view.join('\n')}`)
  assert.ok(view.some(line => line.includes('✓ Review')), `the queued flow remains in Review:\n${view.join('\n')}`)

  vt.sendInput('\r') // the queued Review remains open and can submit normally
  await vt.waitForRender()
  assert.deepEqual(await answers2, [{ id: 'same', selected: ['A'] }])
  app.stop()
})

test('question: a press cannot transfer to the next question with a duplicate id (mouse parity)', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  const answers = app.askQuestions([
    { id: 'same', question: 'Q1', options: [{ label: 'A' }, { label: 'B' }] },
    { id: 'same', question: 'Q2', options: [{ label: 'C' }, { label: 'D' }] },
  ])
  await vt.waitForRender()
  // Q1: option A on some row. Press it (no release): the press-time
  // identity is Q1's question INDEX + option A.
  const view = vt.getViewport()
  const rowA = view.findIndex(line => line.includes('[1] A'))
  const colA = view[rowA]?.indexOf('[1] A') ?? -1
  assert.ok(colA >= 0)
  assert.ok(rowA >= 0, `option A missing:\n${view.join('\n')}`)
  press(vt, { x: colA + 1, y: rowA + 1 })
  await vt.waitForRender()
  // Keyboard Enter confirms A and advances to Q2 (same caller id).
  vt.sendInput('\r')
  await vt.waitForRender()
  // Q2: option C now occupies the same physical row.
  const after = vt.getViewport()
  assert.ok((after[rowA] ?? '').includes('[1] C'), `option C must occupy the pressed row:\n${after.join('\n')}`)
  // Release on the SAME cell: the press from Q1 must NOT activate Q2's C
  // (the question INDEX changed even though the caller id is duplicated).
  release(vt, { x: colA + 1, y: rowA + 1 })
  await vt.waitForRender()
  // Q2 must not be answered: the flow stays on Q2.
  const final = vt.getViewport()
  assert.ok(final.some(line => line.includes('?  Q2')), `the flow must still be on Q2:\n${final.join('\n')}`)
  answers.catch(() => {})
  app.stop()
})

test('question: Esc between press and release cannot re-enter the free-text edit (mouse parity)', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  const answers = app.askQuestions([
    { id: 'q1', question: 'Type your answer' },
  ])
  await vt.waitForRender()
  // Type a unique marker into the actual free-text input.
  vt.sendInput('unique-answer-marker')
  await vt.waitForRender()
  const view = vt.getViewport()
  const pinnedRow = view.findIndex(line => line.includes('unique-answer-marker'))
  const pinnedColumn = view[pinnedRow]?.indexOf('unique-answer-marker') ?? -1
  assert.ok(pinnedColumn >= 0)
  assert.ok(pinnedRow >= 0, `pinned input row missing:\n${view.join('\n')}`)
  // ONE continuous batch: press the input row, Esc (exits the edit),
  // release the same cell — all before the next repaint. The stale
  // edit-state press must NOT re-enter the edit.
  press(vt, { x: pinnedColumn + 1, y: pinnedRow + 1 })
  vt.sendInput('\x1b')
  release(vt, { x: pinnedColumn + 1, y: pinnedRow + 1 })
  await vt.waitForRender()
  // The flow must stay in optionless navigation state, whose fullscreen
  // action row exposes Edit and Cancel instead of the keyboard hint.
  const final = vt.getViewport()
  assert.ok(final.some(line => line.includes('Edit [Enter]')), `the flow must stay in the navigation state:\n${final.join('\n')}`)
  assert.ok(final.some(line => line.includes('Cancel [Esc]')), `navigation must retain its flow cancellation:\n${final.join('\n')}`)
  assert.ok(!final.some(line => line.includes('Leave edit [Esc]')), 'the release must not re-enter the edit')
  answers.catch(() => {})
  app.stop()
})

test('a pointer-only CUA approval chooses fixed options, reviews, backs and submits without Other', async () => {
  const { vt, app } = startApp(110, 40)
  app.setFullscreen(true)
  await view(vt)
  const normalized = (lines: readonly string[]): string => lines.join(' ').replace(/\s+/gu, ' ')

  const appAccessQuestion = {
    id: 'cua-app-access',
    question: 'Allow computer use to launch if needed, read, capture, and control Notes?',
    detail: 'Once allowed, the agent can view and operate this app. You can manage app permissions anytime in plugin settings.',
    options: [
      { label: 'Allow for this session' },
      { label: 'Deny' },
      { label: 'Always allow' },
      { label: 'Always deny' },
    ],
    intent: { kind: 'approval', approve: 'Allow for this session' },
  }
  const appAccess = app.askQuestions([appAccessQuestion])
  let lines = await view(vt)
  const appText = normalized(lines)
  assert.ok(appText.includes(appAccessQuestion.question), 'the app-access question is painted')
  assert.ok(appText.includes('Risks'), 'the app-access-only Risks warning is painted')
  for (const label of ['Allow for this session', 'Deny', 'Always allow', 'Always deny']) {
    assert.ok(lines.some(line => line.includes(label)),
      `the app-access option is painted: ${label}\n${lines.join('\n')}`)
  }
  assert.equal(appText.includes('Type something.'), false,
    'fixed app access offers no Other row')
  click(vt, cellOf(lines, 'Deny'))
  lines = await view(vt)
  assert.ok(lines.join('\n').includes('Review your answer before submit'),
    'app-access Deny advances to Review')
  click(vt, cellOf(lines, 'Submit'))
  assert.deepEqual(await appAccess, [{ id: 'cua-app-access', selected: ['Deny'] }],
    'the pointer journey submits the original app-access id and label without custom text')

  const systemQuestion = {
    id: 'cua-system-input',
    question: 'Allow the agent to directly control your keyboard and mouse?',
    detail: 'Once allowed, the agent can send keystrokes and move or click the mouse, which may interrupt what you are doing. This permission applies only to this session and expires when you close the session or restart DeepSeek Harness.',
    options: [{ label: 'Allow for this session' }, { label: 'Deny' }],
    intent: { kind: 'approval', approve: 'Allow for this session' },
  }
  const systemInput = app.askQuestions([systemQuestion])
  lines = await view(vt)
  let systemText = normalized(lines)
  assert.ok(systemText.includes(systemQuestion.question), 'the system-input question is painted')
  assert.ok(systemText.includes('Once allowed, the agent can send keystrokes and move or click the mouse'),
    'the official system-input detail is painted')
  assert.equal(systemText.includes('Risks'), false,
    'the app-access-only Risks warning is absent for system input')
  assert.equal(systemText.includes('Type something.'), false,
    'fixed system input offers no Other row')
  assert.ok(lines.some(line => line.includes('Allow for this session')),
    `the system-input Allow label is painted\n${lines.join('\n')}`)
  assert.ok(lines.some(line => line.includes('Deny')),
    `the system-input Deny label is painted\n${lines.join('\n')}`)
  click(vt, cellOf(lines, 'Deny'))
  lines = await view(vt)
  assert.ok(lines.join('\n').includes('Review your answer before submit'),
    'system-input Deny advances to Review')
  click(vt, cellOf(lines, 'Back'))
  lines = await view(vt)
  systemText = normalized(lines)
  assert.ok(systemText.includes(systemQuestion.question),
    'Review Back returns to the same system-input question')
  assert.equal(systemText.includes('Type something.'), false,
    'the returned system-input question still offers no Other row')
  click(vt, cellOf(lines, 'Deny'))
  lines = await view(vt)
  assert.ok(lines.join('\n').includes('Review your answer before submit'),
    'the second pointer selection reaches Review')
  click(vt, cellOf(lines, 'Submit'))
  assert.deepEqual(await systemInput, [{ id: 'cua-system-input', selected: ['Deny'] }],
    'pointer Submit commits the original system-input id and Deny label without custom text')
})
