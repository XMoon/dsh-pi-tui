/**
 * Real-route modal UX integration: TuiApp + VirtualTerminal + TuiAltScreen.
 * Covers hover wheel pass-through, one-line Peek state transitions, and
 * Copy-as-Markdown through the clipboard owner.
 * @module @xmoon76/dsh-pi-tui/modal-peek-and-copy.vitest
 */

import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { TuiApp } from '../../src/tui-app.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

interface Harness {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  readonly copied: string[]
  readonly notices: string[]
  readonly nav: { older: number; newer: number; exits: number }
}

function startApp(columns = 80, rows = 24): Harness {
  const vt = new VirtualTerminal(columns, rows)
  const copied: string[] = []
  const notices: string[] = []
  const nav = { older: 0, newer: 0, exits: 0 }
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => { nav.exits += 1 },
    onTranscriptTurnOlder: () => { nav.older += 1; return true },
    onTranscriptTurnNewer: () => { nav.newer += 1; return true },
    runOwned: (label, task, options) => {
      void Promise.resolve()
        .then(() => task())
        .then(result => options.onResult?.(result), error => options.onError?.(error))
    },
  }, {
    copySelection: async (text: string) => {
      copied.push(text)
      return true
    },
  })
  const originalNotify = app.notify.bind(app)
  app.notify = (text, kind) => {
    notices.push(text)
    originalNotify(text, kind)
  }
  app.start()
  startedApps.add(app)
  return { vt, app, copied, notices, nav }
}

async function view(vt: VirtualTerminal): Promise<string[]> {
  await vt.waitForRender()
  return vt.getViewport()
}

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

function frameBounds(lines: readonly string[]): { top: number; bottom: number } | undefined {
  const top = lines.findIndex(line => line.includes('╭'))
  const bottom = lines.findIndex(line => line.includes('╰'))
  return top >= 0 && bottom >= top ? { top, bottom } : undefined
}

function seedTranscript(app: TuiApp): void {
  app.setTranscript(Array.from({ length: 60 }, (_, index) => ({
    kind: 'user' as const,
    turn: index + 1,
    text: `TRANSCRIPT-LINE-${String(index).padStart(2, '0')}`,
  })))
}

async function putTranscriptInHistory(h: Harness): Promise<number> {
  wheel(h.vt, 'up', { x: 10, y: 5 })
  await view(h.vt)
  const scroll = h.app.fullscreenScrollForTest()
  assert.ok(scroll !== undefined && scroll.scrollTop > 0,
    `precondition: transcript browsing history\n${JSON.stringify(scroll)}`)
  return scroll.scrollTop
}

function activeFlow(app: TuiApp): {
  draftSnapshot(): unknown
  interactionIdentity(): string
  readonly bodyScroll: number
} {
  return (app as unknown as {
    activeQuestions: {
      flow: {
        draftSnapshot(): unknown
        interactionIdentity(): string
        readonly bodyScroll: number
      }
    }
  }).activeQuestions.flow
}

function peekBarRow(lines: readonly string[], label = '‣ Question'): number {
  const row = lines.findIndex(line => line.includes(label) && line.includes('Esc return'))
  assert.ok(row >= 0, `Peek bar missing:\n${lines.join('\n')}`)
  return row
}

const LONG_DETAIL = Array.from({ length: 60 }, (_, index) =>
  `detail-${String(index).padStart(2, '0')} ${'y'.repeat(70)}`).join('\n')
const LONG_ARGUMENTS = Array.from({ length: 120 }, (_, index) =>
  `arg-${String(index).padStart(3, '0')}`).join('\n')

