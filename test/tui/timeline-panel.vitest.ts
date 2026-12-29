/**
 * TimelinePanel rendering, keyboard routing, AltScreen pointer journeys,
 * stale-click fencing and unsafe-text sanitization.
 * @module @xmoon76/dsh-pi-tui/tui/timeline-panel.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import type { TUI, TuiMouseEvent } from '@xmoon76/pi-tui'
import { TimelinePanel, timelineOverlayGeometry } from '../../src/tui/timeline/timeline-panel.ts'
import type { TimelineController, TimelineOverlayState } from '../../src/app/timeline/controller.ts'
import type {
  TimelineAnnotationTargetView,
  TimelinePriority,
  TimelineViewSnapshot,
} from '../../src/domain/timeline/types.ts'
import { loadTimelineHeadless } from '../../src/runtime/timeline/loader.ts'

const NOW = 1_800_000_000_000
const DOWN = '\x1b[B'
const UP = '\x1b[A'
const RIGHT = '\x1b[C'
const LEFT = '\x1b[D'
const ENTER = '\r'
const ESC = '\x1b'
const TAB = '\t'

function task(id: string, parent: string | null, title: string, status: TimelineTaskValue, extra: Partial<{
  done: readonly [number, number]
  timeShare: number
  priority: TimelinePriority
  description: string
  note: string
}> = {}) {
  return {
    id, parent, title,
    description: extra.description ?? '', status,
    done: extra.done ?? (status === 'done' ? [1, 1] as const : status === 'active' ? [1, 2] as const : [0, 1] as const),
    timeShare: extra.timeShare ?? 1,
    remaining: null, mode: 'serial' as const,
    note: extra.note ?? '', details: '',
    priority: extra.priority ?? null,
    createdAt: NOW, updatedAt: NOW, history: [],
  }
}
type TimelineTaskValue = 'pending' | 'active' | 'paused' | 'blocked' | 'done' | 'retired'

function baseView(): TimelineViewSnapshot {
  return {
    trees: [{
      id: 'tree-1', title: 'Release Plan', description: 'Ship it', createdAt: NOW,
      tasks: [
        task('g1', null, 'Group goal', 'active'),
        task('t1', 'g1', 'First step', 'done', { timeShare: 1 }),
        task('t2', 'g1', 'Second step', 'active', { timeShare: 1, note: 'working' }),
        task('t3', null, 'Removed item', 'retired', { priority: 'P2' }),
      ],
    }],
    annotations: [{
      id: 'note-0123456789abcdef',
      target: { kind: 'task', tree: 'tree-1', task: 'g1' },
      text: 'Please pause this plan',
      createdAt: NOW,
      reply: { text: 'Will do', createdAt: NOW + 1 },
      control: { action: 'pause', delivery: 'accepted', outcome: { status: 'applied', at: NOW + 1 } },
    }],
    activeTreeId: 'tree-1',
    reports: [
      {
        id: 'report-old', level: 0, start: NOW - 120_000, end: NOW - 60_000, policy: 'p', children: [],
        source: 'no-activity', toolCount: 0, covered: 0, contextSeq: 1,
        summary: { progress: ['No activity.'], uncertainties: [], userActions: [] },
      },
      {
        id: 'report-new', level: 1, start: NOW - 60_000, end: NOW, policy: 'p', children: ['report-old'],
        source: 'model', toolCount: 4, covered: 2, contextSeq: 2, workMs: 60_000,
        summary: { progress: ['Steady progress'], uncertainties: ['Need review'], userActions: ['Check tests'] },
      },
    ],
    error: null,
  }
}

function readyState(overrides: Partial<TimelineOverlayState> = {}): TimelineOverlayState {
  return {
    status: 'ready',
    view: baseView(),
    errorMessage: undefined,
    settings: { available: true, progressDecimals: 2, segmentedProgress: true, reportsEnabled: true },
    writable: true,
    actionInFlight: false,
    notice: undefined,
    subjectKind: 'main',
    ...overrides,
  }
}

class FakeController {
  state: TimelineOverlayState
  readonly sends: Array<{ action: 'pause' | 'resume'; tree: { id: string; title: string }; task?: { id: string; title: string } }> = []
  readonly priorities: Array<{ tree: string; task: string; priority: TimelinePriority }> = []
  readonly annotations: Array<{ id: string; target: TimelineAnnotationTargetView; text: string }> = []
  annotationSettled: ((saved: boolean) => void) | undefined
  closeCalls = 0

  constructor(state: TimelineOverlayState) { this.state = state }
  overlayState(): TimelineOverlayState { return this.state }
  settingsSnapshot() { return this.state.settings }
  hasActiveTree(): boolean { return this.state.status === 'ready' && this.state.view?.activeTreeId !== null }
  requestSend(action: 'pause' | 'resume', tree: { id: string; title: string }, task?: { id: string; title: string }): void {
    this.sends.push({ action, tree, ...(task === undefined ? {} : { task }) })
  }
  requestPriority(tree: string, taskId: string, priority: TimelinePriority): void {
    this.priorities.push({ tree, task: taskId, priority })
  }
  requestAnnotation(id: string, target: TimelineAnnotationTargetView, text: string, onSettled: (saved: boolean) => void): void {
    this.annotations.push({ id, target, text })
    this.annotationSettled = onSettled
  }
  closeOverlay(): void { this.closeCalls += 1 }
  isOverlayOpen(): boolean { return true }
}

function mount(state: TimelineOverlayState = readyState(), toggleToken = 'TOGGLE') {
  const controller = new FakeController(state)
  const screen = { terminal: { columns: 160, rows: 40 } }
  let renderCalls = 0
  const panel = new TimelinePanel({
    controller: controller as unknown as TimelineController,
    requestRender: () => { renderCalls += 1 },
    screen: () => screen as unknown as TUI,
    close: () => { controller.closeCalls += 1 },
    isToggleAction: data => data === toggleToken,
    displayTodos: () => [
      { content: 'Saved todo one', status: 'in_progress' },
      { content: 'Saved todo two', status: 'completed' },
    ],
  })
  panel.setMaxRows(30)
  panel.focused = true
  return { controller, panel, screen, get renderCalls() { return renderCalls } }
}

function plain(lines: readonly string[]): string {
  return stripTerminalSequences(lines.join('\n'))
}

function mousePanel(panel: TimelinePanel, width: number, height: number, type: 'press' | 'click', x: number, y: number): void {
  panel.handleMouse({
    type, button: 'left', x, y, width, height,
    screenX: x, screenY: y,
  } as unknown as TuiMouseEvent)
}

function wheelPanel(
  panel: TimelinePanel,
  width: number,
  height: number,
  x: number,
  y: number,
  wheelDelta: number,
): unknown {
  return panel.handleMouse({
    type: 'wheel', button: 'left', x, y, width, height,
    screenX: x, screenY: y, wheelDelta,
  } as unknown as TuiMouseEvent)
}

test('overlay geometry matches the responsive 72–120 width and height bounds', () => {
  const wide = timelineOverlayGeometry(200, 60)
  assert.equal(wide.width, 120)
  assert.equal(wide.maxHeight, 38)
  const medium = timelineOverlayGeometry(120, 36)
  assert.equal(medium.width, 96)
  assert.equal(medium.maxHeight, 27)
  const narrow = timelineOverlayGeometry(72, 24)
  assert.equal(narrow.width, 72)
  assert.equal(narrow.maxHeight, 18)
  const floor = timelineOverlayGeometry(44, 14)
  assert.equal(floor.width, 44)
  assert.equal(floor.maxHeight, 12)
})

test('wide layout renders tabs, tree rows, details, reports and conditional Todo view', async () => {
  await loadTimelineHeadless()
  const { panel } = mount()
  let lines = panel.render(120)
  for (const line of lines) assert.ok(visibleWidth(line) <= 120)
  let frame = plain(lines)
  assert.match(frame, /Timeline/u)
  assert.match(frame, /\[Tasks\]/u)
  assert.match(frame, /\[Reports \(1\)\]/u, 'reports count excludes no-activity reports')
  assert.match(frame, /\[Todo \(2\)\]/u)
  assert.match(frame, /Group goal/u)
  assert.match(frame, /Removed item/u)
  assert.match(frame, /Removed from plan/u)
  assert.match(frame, /Request Pause/u)
  assert.match(frame, /Add Discussion…/u)
  assert.match(frame, /Please pause this plan/u)
  assert.match(frame, /delivery=accepted/u)
  assert.match(frame, /outcome=applied/u)
  assert.match(frame, /Will do/u)
  assert.match(frame, /Esc close/u)

  // Tabs focus -> switch to Reports via keyboard.
  panel.handleInput(TAB)
  panel.handleInput(TAB)
  panel.handleInput(RIGHT)
  lines = panel.render(120)
  frame = plain(lines)
  assert.match(frame, /\[Reports \(1\)\]/u)
  assert.match(frame, /Steady progress/u)
  assert.match(frame, /Need review/u)
  assert.match(frame, /Check tests/u)
  assert.match(frame, /no-activity/u, 'no-activity reports stay visible verbatim')

  // Switch to conditional read-only Todo view.
  panel.handleInput(RIGHT)
  lines = panel.render(120)
  frame = plain(lines)
  assert.match(frame, /Saved Todo items · read-only snapshot/u)
  assert.match(frame, /Saved todo one/u)
  assert.doesNotMatch(frame, /Request Pause/u)
})

test('multi-tree selector supports truncated hit targets and keyboard navigation', async () => {
  await loadTimelineHeadless()
  const base = baseView()
  const longTitle = `Very Long Timeline Tree Title ${'x'.repeat(90)}`
  const first = { ...base.trees[0]!, id: 'tree-long', title: longTitle }
  const second = {
    ...base.trees[0]!,
    id: 'tree-second',
    title: 'Second Tree',
    tasks: [task('second-task', null, 'Second task', 'active')],
  }
  const state = readyState({
    view: { ...base, trees: [first, second], activeTreeId: first.id },
  })
  const leftWidth = Math.floor((120 - 2) * 0.52)
  const selectorRowOf = (lines: readonly string[]): number =>
    lines.findIndex(line => {
      const stripped = stripTerminalSequences(line).slice(0, leftWidth)
      return stripped.startsWith('< ')
    })

  const { panel } = mount(state)
  let lines = panel.render(120)
  let row = selectorRowOf(lines)
  assert.ok(row >= 0, plain(lines))
  let left = stripTerminalSequences(lines[row]!).slice(0, leftWidth)
  assert.ok(left.includes('…'), 'the long tree title is truncated')
  const nextCol = left.lastIndexOf('>')
  assert.ok(nextCol >= 0 && nextCol < leftWidth, `truncated next control stays inside the left pane: ${JSON.stringify(left)}`)
  mousePanel(panel, 120, lines.length, 'press', nextCol, row)
  mousePanel(panel, 120, lines.length, 'click', nextCol, row)
  lines = panel.render(120)
  left = stripTerminalSequences(lines[selectorRowOf(lines)]!).slice(0, leftWidth)
  assert.ok(left.includes('Second Tree (2/2)'), plain(lines))
  const prevCol = left.indexOf('<')
  assert.ok(prevCol >= 0)
  row = selectorRowOf(lines)
  mousePanel(panel, 120, lines.length, 'press', prevCol, row)
  mousePanel(panel, 120, lines.length, 'click', prevCol, row)
  lines = panel.render(120)
  left = stripTerminalSequences(lines[selectorRowOf(lines)]!).slice(0, leftWidth)
  assert.ok(left.includes('Very Long Timeline Tree Title'), plain(lines))
  assert.ok(!left.includes('Second Tree'), plain(lines))

  const keyboard = mount(state)
  keyboard.panel.render(120)
  keyboard.panel.handleInput(TAB)
  keyboard.panel.handleInput(TAB)
  keyboard.panel.handleInput(TAB)
  keyboard.panel.handleInput(RIGHT)
  let keyboardFrame = plain(keyboard.panel.render(120))
  assert.match(keyboardFrame, /\(2\/2\)/u)
  assert.match(keyboardFrame, /Second Tree/u)
  keyboard.panel.handleInput(LEFT)
  keyboardFrame = plain(keyboard.panel.render(120))
  assert.match(keyboardFrame, /Very Long Timeline Tree Title/u)
  assert.ok(!keyboardFrame.includes('Second Tree'))
})

test('wide layout wheel scrolls only the hovered pane', async () => {
  await loadTimelineHeadless()
  const base = baseView()
  const tasks = Array.from({ length: 16 }, (_, index) => task(
    `many-${index}`,
    null,
    `Task ${String(index).padStart(2, '0')}`,
    index === 0 ? 'active' : 'pending',
    index === 0 ? { description: 'detailword '.repeat(80) } : {},
  ))
  const state = readyState({
    view: {
      ...base,
      trees: [{ ...base.trees[0]!, tasks }],
      annotations: [],
    },
  })
  const leftWidth = Math.floor((120 - 2) * 0.52)
  const columns = (lines: readonly string[]) => plain(lines).split('\n').map(line => [
    line.slice(0, leftWidth),
    line.slice(leftWidth + 2),
  ] as const)

  const list = mount(state)
  list.panel.setMaxRows(10)
  let lines = list.panel.render(120)
  const listBefore = columns(lines)
  assert.ok(wheelPanel(list.panel, 120, lines.length, 5, 3, 3) !== undefined)
  lines = list.panel.render(120)
  const listAfter = columns(lines)
  assert.notDeepEqual(listAfter.map(parts => parts[0]), listBefore.map(parts => parts[0]))
  assert.deepEqual(listAfter.map(parts => parts[1]), listBefore.map(parts => parts[1]))
  assert.ok(listAfter.some(parts => parts[0].includes('Task 07')), plain(lines))

  const detail = mount(state)
  detail.panel.setMaxRows(10)
  lines = detail.panel.render(120)
  const detailBefore = columns(lines)
  assert.ok(!detailBefore.some(parts => parts[1].includes('detailword')))
  assert.ok(wheelPanel(detail.panel, 120, lines.length, 90, 3, 3) !== undefined)
  lines = detail.panel.render(120)
  const detailAfter = columns(lines)
  assert.deepEqual(detailAfter.map(parts => parts[0]), detailBefore.map(parts => parts[0]))
  assert.notDeepEqual(detailAfter.map(parts => parts[1]), detailBefore.map(parts => parts[1]))
  assert.ok(detailAfter.some(parts => parts[1].includes('detailword')), plain(lines))
})

test('narrow stacked layout keeps the Esc ladder, drill-down, and remapped toggle predicate', async () => {
  await loadTimelineHeadless()
  const { panel, controller } = mount()
  panel.setMaxRows(16)
  let lines = panel.render(72)
  for (const line of lines) assert.ok(visibleWidth(line) <= 72)
  const frame = plain(lines)
  assert.match(frame, /Timeline/u)
  assert.match(frame, /Group goal/u)
  assert.match(frame, /Esc close/u)
  assert.ok(lines.some(line => stripTerminalSequences(line).includes('─')), 'stacked layout uses a divider rule')

  panel.handleInput(ENTER)
  lines = panel.render(72)
  const detail = plain(lines)
  assert.match(detail, /Status: ‣ Active/u, 'Enter drills into the selected task detail')
  assert.match(detail, /Esc back/u)
  panel.handleInput(ESC)
  lines = panel.render(72)
  assert.match(plain(lines), /Esc close/u)
  assert.equal(controller.closeCalls, 0)
  panel.handleInput('TOGGLE')
  assert.equal(controller.closeCalls, 1)
})

test('annotation input is key-isolated and retains the draft on a failed save', async () => {
  await loadTimelineHeadless()
  const { panel, controller } = mount()
  let lines = panel.render(120)
  const actionRow = lines.findIndex(line => stripTerminalSequences(line).includes('Add Discussion…'))
  assert.ok(actionRow >= 0)
  const col = stripTerminalSequences(lines[actionRow]!).indexOf('Add Discussion…') + 2
  mousePanel(panel, 120, lines.length, 'press', col, actionRow)
  mousePanel(panel, 120, lines.length, 'click', col, actionRow)
  lines = panel.render(120)
  assert.match(plain(lines), /Enter save/u)
  assert.match(plain(lines), /Esc cancel/u)

  panel.handleInput('a')
  panel.handleInput('b')
  panel.handleInput('TOGGLE')
  lines = panel.render(120)
  assert.equal(controller.closeCalls, 0, 'the remapped toggle key never closes the overlay while annotating')
  assert.match(plain(lines), /abTOGGLE/u)
  panel.handleInput(ENTER)
  assert.equal(controller.annotations.length, 1)
  assert.equal(controller.annotations[0]!.text, 'abTOGGLE')
  assert.match(controller.annotations[0]!.id, /^note-[0-9a-f]{16}$/u)

  controller.annotationSettled?.(false)
  lines = panel.render(120)
  assert.match(plain(lines), /abTOGGLE/u, 'a failed save retains the annotation draft')
  panel.handleInput(ESC)
  lines = panel.render(120)
  assert.doesNotMatch(plain(lines), /Enter save/u)
  assert.equal(controller.closeCalls, 0, 'Esc cancels the annotation compose without closing the overlay')
  panel.handleInput('TOGGLE')
  assert.equal(controller.closeCalls, 1)
})

test('starting an annotation scrolls the input and its hint into a long detail viewport', async () => {
  await loadTimelineHeadless()
  const base = baseView()
  const longTask = task('long-task', null, 'Long task', 'active', {
    description: Array.from({ length: 80 }, (_, index) => `detailword${index}`).join(' '),
    note: 'long note',
  })
  const { panel, controller } = mount(readyState({
    view: {
      ...base,
      trees: [{ ...base.trees[0]!, tasks: [longTask] }],
      annotations: [],
    },
  }))
  panel.setMaxRows(12)
  const leftWidth = Math.floor((120 - 2) * 0.52)
  let lines = panel.render(120)
  assert.ok(plain(lines).split('\n').length <= 12)
  panel.handleInput(ENTER)
  lines = panel.render(120)
  assert.match(plain(lines), /Request Pause/u)
  for (let step = 0; step < 20; step += 1) {
    assert.ok(wheelPanel(panel, 120, lines.length, 90, 3, 3) !== undefined)
  }
  lines = panel.render(120)
  const addRow = lines.findIndex(line => stripTerminalSequences(line).includes('Add Discussion…'))
  assert.ok(addRow >= 0, plain(lines))
  mousePanel(panel, 120, lines.length, 'press', leftWidth + 4, addRow)
  mousePanel(panel, 120, lines.length, 'click', leftWidth + 4, addRow)
  panel.handleInput('long-note')
  lines = panel.render(120)
  const frame = plain(lines)
  assert.ok(frame.includes('› long-note'), frame)
  assert.ok(frame.includes('Enter save · Esc cancel'), frame)
  assert.ok(lines.length <= 12, `detail viewport remains bounded (${String(lines.length)} rows)`)
  assert.equal(controller.annotations.length, 0, 'clicking Add Discussion opens the input without saving')
})

test('pointer actions and stale-resize click rejection use the painted hit fence', async () => {
  await loadTimelineHeadless()
  const { panel, controller, screen } = mount()
  let lines = panel.render(120)
  const pauseRow = lines.findIndex(line => stripTerminalSequences(line).includes('Request Pause'))
  assert.ok(pauseRow >= 0)
  const pauseCol = stripTerminalSequences(lines[pauseRow]!).indexOf('Request Pause') + 2
  mousePanel(panel, 120, lines.length, 'press', pauseCol, pauseRow)
  mousePanel(panel, 120, lines.length, 'click', pauseCol, pauseRow)
  assert.equal(controller.sends.length, 1)
  assert.equal(controller.sends[0]!.action, 'pause')
  assert.deepEqual(controller.sends[0]!.tree, { id: 'tree-1', title: 'Release Plan' })

  // Resize the terminal without changing the render width: the geometry
  // revision advances, so the stale press cannot be released onto an action.
  const priorityRow = lines.findIndex(line => stripTerminalSequences(line).includes('Priority: P1'))
  assert.ok(priorityRow >= 0)
  const priorityCol = stripTerminalSequences(lines[priorityRow]!).indexOf('Priority: P1') + 2
  mousePanel(panel, 120, lines.length, 'press', priorityCol, priorityRow)
  screen.terminal.columns += 1
  lines = panel.render(120)
  mousePanel(panel, 120, lines.length, 'click', priorityCol, priorityRow)
  assert.equal(controller.priorities.length, 0, 'a stale press is rejected after geometry changes')

  // A fresh press/click completes the priority action.
  mousePanel(panel, 120, lines.length, 'press', priorityCol, priorityRow)
  mousePanel(panel, 120, lines.length, 'click', priorityCol, priorityRow)
  assert.equal(controller.priorities.length, 1)
  assert.deepEqual(controller.priorities[0], { tree: 'tree-1', task: 'g1', priority: 'P1' })
})

test('floor width keeps one-line geometry and hides write controls on read-only or retired targets', async () => {
  await loadTimelineHeadless()
  const { panel, controller } = mount()
  panel.setMaxRows(10)
  let lines = panel.render(40)
  assert.ok(lines.length <= 10)
  for (const line of lines) assert.ok(visibleWidth(line) <= 40)
  assert.match(plain(lines), /Timeline/u)
  assert.match(plain(lines), /Esc close/u)

  // Read-only subject: no write action rows.
  controller.state = readyState({ writable: false })
  panel.setMaxRows(30)
  lines = panel.render(120)
  assert.doesNotMatch(plain(lines), /Request Pause/u)
  assert.doesNotMatch(plain(lines), /Add Discussion…/u)
  assert.doesNotMatch(plain(lines), /Priority: P0/u)

  // Retired task: marked removed and offers no write controls.
  controller.state = readyState()
  for (let index = 0; index < 3; index += 1) panel.handleInput(DOWN)
  lines = panel.render(120)
  const frame = plain(lines)
  assert.match(frame, /Removed from plan/u)
  assert.doesNotMatch(frame, /Request Pause/u)
  assert.doesNotMatch(frame, /Add Discussion…/u)
})

test('reports notices stay truthful and untrusted text is sanitized', async () => {
  await loadTimelineHeadless()
  const { panel, controller } = mount()
  controller.state = readyState({
    settings: { available: true, progressDecimals: 2, segmentedProgress: true, reportsEnabled: false },
    view: {
      ...baseView(),
      error: 'model failed',
      trees: [{
        ...baseView().trees[0]!,
        tasks: [
          task('evil', null, 'evil\u001b]52;c;YXR0YWNr\u0007\u001b[2J title', 'active'),
        ],
      }],
    },
  })
  let lines = panel.render(120)
  const raw = lines.join('\n')
  assert.ok(!raw.includes('\u001b]52'), 'OSC clipboard payload is stripped')
  assert.ok(!raw.includes('YXR0YWNr'), 'OSC payload bytes never reach the frame')
  assert.match(plain(lines), /evil/u)
  panel.handleInput(TAB)
  panel.handleInput(TAB)
  panel.handleInput(RIGHT)
  lines = panel.render(120)
  const frame = plain(lines)
  assert.match(frame, /Timed reports are off\. Saved reports remain available\./u)
  assert.match(frame, /Report failed: model failed/u)
})
