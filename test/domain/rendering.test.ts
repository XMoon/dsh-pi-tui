/**
 * Headless tests for the P5c rendering features: diff colorization, LaTeX
 * in assistant markdown, the todo panel, the thinking hide toggle,
 * user-questions dialogs, and fullscreen scrollback search.
 * @module @xmoon76/dsh-pi-tui/rendering.test
 */

import assert from 'node:assert/strict'
import { createRenderingHarness } from '../support/rendering-harness.ts'
import { afterEach, test } from 'node:test'
import { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { CommandId } from '@deepseek-ai/dsh-commands'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { AssistantLiveChunk } from '../../src/runtime/assistant-stream-port.ts'
import { isDiffResult } from '../../src/tui/transcript/diff-projection.ts'
import { renderDiffLine } from '../../src/tui/components/transcript/diff.ts'
import {
  foldedCallPreview, genericRawInputLines, parseReadEnvelopes, parseSkillEnvelope, resultTextLines, subagentModelDisplay, systemContextBody, toolPresenterFrom, webCardLines,
} from '../../src/tui/transcript/tool-presentation.ts'
import { createClientToolPresenter } from '../../src/tui/transcript/client-tool-presenter.ts'
import { parseUserKeybindings } from '../../src/tui/keybindings/config.ts'
import { HostKeybindingManager } from '../../src/tui/keybindings/manager.ts'
import { KeybindingEditorPanel } from '../../src/tui/keybindings/ui/list.ts'
import { buildKeybindingEditorModel } from '../../src/tui/keybindings/ui/model.ts'
import { RendererRegistry } from '../../src/extension/internal/renderer-registry.ts'
import { darkColors, lightColors } from '../../src/domain/display/theme.ts'
import { color, currentPalette, setTheme } from '../../src/tui/theme/runtime.ts'
import { iconFor } from '../../src/tui/icons.ts'
import { TuiApp, BulletedComponent, TRANSCRIPT_RIGHT_GUTTER, transcriptContentWidth, TranscriptGutterComponent, type TranscriptViewportAnchor } from '../../src/tui-app.ts'
import { AssistantMarkdownComponent } from '../../src/tui/components/transcript/assistant-markdown-source-proof.ts'
import { HOST_MARKDOWN_OPTIONS, markdownTheme } from '../../src/tui/theme/runtime.ts'
import { WorkingIndicator, workingFramesFor } from '../../src/tui/components/working-indicator.ts'
import { TranscriptFolder, type TranscriptMessage, type TurnActivity, type WorkflowRunId } from '../../src/transcript.ts'
import { TranscriptWindowController } from '../../src/domain/transcript/window.ts'
import { getCapabilities, Markdown, resetCapabilitiesCache, setCapabilities, sliceByColumn, Text, visibleWidth, wrapTextWithAnsi, stripTerminalSequences, type Terminal } from '@xmoon76/pi-tui'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { mountEmbeddedPage } from '../support/embedded-page-harness.ts'
import { hasFocusHeader } from '../support/focus-header.ts'

/** Re-vendor lifecycle follow-up P3: every TuiApp started in this file is
 * stopped after each test — the process's single-live-TUI slot (the
 * vendored keybindings are process-global) is held only by LIVE surfaces,
 * so a test that starts an app must not leak the slot into the next test
 * (see src/tui/process-slot.ts). */
const { startedApps, disposeStartedApps, startApp, viewport, startAppWithWrites, clickCell } = createRenderingHarness()
afterEach(() => {
  disposeStartedApps()
})


// CI/tooling environments export NO_COLOR, FORCE_COLOR=0 and CI=true, which
// themeOptOut() honours by skipping terminal queries entirely — that would
// silently turn every autodetect test into a no-op assertion. Clear all
// three for this suite (the tests inject terminal replies, so the opt-out
// would only mask the code paths under test).
process.env.NO_COLOR = ''
process.env.FORCE_COLOR = ''
process.env.CI = ''

function withoutImageProtocol<T>(fn: () => T): T {
  const previous = process.env.PI_IMAGE_PROTOCOL
  process.env.PI_IMAGE_PROTOCOL = 'none'
  try {
    return fn()
  } finally {
    if (previous === undefined) delete process.env.PI_IMAGE_PROTOCOL
    else process.env.PI_IMAGE_PROTOCOL = previous
  }
}

/** A write-recording app with the app-owned task entry the live-report route
 *  uses (report/hand-off follow-ups run through `runOwned`, never a bare void). */
function startAppWithWritesAndOwned(width = 100, height = 24): { vt: VirtualTerminal; app: TuiApp; writes: string[] } {
  const vt = new VirtualTerminal(width, height)
  const writes: string[] = []
  const spy = new Proxy(vt, {
    get(target, prop) {
      if (prop === 'write') {
        return (data: string): void => { writes.push(data); target.write(data) }
      }
      const value = Reflect.get(target, prop)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as unknown as Terminal
  const runOwned = ((_label: string, task: () => unknown, options: {
    onResult?: (value: unknown) => void
    onError?: (error: unknown) => void
  }) => {
    // Production invokes the owned factory SYNCHRONOUSLY.
    let result: unknown
    try {
      result = task()
    } catch (error) {
      options.onError?.(error)
      return
    }
    Promise.resolve(result).then(
      (value) => { options.onResult?.(value) },
      (error) => { options.onError?.(error) },
    )
  }) as never
  const app = new TuiApp(spy, { onSubmit: () => {}, onExit: () => {}, runOwned })
  app.start()
  startedApps.add(app)
  return { vt, app, writes }
}
/** A started app whose user-activity signal is observable (the input boundary). */
function startAppWithEvents(): { vt: VirtualTerminal; app: TuiApp; userInputs: () => number } {
  const vt = new VirtualTerminal(100, 24)
  let userInputs = 0
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onUserInput: () => { userInputs += 1 },
  })
  app.start()
  startedApps.add(app)
  return { vt, app, userInputs: () => userInputs }
}
/** Mode 2031 writes, in order (the tracking lifecycle contract). */
function mode2031Writes(writes: string[]): string[] {
  return writes.filter(data => data === '\x1b[?2031h' || data === '\x1b[?2031l')
}

test('ctrl+t toggles the todo panel with markers', async () => {
  const { vt, app } = startApp()
  app.setTodoSummary([
    { content: 'fix tests', status: 'in_progress' },
    { content: 'ship it', status: 'pending' },
    { content: 'done thing', status: 'completed' },
  ])
  let view = await viewport(vt)
  assert.ok(!view.includes('Todo'), `panel visible by default:\n${view}`)
  vt.sendInput('\x14') // ctrl+t
  view = await viewport(vt)
  assert.ok(view.includes('Todo'), `panel title missing:\n${view}`)
  // Only the first active item shows in the header; the rest prove the panel.
  assert.ok(view.includes('ship it'), `pending row missing:\n${view}`)
  assert.ok(view.includes('done thing'), `completed row missing:\n${view}`)
  vt.sendInput('\x14')
  view = await viewport(vt)
  assert.ok(!view.includes('Todo'), `panel still visible:\n${view}`)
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

test('question dialog tabs align with the box border and the hint fits the width', async () => {
  const { vt, app } = startApp()
  const promise = app.askQuestions([{ id: 'q1', question: 'Pick', options: [{ label: 'A' }] }])
  const view = await viewport(vt)
  const lines = view.split('\n')
  // The tab strip is the first content row of the overlay: the border column
  // must be followed by the mark directly (the previous build's stray leading
  // space inside the box made the box look misaligned). The overlay is
  // centered, so strip the outer margin first.
  const tabIdx = lines.findIndex(line => line.includes('Q1'))
  assert.ok(tabIdx >= 0, `tab strip missing:\n${view}`)
  const trimmedTab = lines[tabIdx]!.trimStart()
  assert.ok(trimmedTab.startsWith('│ '), `tab row lost its border:\n${view}`)
  // The frame adds exactly ONE padding cell; a second space means the tab
  // strip content itself starts with a stray space (the old misalignment).
  assert.ok(!trimmedTab.startsWith('│  '), `tab strip has a stray leading space:\n${view}`)
  // The hint must not be ellipsized.
  const hintIdx = lines.findIndex(line => line.includes('esc cancel'))
  assert.ok(hintIdx >= 0 && !lines[hintIdx]!.includes('…'), `hint truncated:\n${view}`)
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

test('the whole question dialog fits its height: long descriptions cannot push the hint out', async () => {
  const { vt, app } = startApp()
  // Review repro: 7 options, each with an ~800-char description, once
  // wrapped to 112 rows; the overlay clips at maxHeight 26 and the user
  // would be choosing blind. The shared budget must keep the current
  // option and the hint visible.
  const promise = app.askQuestions([{
    id: 'q1',
    question: 'Pick one',
    options: Array.from({ length: 7 }, (_, i) => ({
      label: `Option ${i + 1}`,
      description: 'd'.repeat(800),
    })),
  }])
  const view = await viewport(vt)
  // Measure the question frame only (24-row terminal: cap = 14 rows) — the
  // docked layout leaves other content visible, so whole-viewport row counts
  // would prove nothing.
  const span = questionFrameSpan(view)
  assert.ok(span > 4, `dialog missing:\n${view}`)
  assert.ok(span <= 14, `dialog overflowed the 60% height cap (span ${span}):\n${view}`)
  assert.ok(view.includes('Option 1'), `the current option was pushed out:\n${view}`)
  assert.ok(view.includes('esc cancel'), `the hint was pushed out:\n${view}`)
  assert.ok(view.includes('more lines'), `truncation marker missing:\n${view}`)
  await vt.sendInput('\x1b')
  await assert.rejects(promise, /cancelled/)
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

test('queued question flows transfer the seat and suspension without restoring', async () => {
  const { vt, app } = startApp()
  app.openSettings(
    [{ id: 'a', label: 'Settings row A', description: 'desc', currentValue: '' }],
    () => {},
    () => {},
  )
  await vt.waitForRender()
  const first = app.askQuestions([{ id: 'q1', question: 'First?', options: [{ label: 'A' }] }])
  const second = app.askQuestions([{ id: 'q2', question: 'Second?', options: [{ label: 'B' }] }])
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  let view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('First?'), `first question missing:\n${view}`)
  assert.ok(!view.includes('Settings row A'), `settings must be suspended:\n${view}`)
  vt.sendInput('1')
  await vt.waitForRender()
  vt.sendInput('\r')
  await first
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('Second?'), `second question must take the seat:\n${view}`)
  assert.ok(!view.includes('First?'), `first frame must be gone:\n${view}`)
  assert.ok(!view.includes('Settings row A'), `settings must stay suspended between flows:\n${view}`)
  vt.sendInput('1')
  await vt.waitForRender()
  vt.sendInput('\r')
  await second
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('Settings row A'), `settings must return after the LAST flow:\n${view}`)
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

test('a question preempts a visible approval and restores it on settle', async () => {
  const { vt, app } = startApp()
  const approval = app.showApprovalPrompt({ toolName: 'bash', reason: 'run a command' })
  await vt.waitForRender()
  const question = app.askQuestions([{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] }])
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  let view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('Proceed?'), `question must take the front:\n${view}`)
  assert.ok(!view.includes('Approve bash?'), `approval must be suspended:\n${view}`)
  vt.sendInput('1')
  await vt.waitForRender()
  vt.sendInput('\r')
  await question
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('Approve bash?'), `approval must return after the question:\n${view}`)
  vt.sendInput('y')
  assert.equal(await approval, 'allowed-once')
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

test('a fullscreen click on an option row selects it', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  const promise = app.askQuestions([{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }])
  let view = await viewport(vt)
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  const lines = view.split('\n')
  const yesIdx = lines.findIndex(line => strip(line).includes('[1] Yes'))
  assert.ok(yesIdx >= 0, `option row missing:\n${view}`)
  // Click the "Yes" row (x inside the content columns; y from the viewport).
  clickCell(vt, 10, yesIdx)
  await vt.waitForRender()
  view = await viewport(vt)
  // Single-select on the last question advances to the review page.
  assert.ok(view.includes('Review your answer before submit'), `click must select the option:\n${view}`)
  vt.sendInput('\r')
  assert.deepEqual(await promise, [{ id: 'q1', selected: ['Yes'] }])
})

test('Todo presentation remains clickable outside the active Question frame', async () => {
  const { vt, app } = startApp()
  const todos = Array.from({ length: 3 }, (_, i) => ({
    id: `t-${i}`, content: `todo item ${i}`,
    status: 'pending' as const,
  }))
  app.setTodoSummary(todos)
  app.setFullscreen(true)
  await vt.waitForRender()
  const promise = app.askQuestions([{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] }])
  let view = await viewport(vt)
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  const lines = view.split('\n')
  const dockIdx = lines.findIndex(line => strip(line).includes('☑'))
  assert.ok(dockIdx >= 0, `todo summary dock row missing:\n${view}`)
  assert.ok(lines.some(line => strip(line).includes('Proceed?')), `question missing:\n${view}`)
  // A click on the dock row (outside the question frame) is a read-only
  // presentation action and may open the Todo panel without disturbing the
  // response owner.
  clickCell(vt, 10, dockIdx)
  await vt.waitForRender()
  view = await viewport(vt)
  assert.ok(app.isTodoPanelVisible(), 'a Todo presentation click must open the panel')
  assert.ok(view.includes('Proceed?'), `question must stay mounted:\n${view}`)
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
  // The frame records BOTH terminal dimensions for the stale-click guard
  // (a width resize rewraps the body and shifts the hit map, exactly like
  // a height change).
  const frame = (app as unknown as { activeQuestions?: { frame?: { termRows: number; termColumns: number } } }).activeQuestions?.frame
  assert.equal(frame?.termColumns, 100, 'the frame must record the rendered width')
  assert.equal(frame?.termRows, 24, 'the frame must record the rendered height')
  // Resize the width; after the repaint the geometry is fresh and a click
  // on the (moved) option row selects it again.
  vt.resize(120, 24)
  await vt.waitForRender()
  assert.equal(frame?.termColumns, 120, 'the repaint must refresh the recorded width')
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

test('a fullscreen click on the review Submit action settles the answer', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  const promise = app.askQuestions([{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] }])
  await vt.waitForRender()
  vt.sendInput('1') // single-select advances to the review page
  const view = await viewport(vt)
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  assert.ok(view.includes('Review your answer before submit'), `review page missing:\n${view}`)
  const submitIdx = view.split('\n').findIndex(line => strip(line).includes('Submit [Enter]'))
  assert.ok(submitIdx >= 0, `Submit action row missing:\n${view}`)
  clickCell(vt, 10, submitIdx)
  assert.deepEqual(await promise, [{ id: 'q1', selected: ['Yes'] }],
    'the painted Submit action must settle the original answer promise')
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

test('concurrent askQuestions flows queue FIFO and each settles exactly once', async () => {
  const { vt, app } = startApp()
  const first = app.askQuestions([{ id: 'q1', question: 'First?', options: [{ label: 'A' }] }])
  const second = app.askQuestions([{ id: 'q2', question: 'Second?', options: [{ label: 'B' }] }])
  await viewport(vt)
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('First?'), `the first flow is on screen:\n${view}`)
  assert.ok(!view.includes('Second?'), 'the second flow must wait in the queue')
  vt.sendInput('1') // choose A
  await viewport(vt)
  vt.sendInput('\r') // submit the first flow
  await viewport(vt)
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('Second?'), `the second flow must take the screen:\n${view}`)
  vt.sendInput('1') // choose B
  await viewport(vt)
  vt.sendInput('\r') // submit the second flow
  await viewport(vt)
  assert.deepEqual(await first, [{ id: 'q1', selected: ['A'] }])
  assert.deepEqual(await second, [{ id: 'q2', selected: ['B'] }])
  view = vt.getViewport().join('\n')
  assert.ok(!view.includes('First?') && !view.includes('Second?'), `ghost overlay after both settle:\n${view}`)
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

test('footer preset hides the stats line in compact mode', async () => {
  const { vt, app } = startApp()
  app.setStatus({
    model: 'm', cwd: 'c',
    // M1: the stats line composes from the structured usage facts.
    usage: {
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      performance: { llmMs: 8100, firstTokenMs: 8_100, tokensPerSec: 0 },
      turns: 0,
      steps: 0,
    },
  })
  let view = await viewport(vt)
  assert.ok(view.includes('TTFB 8.1s'), `stats line missing in full mode:\n${view}`)
  app.setFooterPreset('compact')
  view = await viewport(vt)
  assert.ok(!view.includes('TTFB 8.1s'), `stats line visible in compact mode:\n${view}`)
  assert.ok(view.includes('[m]'), `line 1 missing:\n${view}`)
  app.setFooterPreset('full')
  view = await viewport(vt)
  assert.ok(view.includes('TTFB 8.1s'), `stats line not restored:\n${view}`)
})

test('autoDetectTheme observes only the OSC 11 background', async () => {
  const { vt, app, writes } = startAppWithWrites()
  app.noteThemeSelection('auto')
  const before = writes.length
  const pending = app.autoDetectTheme()
  assert.deepEqual(writes.slice(before), ['\x1b]11;?\x07'], 'one narrow OSC 11 query')
  const fullTransaction = writes.filter(data =>
    data.includes('\x1b]10;?') || data.includes('\x1b]4;') || data.endsWith('\x1b[c') || data.includes('\x1b[6n'))
  assert.deepEqual(fullTransaction, [], 'no OSC 10 / OSC 4 / DA1 / DSR traffic')
  vt.sendInput('\x1b]11;#eeeeee\x07') // bright background -> light
  await pending
  assert.equal(currentPalette, lightColors, 'a bright background selects the light palette')
})

test('autoDetectTheme maps a dark background to the dark palette', async () => {
  const { vt, app } = startApp()
  app.noteThemeSelection('auto')
  const pending = app.autoDetectTheme()
  vt.sendInput('\x1b]11;#111111\x07') // dark background -> dark
  await pending
  assert.equal(currentPalette, darkColors, 'a dark background selects the dark palette')
})

test('autoDetectTheme resolves without changing the theme when the terminal is silent', async () => {
  const { vt, app } = startApp()
  app.noteThemeSelection('auto')
  const before = currentPalette
  await app.autoDetectTheme() // VirtualTerminal never answers OSC 11
  assert.equal(currentPalette, before, 'silent terminal must not change the palette')
})

test('autoDetectTheme falls back to COLORFGBG when the terminal never answers', async () => {
  const previous = process.env.COLORFGBG
  process.env.COLORFGBG = '0;15' // black on white: a light background
  try {
    const { app } = startApp()
    setTheme('dark')
    app.noteThemeSelection('auto')
    await app.autoDetectTheme()
    assert.equal(currentPalette, lightColors, 'COLORFGBG decides when the terminal is silent')
  } finally {
    if (previous === undefined) delete process.env.COLORFGBG
    else process.env.COLORFGBG = previous
  }
})

test('autoDetectTheme applies the detected theme through the ACTIVE screen in fullscreen mode', async () => {
  const { vt, app } = startApp()
  app.noteThemeSelection('auto')
  app.setFullscreen(true)
  await viewport(vt)
  // The alt screen owns the terminal input handler: the OSC 11 reply must
  // resolve the observation registered on the ACTIVE screen. An observation
  // on the stopped main screen would be released by its stop() and the
  // detection would silently no-op in fullscreen mode.
  const pending = app.autoDetectTheme()
  vt.sendInput('\x1b]11;#eeeeee\x07') // bright background -> light palette
  await pending
  assert.equal(currentPalette, lightColors, 'fullscreen autodetect must apply the detected palette')
})

test('autoDetectTheme drops an observation that resolves before a screen switch', async () => {
  const { vt, app } = startApp()
  app.noteThemeSelection('auto')
  setTheme('dark')
  const pending = app.autoDetectTheme()
  // The observation RESOLVES with a value and the swap happens in the same tick,
  // before the continuation runs: the result belongs to the screen the user left.
  vt.sendInput('\x1b]11;#eeeeee\x07')
  app.setFullscreen(true)
  await pending
  await viewport(vt)
  assert.equal(currentPalette, darkColors, 'a swapped-away screen may not colour the new one')
})

test('a late background reply across a Main/Fullscreen switch is not user input', async () => {
  const { vt, app, userInputs } = startAppWithEvents()
  app.noteThemeSelection('auto')
  setTheme('dark')
  const pending = app.autoDetectTheme() // the observation belongs to the main screen
  app.setFullscreen(true) // the main screen stops; the alt screen owns the terminal
  await viewport(vt)
  vt.sendInput('\x1b]11;#eeeeee\x07') // the main screen's reply arrives at the alt screen
  await pending
  assert.equal(userInputs(), 0, 'a terminal protocol reply must never count as user activity')
  vt.sendInput('x') // control: real typing still counts
  assert.equal(userInputs(), 1, 'ordinary input must still reach the user-activity signal')
})

test('a late background reply across a Fullscreen/Main switch is not user input', async () => {
  const { vt, app, userInputs } = startAppWithEvents()
  app.noteThemeSelection('auto')
  setTheme('dark')
  app.setFullscreen(true)
  await viewport(vt)
  const pending = app.autoDetectTheme() // the observation belongs to the alt screen
  app.setFullscreen(false) // the alt screen stops; the main screen owns the terminal
  await viewport(vt)
  vt.sendInput('\x1b]11;#eeeeee\x07')
  await pending
  assert.equal(userInputs(), 0, 'a terminal protocol reply must never count as user activity')
  assert.equal(currentPalette, darkColors, 'and it must not colour the screen the user returned to')
})

test('a full stop/start keeps the app-owned live scheme route alive', async () => {
  const { vt, app, writes } = withoutImageProtocol(() => startAppWithWritesAndOwned())
  app.noteThemeSelection('auto')
  app.stop()
  app.start()
  const before = writes.length
  vt.sendInput('\x1b[?997;2n')
  await new Promise<void>((resolve) => { setImmediate(resolve) })
  assert.equal(writes.slice(before).filter(data => data.includes('\x1b]11;?')).length, 1,
    'a restarted surface still turns a live report into the ONE narrow observation')
  vt.sendInput('\x1b]11;#eeeeee\x07')
  await new Promise<void>((resolve) => { setImmediate(resolve) })
  assert.equal(currentPalette, lightColors, 'and the real reply drives the palette')
})

test('autoDetectTheme coalesces concurrent calls onto one shared observation', async () => {
  const { vt, app, writes } = startAppWithWrites()
  app.noteThemeSelection('auto')
  const before = writes.length
  const first = app.autoDetectTheme()
  const second = app.autoDetectTheme()
  assert.equal(writes.slice(before).filter(data => data.includes('\x1b]11;?')).length, 1,
    'concurrent autodetect calls must share one OSC 11 observation')
  vt.sendInput('\x1b]11;#eeeeee\x07')
  await Promise.all([first, second])
  assert.equal(currentPalette, lightColors, 'the shared observation result must apply once')
})

test('a superseded detection never colours a newer explicit selection', async () => {
  const { vt, app } = startApp()
  setTheme('dark')
  app.noteThemeSelection('auto')
  const pending = app.autoDetectTheme()
  // A newer deliberate choice lands while OSC 11 is still in flight.
  app.noteThemeSelection('dark')
  vt.sendInput('\x1b]11;#eeeeee\x07')
  await pending
  assert.equal(currentPalette, darkColors, 'the superseded result must not colour the explicit theme')
})

test('a late colour reply never reaches the editor', async () => {
  const { vt, app } = startApp()
  app.noteThemeSelection('auto')
  setTheme('dark')
  await app.autoDetectTheme() // silent: the observation times out
  vt.sendInput('\x1b]11;#eeeeee\x07') // stray reply with nothing pending
  vt.sendInput('\x1b[1;2R') // legacy Shift+F3 is a KEY, not a protocol reply
  vt.sendInput('Z')
  const view = await viewport(vt)
  assert.ok(view.includes('Z'), `the editor must still receive typing:\n${view}`)
  assert.ok(!view.includes(']11;'), 'the stray reply must never be typed into the editor')
  assert.equal(currentPalette, darkColors, 'a stray reply must not change the theme')
})

test('autoDetectTheme honours the colour opt-out without querying', async () => {
  const previous = process.env.NO_COLOR
  process.env.NO_COLOR = '1'
  try {
    const { app, writes } = startAppWithWrites()
    setTheme('dark')
    app.noteThemeSelection('auto')
    const before = writes.length
    await app.autoDetectTheme()
    assert.equal(writes.slice(before).filter(data => data.includes('\x1b]11;?')).length, 0,
      'an opted-out environment must not query the terminal')
    assert.equal(currentPalette, darkColors, 'the opt-out keeps the safe dark palette')
  } finally {
    if (previous === undefined) delete process.env.NO_COLOR
    else process.env.NO_COLOR = previous
  }
})

test('autoDetectTheme still detects after returning from fullscreen', async () => {
  const { vt, app } = startApp()
  app.noteThemeSelection('auto')
  app.setFullscreen(true)
  await viewport(vt)
  app.setFullscreen(false)
  await viewport(vt)
  const pending = app.autoDetectTheme()
  vt.sendInput('\x1b]11;#eeeeee\x07')
  await pending
  assert.equal(currentPalette, lightColors, 'the regular screen detects again after the switch')
})

test('trackTerminalTheme toggles Mode 2031 without sampling the terminal', async () => {
  const { vt, app, writes } = startAppWithWrites()
  app.trackTerminalTheme(true)
  app.trackTerminalTheme(true) // idempotent
  assert.deepEqual(mode2031Writes(writes), ['\x1b[?2031h'], 'enabling tracking writes ?2031h once')
  assert.equal(writes.filter(data => data.includes('\x1b]11;?')).length, 0,
    'tracking never samples the terminal: the boot observation is the only query')
  app.trackTerminalTheme(false)
  assert.deepEqual(mode2031Writes(writes), ['\x1b[?2031h', '\x1b[?2031l'], 'disabling writes ?2031l')
  app.trackTerminalTheme(true)
  assert.deepEqual(mode2031Writes(writes), ['\x1b[?2031h', '\x1b[?2031l', '\x1b[?2031h'], 're-enabling writes ?2031h again')
  vt.sendInput('\x1b[?997;2n')
  await new Promise<void>((resolve) => { setImmediate(resolve) })
  assert.equal(writes.filter(data => data.includes('\x1b]11;?')).length, 0,
    'a report without a recorded Auto intent admits no observation')
})

test('Mode 2031 follows the tracking choice across a Main/Fullscreen switch', async () => {
  const { vt, app, writes } = startAppWithWrites()
  app.trackTerminalTheme(true)
  assert.deepEqual(mode2031Writes(writes), ['\x1b[?2031h'])
  app.setFullscreen(true)
  await viewport(vt)
  assert.deepEqual(mode2031Writes(writes), ['\x1b[?2031h', '\x1b[?2031l', '\x1b[?2031h'],
    'entering fullscreen disables on the main screen and enables on the alt screen')
  app.setFullscreen(false)
  await viewport(vt)
  assert.deepEqual(mode2031Writes(writes), ['\x1b[?2031h', '\x1b[?2031l', '\x1b[?2031h', '\x1b[?2031l', '\x1b[?2031h'],
    'returning to regular disables on the alt screen and re-enables on the main screen')

  // A screen that was stopped when tracking was switched off records the flag
  // and must not restore the old mode when it starts again.
  app.trackTerminalTheme(false)
  assert.deepEqual(mode2031Writes(writes).slice(-1), ['\x1b[?2031l'])
  app.setFullscreen(true)
  await viewport(vt)
  assert.deepEqual(mode2031Writes(writes).slice(-1), ['\x1b[?2031l'],
    'a newly started screen must not re-enable a disabled mode')
})

test('a live scheme report on the alt screen triggers the app-owned observation there', async () => {
  const { vt, app, writes } = withoutImageProtocol(() => startAppWithWritesAndOwned())
  app.noteThemeSelection('auto')
  app.setFullscreen(true)
  await viewport(vt)
  const before = writes.length
  vt.sendInput('\x1b[?997;2n') // consumed by the alt screen
  await new Promise<void>((resolve) => { setImmediate(resolve) })
  assert.equal(writes.slice(before).filter(data => data.includes('\x1b]11;?')).length, 1,
    'the active alt screen turns the report into the ONE narrow observation')
  vt.sendInput('\x1b]11;#111111\x07')
  await new Promise<void>((resolve) => { setImmediate(resolve) })
  assert.equal(currentPalette, darkColors, 'the real dark background keeps the dark palette')
  app.stop()
})

/** One unique marker per whale variant; any of them proves the whale is
 * rendered (the variant is picked randomly once per process). */
const WHALE_MARKERS = [".--'---._", '.------._', '.-------.', ".---'--.", '/ /~~~~~~']
const hasWhale = (view: string): boolean => WHALE_MARKERS.some(marker => view.includes(marker))

test('an ABSENT welcome-card model fact is OMITTED, never rendered as an authoritative "unconfigured"', async () => {
  // The official `SessionReader.sessionStatus()` contract: an absent field means
  // the projection/capability is UNAVAILABLE and must not be guessed or replaced
  // with a definitive business value. The Remote welcome branch therefore passes
  // the absent fact THROUGH (no `model` key) instead of inventing
  // "unconfigured", and the card renders no model line at all.
  const { vt, app } = startApp()
  app.setWelcomeCard({ cwd: '/ws', sessionId: 'session-absent-fact', version: '0.1.0' })
  const view = await viewport(vt)
  const plainFacts = view.split('\n').map(line => line.replace(/\x1b\[[0-9;]*m/g, '')).join('\n')
  assert.ok(view.includes('session-absent-fact'), `the card must still render its facts:\n${view}`)
  assert.equal(view.includes('unconfigured'), false,
    'an unavailable model projection must never become a definitive business value')
  assert.equal(view.includes('no model'), false,
    'nor the legacy no-model literal')
  assert.equal(/model[ \t]*\S/.test(plainFacts), false,
    `no model value may be rendered from an absent fact:\n${view}`)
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
test('working indicator shows on the row directly above the editor while active', async () => {
  const { vt, app } = startApp()
  app.setWorking(true)
  const view = await viewport(vt)
  const lines = view.split('\n')
  const workingIndex = lines.findIndex(line => line.includes('Working'))
  assert.ok(workingIndex !== -1, `working row missing:\n${view}`)
  const editorTop = lines.findIndex(line => line.includes('─'.repeat(10)))
  assert.ok(editorTop !== -1, `editor border missing:\n${view}`)
  assert.equal(workingIndex + 1, editorTop, `working row must sit directly above the editor border:\n${view}`)
  app.setWorking(false)
  const idle = await viewport(vt)
  assert.ok(!idle.includes('Working'), `working row survived:\n${idle}`)
})

test('WorkingIndicator stays active across timer restarts; refresh repaints live palettes', () => {
  const renders: string[] = []
  const capture = (): void => { renders.push(indicator.render(80).join('')) }
  const indicator = new WorkingIndicator(capture, { frames: ['🐋'], intervalMs: 1000 })
  // start() → restartAnimation() must NOT clear the active flag (the old
  // code called stop() from restartAnimation, so refresh() never repainted
  // and a single-frame indicator kept the stale palette forever).
  indicator.start()
  const afterStart = renders.length
  indicator.refresh()
  assert.ok(renders.length > afterStart, 'refresh() must repaint an ACTIVE indicator immediately')
  // An active indicator follows a live theme switch on the next refresh.
  setTheme('dark')
  indicator.refresh()
  const dark = renders[renders.length - 1]!
  setTheme('light')
  indicator.refresh()
  const light = renders[renders.length - 1]!
  assert.notEqual(dark, light, 'the active indicator must repaint with the live palette')
  // Repeated start is idempotent: no throw, single timer (dispose clean).
  indicator.start()
  indicator.start()
  indicator.dispose()
  // A stopped indicator never repaints.
  indicator.start()
  indicator.stop()
  const afterStop = renders.length
  indicator.refresh()
  assert.equal(renders.length, afterStop, 'refresh() must not repaint a STOPPED indicator')
  // Restore the global theme (setTheme is module state).
  setTheme('dark')
})

test('working indicator alternates between the whale emojis', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { workingIntervalMs: 20 })
  app.start()

  startedApps.add(app)
  app.setWorking(true)
  await vt.waitForRender()
  const seen = new Set<string>()
  for (let i = 0; i < 30 && seen.size < 2; i += 1) {
    const view = vt.getViewport().join('\n')
    const line = view.split('\n').find(candidate => candidate.includes('Working'))
    if (line !== undefined) {
      if (line.includes('🐋')) seen.add('🐋')
      if (line.includes('🐳')) seen.add('🐳')
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.ok(seen.has('🐋') && seen.has('🐳'), `both whale emojis must appear, saw: ${[...seen].join(', ')}`)
  app.setWorking(false)
  app.stop()
})

test('working indicator shows above the editor in fullscreen too', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  app.setWorking(true)
  const view = await viewport(vt)
  const lines = view.split('\n')
  const workingIndex = lines.findIndex(line => line.includes('Working'))
  assert.ok(workingIndex !== -1, `working row missing in fullscreen:\n${view}`)
  const editorTop = lines.findIndex(line => line.includes('─'.repeat(10)))
  assert.ok(editorTop !== -1, `editor border missing:\n${view}`)
  assert.equal(workingIndex + 1, editorTop, `working row must sit above the editor border in fullscreen:\n${view}`)
  app.setWorking(false)
  app.setFullscreen(false)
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

test('welcome card stacks the whale above the facts at medium width', async () => {
  const { vt, app } = startApp(60, 24)
  app.setWelcomeCard({
    cwd: '/ws',
    sessionId: 'session-1',
    model: 'p/m',
    version: '0.1.0',
    preset: 'code',
  })
  const view = await viewport(vt)
  const lines = view.split('\n')
  // 24 <= 60 < 72: the full whale renders, centered, above the facts.
  const whaleRow = lines.findIndex(line => WHALE_MARKERS.some(marker => line.includes(marker)))
  assert.ok(whaleRow >= 0, `whale missing:\n${view}`)
  // The whale rows are never wrapped: the widest row fits the terminal.
  for (const line of lines.filter(candidate => WHALE_MARKERS.some(marker => candidate.includes(marker)))) {
    assert.ok(visibleWidth(line) <= 60, `whale row wrapped:\n${view}`)
  }
  // Facts come after the whale block (one blank row between). The header
  // also reads "dsh-pi-tui", so exclude the 🐋 header row.
  const factsRow = lines.findIndex(line => line.includes('dsh-pi-tui') && !line.includes('🐋'))
  assert.ok(factsRow > whaleRow, `facts must follow the whale:\n${view}`)
  assert.ok(view.includes('session-1'), `session id missing:\n${view}`)
  assert.ok(view.includes('code'), `preset missing:\n${view}`)
  // The full-width box frames the card.
  assert.ok(view.includes('╭'), `box top missing:\n${view}`)
})

test('welcome card compacts to text rows at narrow width', async () => {
  const { vt, app } = startApp(23, 24)
  app.setWelcomeCard({
    cwd: '/ws',
    sessionId: 'session-1',
    model: 'p/m',
    version: '0.1.0',
    preset: 'code',
  })
  const view = await viewport(vt)
  // Below 24 columns the full whale is not shown.
  assert.ok(!hasWhale(view), `whale leaked into compact:\n${view}`)
  assert.ok(view.includes('🐋 dsh-pi-tui'), `compact title missing:\n${view}`)
  assert.ok(view.includes('session-1'), `session id missing:\n${view}`)
  assert.ok(view.includes('p/m'), `model missing:\n${view}`)
  assert.ok(view.includes('code'), `preset missing:\n${view}`)
  assert.ok(view.includes('/ws'), `cwd missing:\n${view}`)
  assert.ok(view.includes('0.1.0'), `version missing:\n${view}`)
  // No ellipsis truncation in compact mode.
  assert.ok(!view.includes('…'), `compact truncated:\n${view}`)
})

test('welcome card switches layouts across resize breakpoints and back', async () => {
  const { vt, app } = startApp(100, 24)
  app.setWelcomeCard({ cwd: '/ws', sessionId: 'session-1', model: 'p/m', version: '0.1.0' })
  await viewport(vt)
  const viewText = (): string => vt.getViewport().join('\n')
  assert.ok(hasWhale(viewText()), 'wide layout must show the whale')
  vt.resize(60, 24)
  await viewport(vt)
  assert.ok(hasWhale(viewText()), 'stacked layout must show the whale')
  vt.resize(23, 24)
  await viewport(vt)
  assert.ok(!hasWhale(viewText()), 'compact layout must hide the whale')
  assert.ok(viewText().includes('🐋 dsh-pi-tui'), 'compact layout must show the emoji title')
  vt.resize(100, 24)
  await viewport(vt)
  assert.ok(hasWhale(viewText()), 'wide layout must restore the whale')
  assert.ok(!viewText().includes('🐋 dsh-pi-tui'), 'compact emoji must not survive the resize back')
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

test('working indicator keeps animating in fullscreen and after leaving it, with a single timer', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { workingIntervalMs: 20 })
  app.start()

  startedApps.add(app)
  app.setWorking(true)
  await vt.waitForRender()
  // Sample several ticks WHILE the alt screen renders: the repaint callback
  // must route to the active screen or the animation would freeze on the
  // first frame (the main screen is stopped in fullscreen).
  app.setFullscreen(true)
  await vt.waitForRender()
  const seenFullscreen = new Set<string>()
  for (let i = 0; i < 30 && seenFullscreen.size < 2; i += 1) {
    const line = vt.getViewport().join('\n').split('\n').find(candidate => candidate.includes('Working'))
    if (line !== undefined) {
      if (line.includes('🐋')) seenFullscreen.add('🐋')
      if (line.includes('🐳')) seenFullscreen.add('🐳')
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.ok(seenFullscreen.has('🐋') && seenFullscreen.has('🐳'),
    `both whale emojis must appear in fullscreen, saw: ${[...seenFullscreen].join(', ')}`)
  // Leaving fullscreen: the animation continues (no duplicated timer stall).
  app.setFullscreen(false)
  await vt.waitForRender()
  const seenAfter = new Set<string>()
  for (let i = 0; i < 30 && seenAfter.size < 2; i += 1) {
    const line = vt.getViewport().join('\n').split('\n').find(candidate => candidate.includes('Working'))
    if (line !== undefined) {
      if (line.includes('🐋')) seenAfter.add('🐋')
      if (line.includes('🐳')) seenAfter.add('🐳')
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.ok(seenAfter.has('🐋') && seenAfter.has('🐳'),
    `animation must resume after leaving fullscreen, saw: ${[...seenAfter].join(', ')}`)
  app.setWorking(false)
  app.stop()
})


test('regular mode leaves the mouse entirely to the terminal (no click handling)', async () => {
  // pi parity: regular mode never enables mouse reporting, so terminal-native
  // selection and scrollback scrolling stay intact. A stray SGR sequence is
  // still inert and never disturbs the editor.
  const { vt, app } = startApp()
  app.setTranscript([
    { kind: 'tool', turn: 0, name: 'bash', args: '{"command":"ls"}', result: 'a\nb\nc', status: 'ok' },
  ])
  await viewport(vt)
  vt.sendInput('\x1b[<0;10;2M')
  vt.sendInput('\x1b[<0;10;2m')
  await viewport(vt)
  const view = vt.getViewport().join('\n')
  assert.ok(!view.includes('\nb'), `regular mode must not react to clicks:\n${view}`)
})

test('working indicator frames follow the icon style; custom frames survive switches', async (t) => {
  // The default frames DERIVE from the icon registry — a drift between
  // workingFramesFor and the palette is impossible by construction (the
  // registry's EAW-safe gate therefore also guards the running glyphs).
  for (const style of ['emoji', 'symbols', 'minimal'] as const) {
    assert.deepEqual(workingFramesFor(style), [
      iconFor('working-a', style),
      iconFor('working-b', style),
    ], `frames for ${style}`)
  }
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { workingIntervalMs: 20 })
  t.after(() => app.stop())
  app.start()

  startedApps.add(app)
  app.setWorking(true)
  await vt.waitForRender()
  const workingLine = (): string | undefined =>
    vt.getViewport().join('\n').split('\n').find(line => line.includes('Working'))
  // Default frames are the whale pair under emoji (either frame may be
  // live at sample time — the 20ms interval cycles fast).
  let line = workingLine()
  assert.ok(line !== undefined && (line.includes('🐋') || line.includes('🐳')),
    `emoji whale frame missing:\n${vt.getViewport().join('\n')}`)
  // A runtime switch swaps the frames to the low-noise pair.
  app.setIconStyle('symbols')
  await vt.waitForRender()
  line = workingLine()
  assert.ok(line !== undefined && (line.includes('∙') || line.includes('◦')), `symbols frame missing:\n${vt.getViewport().join('\n')}`)
  assert.ok(!line.includes('🐋') && !line.includes('🐳'), `whale frames survived the switch:\n${line}`)
  // Minimal shares the same animation pair.
  app.setIconStyle('minimal')
  await vt.waitForRender()
  line = workingLine()
  assert.ok(line !== undefined && (line.includes('∙') || line.includes('◦')), `minimal frame missing:\n${line}`)
  app.setWorking(false)
  app.stop()
})

test('setIconStyleFrames never overwrites an explicit custom frame set', () => {
  const renders: string[] = []
  const capture = (): void => { renders.push(indicator.render(80).join('')) }
  const indicator = new WorkingIndicator(capture, { frames: ['❄️'], intervalMs: 1000 })
  indicator.setIconStyleFrames(['•', '◦'])
  indicator.start()
  assert.ok(renders[renders.length - 1]!.includes('❄️'), `custom frames must survive an icon-style switch:\n${renders.join('\n')}`)
  indicator.dispose()
})

test('setFrames to an empty set clears the running interval (no stale tick, no modulo-zero)', (t) => {
  // Deterministic clock: the node:test mock timers drive the indicator's
  // setInterval — no fixed real-time sleeps (the repo's timing rule).
  t.mock.timers.enable({ apis: ['setInterval'] })
  const renders: string[] = []
  const capture = (): void => { renders.push(indicator.render(80).join('')) }
  const indicator = new WorkingIndicator(capture, { frames: ['🐋', '🐳'], intervalMs: 10 })
  indicator.start()
  const afterStart = renders.length
  // Shrink the ACTIVE indicator to zero frames: it repaints once with the
  // new (empty) set, and the interval MUST be cleared — tick() must not
  // produce further renders (and never modulo-zeros the frame index).
  indicator.setFrames([])
  const afterSet = renders.length
  assert.ok(afterSet > afterStart, 'an active indicator must repaint with the new frame set')
  t.mock.timers.tick(100)
  assert.equal(renders.length, afterSet, `the interval must be cleared for a zero-frame set:\n${renders.join('\n')}`)
  // Growing back re-arms the animation deterministically.
  indicator.setFrames(['😊', '🙂'])
  const afterGrow = renders.length
  t.mock.timers.tick(100)
  assert.ok(renders.length > afterGrow, 'the interval must re-arm when frames grow back')
  indicator.dispose()
})

test('a SIXEL candidate token on a continuation row is not indented', () => {
  // The Screen resolves an occurrence token by EXACT line lookup; the bullet's
  // text indent would make that lookup miss and leak the marker to the terminal.
  const token = '\u2063SIXC:abc:1\u2063'
  const bullet = new BulletedComponent(new Text(`description\n${token}`, 0, 0), '❯ ')
  const lines = bullet.render(20)
  assert.ok(lines[0]!.startsWith('❯ description'), lines.join('\n'))
  assert.equal(lines[1]!.trimEnd(), token, 'the device token keeps its bytes without the bullet indent')
  assert.ok(!lines[1]!.startsWith(' '), 'the exact-line lookup sees no leading indent')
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

test('an aborted signal settles the question flow as cancelled', async () => {
  const { vt, app } = startApp()
  const controller = new AbortController()
  const promise = app.askQuestions([{ id: 'q1', question: 'Any?', options: [{ label: 'Yes' }] }], controller.signal)
  await viewport(vt)
  controller.abort()
  await assert.rejects(promise, /cancelled/)
  const view = await viewport(vt)
  assert.ok(!view.includes('Any?'), `dialog must close on abort:\n${view}`)
  void vt
})

test('hostile todo content never reaches the dock summary raw', async () => {
  const { vt, app, writes } = startAppWithWrites()
  const hostile = 'evil\u001b]52;c;YXR0YWNr\u0007\u001b[2J\u009b2Jtask'
  app.setTodoSummary([{ content: hostile, status: 'in_progress' }])
  const view = await viewport(vt)
  const stream = writes.join('')
  assert.ok(!stream.includes('YXR0YWNr'), 'no OSC 52 payload from a todo row reaches the terminal stream')
  assert.ok(!stream.includes('\u009b'), 'no raw C1 byte from a todo row reaches the terminal stream')
  assert.match(view, /evil/, `the readable todo text survives:\n${view}`)
  app.stop()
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