test('fullscreen hover wheel scrolls the transcript above Question and Approval while body wheels stay local', async () => {
  const h = startApp(80, 24)
  seedTranscript(h.app)
  h.app.setWheelScrollLines(3)
  h.app.setFullscreen(true)
  await view(h.vt)
  const transcriptStart = await putTranscriptInHistory(h)

  let settled = false
  const question = h.app.askQuestions([{
    id: 'q-wheel',
    header: 'WHEEL-QUESTION',
    question: 'WHEEL-QUESTION?',
    detail: LONG_DETAIL,
    options: [{ label: 'ALPHA' }],
  }]).then(value => { settled = true; return value })
  question.catch(() => {})
  let lines = await view(h.vt)
  let bounds = frameBounds(lines)
  assert.ok(bounds !== undefined && bounds.top > 3, `Question must leave transcript rows above it:\n${lines.join('\n')}`)

  wheel(h.vt, 'down', cellOf(lines, 'detail-00'))
  lines = await view(h.vt)
  assert.ok(activeFlow(h.app).bodyScroll > 0, 'a wheel over the Question body scrolls that body')
  assert.equal(h.app.fullscreenScrollForTest()!.scrollTop, transcriptStart,
    'a Question body wheel must not move the transcript')

  const scrolled = lines.join('\n')
  const current = frameBounds(lines)
  assert.ok(current !== undefined)
  wheel(h.vt, 'down', { x: 10, y: current.top + 2 })
  wheel(h.vt, 'down', cellOf(lines, 'Cancel'))
  wheel(h.vt, 'down', { x: 10, y: current.bottom + 1 })
  lines = await view(h.vt)
  assert.equal(lines.join('\n'), scrolled, 'Question chrome and footer wheels stay inert')
  assert.equal(h.app.fullscreenScrollForTest()!.scrollTop, transcriptStart)

  wheel(h.vt, 'down', { x: 10, y: 3 })
  lines = await view(h.vt)
  assert.ok(h.app.fullscreenScrollForTest()!.scrollTop > transcriptStart,
    'a wheel above the Question frame scrolls the transcript natively')
  assert.equal(settled, false)
  assert.ok(frameBounds(lines) !== undefined, 'the Question remains mounted')

  h.vt.sendInput('\x1b')
  await assert.rejects(question, /cancelled/u)
  await view(h.vt)

  const approvalStart = h.app.fullscreenScrollForTest()!.scrollTop
  const decision = h.app.showApprovalPrompt({
    toolName: 'bash',
    reason: 'WHEEL-APPROVAL?',
    arguments: LONG_ARGUMENTS,
  })
  lines = await view(h.vt)
  bounds = frameBounds(lines)
  assert.ok(bounds !== undefined && bounds.top > 3, `Approval must leave transcript rows above it:\n${lines.join('\n')}`)
  assert.ok(lines.join('\n').includes('arg-000'))

  const approvalBody = cellOf(lines, 'arg-000')
  for (let index = 0; index < 3; index += 1) wheel(h.vt, 'down', approvalBody)
  lines = await view(h.vt)
  assert.ok(!lines.join('\n').includes('arg-000'), 'a wheel over the Approval body scrolls it')
  assert.equal(h.app.fullscreenScrollForTest()!.scrollTop, approvalStart,
    'an Approval body wheel must not move the transcript')

  const approvalScrolled = lines.join('\n')
  const approvalBounds = frameBounds(lines)
  assert.ok(approvalBounds !== undefined)
  wheel(h.vt, 'down', cellOf(lines, '[y] Allow once'))
  wheel(h.vt, 'down', { x: 10, y: approvalBounds.bottom + 1 })
  lines = await view(h.vt)
  assert.equal(lines.join('\n'), approvalScrolled, 'Approval action-bar/footer wheels stay inert')
  assert.equal(h.app.fullscreenScrollForTest()!.scrollTop, approvalStart)

  wheel(h.vt, 'down', { x: 10, y: 3 })
  lines = await view(h.vt)
  assert.ok(h.app.fullscreenScrollForTest()!.scrollTop > approvalStart,
    'a wheel above the Approval frame scrolls the transcript natively')
  assert.ok(lines.join('\n').includes('Approve bash?'), 'the Approval stays mounted')
  h.vt.sendInput('n')
  assert.equal(await decision, 'rejected')
})

test('stale resize, a held paint fence and raised overlays keep modal pointer and Peek keys local', async () => {
  const h = startApp(100, 30)
  seedTranscript(h.app)
  h.app.setFullscreen(true)
  await view(h.vt)
  const history = await putTranscriptInHistory(h)
  const realRequestRender = h.app.requestRender.bind(h.app)
  let paintHeld = true
  h.app.requestRender = () => {
    if (!paintHeld) realRequestRender()
  }
  const controller = new AbortController()
  const question = h.app.askQuestions([{
    id: 'q-fenced',
    header: 'FENCED-QUESTION',
    question: 'FENCED-QUESTION?',
    detail: LONG_DETAIL,
    options: [{ label: 'ALPHA' }],
  }], controller.signal)
  question.catch(() => {})
  // The modal frame is mounted before its first paint: its geometry is still
  // stale/zero, so wheel input must be consumed without scrolling either plane.
  wheel(h.vt, 'down', { x: 10, y: 3 })
  wheel(h.vt, 'down', { x: 10, y: 12 })
  assert.equal(h.app.fullscreenScrollForTest()!.scrollTop, history,
    'an unpainted stale frame must not scroll the transcript')
  assert.equal(activeFlow(h.app).bodyScroll, 0,
    'an unpainted stale frame must not scroll the modal body')
  paintHeld = false
  realRequestRender()
  let lines = await view(h.vt)
  const bounds = frameBounds(lines)
  assert.ok(bounds !== undefined)
  assert.ok(lines.join('\n').includes('FENCED-QUESTION?'), 'the stale fence clears after the repaint')

  const overlay = h.app.showAdvancedInteractiveOverlay({
    render: () => ({ kind: 'text' as const, spans: [{ text: 'OVERLAY-COVER' }] }),
  }, { width: 30, maxHeight: 5 })
  overlay.focus()
  lines = await view(h.vt)
  const overlayCell = cellOf(lines, 'OVERLAY-COVER')
  const scrollBeforeOverlayWheel = h.app.fullscreenScrollForTest()!.scrollTop
  wheel(h.vt, 'down', overlayCell)
  await view(h.vt)
  assert.equal(activeFlow(h.app).bodyScroll, 0, 'the focused overlay owns its wheel plane')
  assert.equal(h.app.fullscreenScrollForTest()!.scrollTop, scrollBeforeOverlayWheel)
  h.vt.sendInput('\x1bm')
  h.vt.sendInput('\x1bp')
  await view(h.vt)
  assert.deepEqual(h.copied, [], 'a focused overlay blocks Copy Markdown')
  overlay.close()
  lines = await view(h.vt)
  assert.equal(lines.some(line => line.includes('Esc return')), false,
    'the covered modal was not toggled into Peek')
  h.vt.sendInput('\x1bp')
  lines = await view(h.vt)
  assert.ok(peekBarRow(lines) >= 0, 'Peek enters once the overlay leaves')

  const peekOverlay = h.app.showAdvancedInteractiveOverlay({
    render: () => ({ kind: 'text' as const, spans: [{ text: 'PEEK-OVERLAY-COVER' }] }),
  }, { width: 30, maxHeight: 5 })
  peekOverlay.focus()
  lines = await view(h.vt)
  const peekOverlayCell = cellOf(lines, 'PEEK-OVERLAY-COVER')
  const scrollBeforePeekOverlay = h.app.fullscreenScrollForTest()!.scrollTop
  wheel(h.vt, 'down', peekOverlayCell)
  h.vt.sendInput('\x1bm')
  h.vt.sendInput('\x1bp')
  await view(h.vt)
  assert.deepEqual(h.copied, [], 'a focused overlay above Peek blocks Copy Markdown')
  assert.equal(h.app.fullscreenScrollForTest()!.scrollTop, scrollBeforePeekOverlay)
  peekOverlay.close()
  lines = await view(h.vt)
  assert.ok(peekBarRow(lines) >= 0, 'overlay keys did not restore the Peeked modal')

  controller.abort()
  await assert.rejects(question, /cancelled/u)

  const approval = h.app.showApprovalPrompt({
    toolName: 'bash',
    reason: 'APPROVAL-OVERLAY-WHEEL',
    arguments: LONG_ARGUMENTS,
  })
  lines = await view(h.vt)
  assert.ok(lines.join('\n').includes('arg-000'))
  const approvalOverlay = h.app.showAdvancedInteractiveOverlay({
    render: () => ({ kind: 'text' as const, spans: [{ text: 'APPROVAL-OVERLAY-COVER' }] }),
  }, { width: 34, maxHeight: 5 })
  approvalOverlay.focus()
  lines = await view(h.vt)
  const approvalOverlayCell = cellOf(lines, 'APPROVAL-OVERLAY-COVER')
  const approvalBeforeOverlayWheel = lines.join('\n')
  const scrollBeforeApprovalOverlay = h.app.fullscreenScrollForTest()!.scrollTop
  wheel(h.vt, 'down', approvalOverlayCell)
  lines = await view(h.vt)
  assert.equal(h.app.fullscreenScrollForTest()!.scrollTop, scrollBeforeApprovalOverlay)
  assert.equal(lines.join('\n'), approvalBeforeOverlayWheel,
    'a focused overlay blocks the Approval body wheel')
  approvalOverlay.close()
  h.vt.sendInput('n')
  assert.equal(await approval, 'rejected')
})

test('Question Peek preserves state, scrolls the transcript by keys, absorbs inert keys and restores in every way', async () => {
  const h = startApp(100, 30)
  seedTranscript(h.app)
  h.app.setFullscreen(true)
  await view(h.vt)
  const controller = new AbortController()
  let settled = false
  const answers = h.app.askQuestions([
    { id: 'q1', header: 'FIRST-PEEK', question: 'FIRST-PEEK?', options: [{ label: 'ALPHA' }, { label: 'BETA' }] },
    { id: 'q2', header: 'SECOND-PEEK', question: 'SECOND-PEEK?' },
  ], controller.signal).then(value => { settled = true; return value })
  answers.catch(() => {})
  await view(h.vt)
  h.vt.sendInput('1')
  await view(h.vt)
  h.vt.sendInput('typed-draft')
  await view(h.vt)
  const before = activeFlow(h.app).draftSnapshot()
  const identity = activeFlow(h.app).interactionIdentity()
  assert.equal(identity, '1:edit', 'precondition: Q2 is in free-text edit')
  assert.deepEqual(before, {
    tab: 1,
    answers: [
      { selected: ['ALPHA'], custom: '', skipped: false },
      { selected: [], custom: 'typed-draft', skipped: false },
    ],
  })

  let lines = await view(h.vt)
  click(h.vt, cellOf(lines, 'Copy MD [Alt+M]'))
  await vi.waitFor(() => assert.equal(h.copied.length, 1))
  assert.ok(h.copied[0]!.includes('- [x] **ALPHA**'))
  assert.ok(h.copied[0]!.includes('> Current input: typed-draft'))
  await vi.waitFor(() => assert.ok(h.notices.includes('Copy sent')))

  lines = await view(h.vt)
  click(h.vt, cellOf(lines, 'Peek [Alt+P]'))
  lines = await view(h.vt)
  let barRow = peekBarRow(lines)
  assert.ok(lines[barRow]!.includes('(2/2) SECOND-PEEK'))
  assert.equal(lines.some(line => line.includes('╭')), false, 'the collapsed frame paints no box')
  assert.equal(settled, false)
  assert.equal(activeFlow(h.app).interactionIdentity(), identity)
  assert.deepEqual(activeFlow(h.app).draftSnapshot(), before)

  h.vt.sendInput('\x1bm')
  await vi.waitFor(() => assert.equal(h.copied.length, 2))
  assert.ok(h.copied[1]!.includes('> Current input: typed-draft'))

  // Every promised transcript scroll key works while the frame stays collapsed.
  h.vt.sendInput('\x1bOH')
  await view(h.vt)
  assert.equal(h.app.fullscreenScrollForTest()!.scrollTop, 0, 'Home jumps to transcript start')
  h.vt.sendInput('j')
  await view(h.vt)
  assert.equal(h.app.fullscreenScrollForTest()!.scrollTop, 1, 'j scrolls one line down')
  h.vt.sendInput('k')
  await view(h.vt)
  assert.equal(h.app.fullscreenScrollForTest()!.scrollTop, 0, 'k scrolls one line up')
  h.vt.sendInput('\x1b[B')
  await view(h.vt)
  assert.equal(h.app.fullscreenScrollForTest()!.scrollTop, 1, 'down scrolls one line')
  h.vt.sendInput('\x1b[A')
  await view(h.vt)
  assert.equal(h.app.fullscreenScrollForTest()!.scrollTop, 0, 'up scrolls one line')
  const page = Math.max(1, h.app.fullscreenScrollForTest()!.viewportHeight - 1)
  h.vt.sendInput('\x1b[6~')
  await view(h.vt)
  assert.equal(h.app.fullscreenScrollForTest()!.scrollTop, page, 'PageDown moves one page')
  h.vt.sendInput('\x1b[5~')
  await view(h.vt)
  assert.equal(h.app.fullscreenScrollForTest()!.scrollTop, 0, 'PageUp moves one page back')
  h.vt.sendInput('\x1bOF')
  await view(h.vt)
  const endScroll = h.app.fullscreenScrollForTest()!
  assert.equal(endScroll.scrollTop, endScroll.maxScrollTop, 'End jumps to transcript end')
  h.vt.sendInput('\x1b[1;5A')
  h.vt.sendInput('\x1b[1;5B')
  await view(h.vt)
  assert.equal(h.nav.older, 1, 'Ctrl+Up reaches the older-turn seam')
  assert.equal(h.nav.newer, 1, 'Ctrl+Down reaches the newer-turn seam')
  lines = await view(h.vt)
  barRow = peekBarRow(lines)
  const barCell = { x: 70, y: barRow + 1 }
  const scrollBeforeBarWheel = h.app.fullscreenScrollForTest()!.scrollTop
  wheel(h.vt, 'down', barCell)
  await view(h.vt)
  assert.equal(h.app.fullscreenScrollForTest()!.scrollTop, scrollBeforeBarWheel,
    'a wheel on the Peek bar is inert')

  // Non-scroll keys are absorbed with zero effect on the pending Question/editor.
  h.vt.sendInput('1')
  h.vt.sendInput(' ')
  h.vt.sendInput('y')
  h.vt.sendInput('n')
  h.vt.sendInput('\x03')
  h.vt.sendInput('ignored')
  await view(h.vt)
  assert.equal(settled, false)
  assert.equal(h.nav.exits, 0)
  assert.deepEqual(activeFlow(h.app).draftSnapshot(), before)
  assert.equal(activeFlow(h.app).interactionIdentity(), identity)
  assert.ok(peekBarRow(await view(h.vt)) >= 0)

  // Enter, Esc, Alt+P and clicking anywhere on the one-line bar restore the frame.
  h.vt.sendInput('\r')
  lines = await view(h.vt)
  assert.ok(lines.join('\n').includes('SECOND-PEEK?') && lines.some(line => line.includes('╭')))
  assert.deepEqual(activeFlow(h.app).draftSnapshot(), before)

  h.vt.sendInput('\x1bp')
  lines = await view(h.vt)
  peekBarRow(lines)
  h.vt.sendInput('\x1b')
  lines = await view(h.vt)
  assert.ok(lines.join('\n').includes('typed-draft'), 'Esc restores the live draft')

  h.vt.sendInput('\x1bp')
  await view(h.vt)
  h.vt.sendInput('\x1bp')
  lines = await view(h.vt)
  assert.ok(lines.join('\n').includes('SECOND-PEEK?'), 'Alt+P toggles Peek off')

  h.vt.sendInput('\x1bp')
  lines = await view(h.vt)
  barRow = peekBarRow(lines)
  click(h.vt, { x: 70, y: barRow + 1 })
  lines = await view(h.vt)
  assert.ok(lines.join('\n').includes('typed-draft'), 'clicking the bar restores the frame')
  assert.equal(activeFlow(h.app).interactionIdentity(), identity)
  assert.deepEqual(activeFlow(h.app).draftSnapshot(), before)

  // Keyboard input invalidates a pressed bar click; a resize between press
  // and release rejects it too.
  h.vt.sendInput('\x1bp')
  lines = await view(h.vt)
  barRow = peekBarRow(lines)
  press(h.vt, { x: 70, y: barRow + 1 })
  h.vt.sendInput('x')
  await view(h.vt)
  release(h.vt, { x: 70, y: barRow + 1 })
  lines = await view(h.vt)
  peekBarRow(lines)
  assert.equal(lines.join('\n').includes('SECOND-PEEK?'), false,
    'a keyboard input between press and release invalidates the bar click')
  barRow = peekBarRow(lines)
  press(h.vt, { x: 70, y: barRow + 1 })
  h.vt.resize(90, 30)
  await view(h.vt)
  release(h.vt, { x: 70, y: barRow + 1 })
  lines = await view(h.vt)
  peekBarRow(lines)
  assert.equal(lines.join('\n').includes('SECOND-PEEK?'), false,
    'the stale press did not restore the frame')
  h.vt.sendInput('\r')
  await view(h.vt)
  controller.abort()
  await assert.rejects(answers, /cancelled|aborted/u)
})

test('a non-resize fullscreen repaint does not invalidate a Peek bar press', async () => {
  const h = startApp(100, 30)
  h.app.setFullscreen(true)
  await view(h.vt)
  const controller = new AbortController()
  const pending = h.app.askQuestions([{
    id: 'repaint-peek',
    header: 'REPAINT-PEEK',
    question: 'REPAINT-PEEK?',
    options: [{ label: 'ALPHA' }],
  }], controller.signal)
  pending.catch(() => {})
  await view(h.vt)
  h.vt.sendInput('\x1bp')
  let lines = await view(h.vt)
  const barRow = peekBarRow(lines)
  press(h.vt, { x: 70, y: barRow + 1 })
  h.app.requestRender()
  await view(h.vt)
  release(h.vt, { x: 70, y: barRow + 1 })
  lines = await view(h.vt)
  assert.ok(lines.join('\n').includes('REPAINT-PEEK?') && lines.some(line => line.includes('╭')),
    'release after a non-resize repaint still restores the frame')
  assert.equal(lines.some(line => line.includes('Esc return')), false)
  controller.abort()
  await assert.rejects(pending, /cancelled|aborted/u)
})

test('Approval Peek preserves expanded scrolled state, absorbs decisions and copies Markdown while keeping raw Copy args', async () => {
  const h = startApp(120, 36)
  seedTranscript(h.app)
  h.app.setFullscreen(true)
  await view(h.vt)
  const history = await putTranscriptInHistory(h)
  let settled = false
  const decision = h.app.showApprovalPrompt({
    toolName: 'bash',
    reason: 'APPROVAL-PEEK?',
    arguments: LONG_ARGUMENTS,
    danger: true,
  }).then(outcome => { settled = true; return outcome })
  let lines = await view(h.vt)
  assert.ok(lines.join('\n').includes('Approve bash?'))
  h.vt.sendInput('e')
  await view(h.vt)
  lines = await view(h.vt)
  assert.ok(lines.join('\n').includes('[e] Collapse'), 'precondition: the approval is expanded')
  h.vt.sendInput('\x1bOF')
  lines = await view(h.vt)
  assert.ok(lines.join('\n').includes('arg-119'), 'precondition: the approval body is at its tail')

  h.vt.sendInput('\x1bp')
  lines = await view(h.vt)
  let barRow = peekBarRow(lines, '⚠ Approval')
  assert.ok(lines[barRow]!.includes('⚠ Approval: bash'))
  assert.equal(lines.some(line => line.includes('╭')), false)
  assert.equal(settled, false)

  // Wheel above the bar scrolls the transcript; wheel on the bar stays inert.
  wheel(h.vt, 'up', { x: 10, y: 3 })
  await view(h.vt)
  const scrollBefore = h.app.fullscreenScrollForTest()!.scrollTop
  const scrollBeforeState = h.app.fullscreenScrollForTest()!
  assert.ok(scrollBeforeState.scrollTop < scrollBeforeState.maxScrollTop,
    `precondition: transcript has room to scroll down: ${JSON.stringify(scrollBeforeState)} historical=${history}`)
  wheel(h.vt, 'down', { x: 10, y: 3 })
  await view(h.vt)
  const scrollAfter = h.app.fullscreenScrollForTest()!
  assert.ok(scrollAfter.scrollTop > scrollBefore,
    `wheel above Peek bar must scroll transcript: before=${scrollBefore} after=${JSON.stringify(scrollAfter)}`)
  const scrollAfterHover = h.app.fullscreenScrollForTest()!.scrollTop
  lines = await view(h.vt)
  barRow = peekBarRow(lines, '⚠ Approval')
  wheel(h.vt, 'down', { x: 70, y: barRow + 1 })
  await view(h.vt)
  assert.equal(h.app.fullscreenScrollForTest()!.scrollTop, scrollAfterHover)

  for (const key of ['y', 'n', '1', ' ', '\x03', 'ignored']) {
    h.vt.sendInput(key)
  }
  await view(h.vt)
  assert.equal(settled, false, 'approval decision and typing keys stay inert in Peek')
  assert.equal(h.nav.exits, 0)

  h.vt.sendInput('\x1bm')
  await vi.waitFor(() => assert.equal(h.copied.length, 1))
  assert.ok(h.copied[0]!.includes('## ⚠ Approval: `bash`'))
  assert.ok(h.copied[0]!.includes('> **Warning:** Dangerous command — review carefully'))
  assert.ok(h.copied[0]!.includes('### Arguments'))
  assert.ok(h.copied[0]!.includes('arg-000'))
  await vi.waitFor(() => assert.ok(h.notices.includes('Copy sent')))

  h.vt.sendInput('\r')
  lines = await view(h.vt)
  assert.ok(lines.join('\n').includes('[e] Collapse'), 'Enter restores expanded state')
  assert.ok(lines.join('\n').includes('arg-119'), 'Enter restores the scroll position')
  assert.equal(settled, false)

  click(h.vt, cellOf(lines, '[Alt+P] Peek'))
  lines = await view(h.vt)
  barRow = peekBarRow(lines, '⚠ Approval')
  click(h.vt, { x: 110, y: barRow + 1 })
  lines = await view(h.vt)
  assert.ok(lines.join('\n').includes('Approve bash?'), 'clicking the Peek bar restores Approval')
  assert.ok(lines.join('\n').includes('[e] Collapse'))

  click(h.vt, cellOf(lines, '[Alt+M] Copy MD'))
  await vi.waitFor(() => assert.equal(h.copied.length, 2))
  assert.ok(h.copied[1]!.includes('## ⚠ Approval: `bash`'))
  lines = await view(h.vt)
  click(h.vt, cellOf(lines, '[c] Copy args'))
  await vi.waitFor(() => assert.equal(h.copied.length, 3))
  assert.equal(h.copied[2], LONG_ARGUMENTS, 'Copy args still carries the exact raw bytes')
  h.vt.sendInput('n')
  assert.equal(await decision, 'rejected')
})

test('Copy Markdown redacts masked Regular free text, ignores Regular Peek, and works on Review and PlanReview', async () => {
  const regular = startApp(80, 24)
  const regularController = new AbortController()
  const secret = regular.app.askQuestions([{
    id: 'secret',
    header: 'MASKED-PROMPT',
    question: 'MASKED-PROMPT?',
    masked: true,
  }], regularController.signal)
  secret.catch(() => {})
  await view(regular.vt)
  regular.vt.sendInput('TOP-SECRET-TOKEN')
  await view(regular.vt)
  regular.vt.sendInput('\x1bm')
  await vi.waitFor(() => assert.equal(regular.copied.length, 1))
  assert.ok(regular.copied[0]!.includes('## Question: MASKED-PROMPT'))
  assert.ok(regular.copied[0]!.includes('> Current input: [redacted]'))
  assert.equal(regular.copied[0]!.includes('TOP-SECRET-TOKEN'), false)
  await vi.waitFor(() => assert.ok(regular.notices.includes('Copy sent')))
  regular.vt.sendInput('\x1bp')
  let lines = await view(regular.vt)
  assert.ok(lines.join('\n').includes('MASKED-PROMPT?') && lines.some(line => line.includes('╭')))
  assert.equal(lines.some(line => line.includes('Esc return')), false, 'Regular Alt+P never creates a Peek bar')
  regularController.abort()
  await assert.rejects(secret, /cancelled|aborted/u)
  const regularApproval = regular.app.showApprovalPrompt({
    toolName: 'bash',
    reason: 'REGULAR-APPROVAL',
    arguments: '{"command":"echo raw"}',
  })
  await view(regular.vt)
  regular.vt.sendInput('\x1bm')
  await vi.waitFor(() => assert.equal(regular.copied.length, 2))
  assert.ok(regular.copied[1]!.includes('## Approval: `bash`'))
  assert.ok(regular.copied[1]!.includes('### Command'))
  regular.vt.sendInput('n')
  assert.equal(await regularApproval, 'rejected')
  regular.app.dispose()

  const full = startApp(100, 30)
  full.app.setFullscreen(true)
  await view(full.vt)
  const reviewController = new AbortController()
  const review = full.app.askQuestions([
    { id: 'r1', question: 'REVIEW-ONE?', options: [{ label: 'ALPHA' }, { label: 'BETA' }] },
    { id: 'r2', question: 'REVIEW-TWO?', options: [{ label: 'GAMMA' }, { label: 'DELTA' }] },
  ], reviewController.signal)
  review.catch(() => {})
  await view(full.vt)
  full.vt.sendInput('1')
  await view(full.vt)
  full.vt.sendInput('2')
  lines = await view(full.vt)
  assert.ok(lines.join('\n').includes('Review your answer before submit'))
  full.vt.sendInput('\x1bm')
  await vi.waitFor(() => assert.equal(full.copied.length, 1))
  assert.ok(full.copied[0]!.includes('## Questions (2)'))
  assert.ok(full.copied[0]!.includes('- [x] **ALPHA**'))
  assert.ok(full.copied[0]!.includes('- [x] **DELTA**'))
  reviewController.abort()
  await assert.rejects(review, /cancelled|aborted/u)

  seedTranscript(full.app)
  full.app.setFullscreen(true)
  await view(full.vt)
  const history = await putTranscriptInHistory(full)
  const planController = new AbortController()
  const plan = full.app.askQuestions([{
    id: 'plan-review',
    header: 'Plan review',
    question: 'Approve the plan?',
    detail: '# Plan\n\n- step one\n- step two',
    options: [{ label: 'Keep planning' }, { label: 'Approve' }],
    intent: { kind: 'plan-review', approve: 'Approve', callId: 'call-plan' },
  }], planController.signal)
  plan.catch(() => {})
  lines = await view(full.vt)
  assert.ok(lines.join('\n').includes('Plan review'), `precondition: PlanReview is active:\n${lines.join('\n')}`)
  full.vt.sendInput('\x1bp')
  lines = await view(full.vt)
  assert.ok(lines.join('\n').includes('Plan review') && lines.some(line => line.includes('╭')))
  assert.equal(lines.some(line => line.includes('Esc return')), false, 'Alt+P never peeks PlanReview')
  wheel(full.vt, 'down', { x: 10, y: 3 })
  await view(full.vt)
  assert.ok(full.app.fullscreenScrollForTest()!.scrollTop > history,
    'PlanReview keeps the existing transcript wheel path')
  full.vt.sendInput('\x1bm')
  await vi.waitFor(() => assert.equal(full.copied.length, 2))
  assert.ok(full.copied[1]!.includes('## Question: Plan review'))
  assert.ok(full.copied[1]!.includes('- [ ] **Keep planning**'))
  planController.abort()
  await assert.rejects(plan, /cancelled|aborted/u)
})

test('safe disclosure clicks above a collapsed Peek bar remain active for the pending modal', async () => {
  const h = startApp(100, 32)
  h.app.setFullscreen(true)
  await view(h.vt)
  h.app.setTodoSummary(Array.from({ length: 8 }, (_, index) => ({
    content: `TODO-PEEK-${String(index).padStart(2, '0')}`,
    status: 'pending' as const,
  })))
  h.app.toggleTodoPanel()
  await view(h.vt)
  assert.equal(h.app.isTodoPanelVisible(), true)
  const controller = new AbortController()
  let settled = false
  const pending = h.app.askQuestions([{
    id: 'q-safe',
    header: 'SAFE-PEEK',
    question: 'SAFE-PEEK?',
    options: [{ label: 'ALPHA' }],
  }], controller.signal).then(value => { settled = true; return value })
  pending.catch(() => {})
  await view(h.vt)
  h.vt.sendInput('\x1bp')
  let lines = await view(h.vt)
  peekBarRow(lines)
  click(h.vt, cellOf(lines, 'TODO-PEEK-00'))
  lines = await view(h.vt)
  assert.equal(h.app.isTodoPanelExpanded(), true, 'the safe Todo disclosure click still works above Peek')
  assert.ok(peekBarRow(lines) >= 0, 'the Peek bar stays mounted')
  assert.equal(settled, false)
  controller.abort()
  await assert.rejects(pending, /cancelled|aborted/u)
})

test('Peek clears on queued handover, Regular switches and Alt+P stays a Regular no-op', async () => {
  const h = startApp(100, 30)
  h.app.setFullscreen(true)
  await view(h.vt)
  const firstController = new AbortController()
  const first = h.app.askQuestions([{
    id: 'handover-a',
    header: 'HANDOVER-A',
    question: 'HANDOVER-A?',
    options: [{ label: 'ALPHA' }],
  }], firstController.signal)
  first.catch(() => {})
  await view(h.vt)
  h.vt.sendInput('\x1bp')
  peekBarRow(await view(h.vt))
  const secondController = new AbortController()
  const second = h.app.askQuestions([{
    id: 'handover-b',
    header: 'HANDOVER-B',
    question: 'HANDOVER-B?',
    options: [{ label: 'BETA' }],
  }], secondController.signal)
  second.catch(() => {})
  await view(h.vt)
  firstController.abort()
  await assert.rejects(first, /cancelled|aborted/u)
  let lines = await view(h.vt)
  assert.ok(lines.join('\n').includes('HANDOVER-B?'), 'the queued flow takes over')
  assert.ok(lines.some(line => line.includes('╭')), 'the successor paints expanded, not as a Peek bar')
  assert.equal(lines.some(line => line.includes('Esc return')), false)
  secondController.abort()
  await assert.rejects(second, /cancelled|aborted/u)

  const thirdController = new AbortController()
  const third = h.app.askQuestions([{
    id: 'surface-c',
    header: 'SURFACE-C',
    question: 'SURFACE-C?',
    options: [{ label: 'GAMMA' }],
  }], thirdController.signal)
  third.catch(() => {})
  await view(h.vt)
  h.vt.sendInput('\x1bp')
  peekBarRow(await view(h.vt))
  h.app.setFullscreen(false)
  lines = await view(h.vt)
  assert.ok(lines.join('\n').includes('SURFACE-C?') && lines.some(line => line.includes('╭')))
  assert.equal(lines.some(line => line.includes('Esc return')), false)
  assert.equal(h.app.fullscreenScrollForTest(), undefined)
  h.vt.sendInput('\x1bp')
  lines = await view(h.vt)
  assert.ok(lines.join('\n').includes('SURFACE-C?') && lines.some(line => line.includes('╭')))
  assert.equal(lines.some(line => line.includes('Esc return')), false)
  thirdController.abort()
  await assert.rejects(third, /cancelled|aborted/u)
})

test('narrow 44-column modals keep visible decisions and a one-line Peek bar without overflow', async () => {
  const h = startApp(44, 24)
  h.app.setFullscreen(true)
  await view(h.vt)
  const approval = h.app.showApprovalPrompt({
    toolName: 'bash',
    arguments: LONG_ARGUMENTS,
  })
  let lines = await view(h.vt)
  assert.ok(lines.every(line => line.length <= 44), `approval viewport rows fit 44 cols:\n${lines.join('\n')}`)
  assert.ok(lines.join('\n').includes('Approve bash?'))
  const joined = lines.join('\n')
  assert.ok(joined.includes('[y] Allow') && joined.includes('[n] Reject') && joined.includes('[Esc] Cancel'))
  assert.equal(joined.includes('Copy MD'), false, 'narrow approval drops optional Copy MD')
  assert.equal(joined.includes('Peek'), false, 'narrow approval drops optional Peek')
  h.vt.sendInput('\x1bp')
  lines = await view(h.vt)
  const barRow = peekBarRow(lines, '‣ Approval')
  assert.ok(lines[barRow]!.includes('Esc return'))
  assert.ok(lines.every(line => line.length <= 44))
  h.vt.sendInput('\r')
  await view(h.vt)
  h.vt.sendInput('n')
  assert.equal(await approval, 'rejected')

  const narrowController = new AbortController()
  const narrowQuestion = h.app.askQuestions([{
    id: 'narrow-q',
    question: 'NARROW-QUESTION?',
    options: [{ label: 'ALPHA' }],
  }], narrowController.signal)
  narrowQuestion.catch(() => {})
  lines = await view(h.vt)
  assert.ok(lines.join('\n').includes('NARROW-QUESTION?'))
  assert.ok(lines.every(line => line.length <= 44), `question viewport rows fit 44 cols:\n${lines.join('\n')}`)
  assert.ok(frameBounds(lines) !== undefined)
  narrowController.abort()
  await assert.rejects(narrowQuestion, /cancelled|aborted/u)
})
