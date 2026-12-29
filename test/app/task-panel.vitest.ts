/**
 * Session Hub Work / Team presentation and interaction over supplied runtime
 * rows. Catalog and business routing have their own evidence.
 *
 * Migrated from the retired TaskBrowserPanel suite: Work single-line rows,
 * Finished folding, explicit type list, inline confirmations, marquee, mouse
 * parity, Team read-only details and responsive chrome.
 */

import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { SessionHubOverlay } from '../../src/tui/hub/session-hub-overlay.ts'
import { formatElapsed } from '../../src/tui/presentation/format-elapsed.ts'
import { componentKeymap } from '../../src/tui/keybindings/component-keymap.ts'
import type { TaskPanelItem } from '../../src/app/surface/task-presentation.ts'
import type { TeamBrowserPresentation, TeamMemberPresentation } from '../../src/app/surface/task-presentation-port.ts'
import type { TeamBoardSnapshot, TeamBoardTask } from '../../src/runtime/team-board-read-port.ts'
import { MARQUEE_STEP_MS } from '../../src/tui/components/marquee.ts'
import { darkColors, lightColors } from '../../src/domain/display/theme.ts'
import { color, currentPalette, setTheme } from '../../src/tui/theme/runtime.ts'

const strip = (line: string): string => stripTerminalSequences(line)
const overlays = new Set<SessionHubOverlay>()
const initialPalette = currentPalette

afterEach(() => {
  for (const overlay of overlays) overlay.dispose()
  overlays.clear()
  vi.useRealTimers()
  if (initialPalette === darkColors) setTheme('dark')
  else if (initialPalette === lightColors) setTheme('light')
  else setTheme('custom', initialPalette)
})

const runningJob = (overrides: Partial<TaskPanelItem> = {}): TaskPanelItem => ({
  value: 'job:bash-1',
  label: 'pnpm build',
  status: 'running',
  detail: 'compile step',
  startedAt: Date.now() - 5_000,
  source: 'job',
  type: 'bash',
  canStop: true,
  active: true,
  group: 'jobs',
  ...overrides,
})

const doneJob = (overrides: Partial<TaskPanelItem> = {}): TaskPanelItem => ({
  value: 'job:bash-2',
  label: 'lint',
  status: 'completed',
  startedAt: Date.now() - 120_000,
  finishedAt: Date.now() - 118_000,
  source: 'job',
  type: 'bash',
  canStop: false,
  active: false,
  group: 'jobs',
  ...overrides,
})

const subagent = (overrides: Partial<TaskPanelItem> = {}): TaskPanelItem => ({
  value: 'agent:child-1',
  label: 'research',
  status: 'running',
  suffix: 'continuable',
  source: 'subagent',
  type: 'subagent',
  canStop: true,
  active: true,
  group: 'subagents',
  ...overrides,
})

interface PanelOptions {
  readonly header?: string
  readonly noMatchText?: string
  readonly enableSearch?: boolean
  readonly mouseActionsEnabled?: () => boolean
  readonly onStop?: (value: string) => void
  readonly onViewportExpose?: (ids: readonly string[]) => void
  readonly onRefresh?: () => void
  readonly canSplitRow?: (value: string) => boolean
  readonly team?: TeamBrowserPresentation
  readonly interactionCurrent?: () => boolean
  readonly marqueeNow?: () => number
  readonly initialTypeFilter?: string | null
  readonly initialPreferredValue?: string
  readonly initialExpandedIds?: readonly string[]
  readonly initialCollapsedIds?: readonly string[]
  readonly refreshError?: string
  readonly loading?: boolean
  readonly maxVisible?: number
}

function createPanel(
  items: readonly TaskPanelItem[],
  maxVisible: number,
  options: PanelOptions,
  onSelect: (value: string, selectOptions?: { readonly forceFullscreen?: boolean }) => 'close' | 'keep-open' = () => 'keep-open',
  onCancel: () => void = () => {},
): SessionHubOverlay {
  const overlay = new SessionHubOverlay({
    requestRender: () => {},
    mouseActionsEnabled: options.mouseActionsEnabled ?? (() => false),
    onSelect,
    onCancel,
    work: {
      items,
      header: options.header ?? 'tasks',
      enableSearch: options.enableSearch ?? true,
      maxVisible: options.maxVisible ?? maxVisible,
      noMatchText: options.noMatchText ?? 'no active tasks',
      ...(options.onStop === undefined ? {} : { onStop: options.onStop }),
      ...(options.onViewportExpose === undefined ? {} : { onViewportExpose: options.onViewportExpose }),
      ...(options.onRefresh === undefined ? {} : { onRefresh: options.onRefresh }),
      ...(options.canSplitRow === undefined ? {} : { canSplitRow: options.canSplitRow }),
      ...(options.interactionCurrent === undefined ? {} : { interactionCurrent: options.interactionCurrent }),
      ...(options.marqueeNow === undefined ? {} : { marqueeNow: options.marqueeNow }),
      ...(options.initialTypeFilter === undefined ? {} : { typeFilter: options.initialTypeFilter }),
      ...(options.initialPreferredValue === undefined ? {} : { preferredValue: options.initialPreferredValue }),
      ...(options.initialExpandedIds === undefined ? {} : { expandedIds: options.initialExpandedIds }),
      ...(options.initialCollapsedIds === undefined ? {} : { collapsedIds: options.initialCollapsedIds }),
      ...(options.refreshError === undefined ? {} : { refreshError: options.refreshError }),
      ...(options.loading === undefined ? {} : { loading: options.loading }),
      ...(options.team === undefined ? {} : { team: options.team }),
    },
  })
  overlays.add(overlay)
  return overlay
}

/** Set the overlay to the same inner/outer geometry the TuiApp ladder gives one terminal size. */
function setTerminal(panel: SessionHubOverlay, cols: number, rows = 24): number {
  const outer = cols < 80 ? cols : Math.min(120, Math.max(72, Math.floor(cols * 0.80)))
  const height = rows < 20
    ? Math.max(1, rows - 2)
    : Math.min(38, Math.max(1, Math.floor(rows * 0.75)))
  const inner = Math.max(1, outer - 4)
  panel.setLayout(inner, Math.max(1, height - 2), cols)
  return inner
}

function mouse(
  type: 'press' | 'click' | 'wheel',
  x: number,
  y: number,
  width = 100,
  height = 24,
  wheelDelta?: number,
  button: 'left' | 'none' = 'left',
): import('@xmoon76/pi-tui').TuiMouseEvent {
  return {
    type, button, x, y, screenX: x, screenY: y, width, height,
    shift: false, alt: false, ctrl: false,
    ...(type === 'click' ? { clickCount: 1 } : {}),
    ...(type === 'wheel' ? { wheelDelta: wheelDelta ?? 1 } : {}),
  }
}

function findText(panel: SessionHubOverlay, text: string, width = 100): { x: number; row: number; lines: string[] } {
  const lines = panel.render(width).map(strip)
  const row = lines.findIndex(line => line.includes(text))
  assert.ok(row >= 0, `'${text}' must be visible:\n${lines.join('\n')}`)
  return { x: lines[row]!.indexOf(text), row, lines }
}

function pressPanelText(panel: SessionHubOverlay, text: string, width = 100, height = 24): { x: number; row: number } {
  const found = findText(panel, text, width)
  const pressed = panel.handleMouse(mouse('press', found.x, found.row, width, height))
  assert.ok(pressed?.handled, `press on '${text}' must be handled`)
  return { x: found.x, row: found.row }
}

function clickPanelText(panel: SessionHubOverlay, text: string, width = 100, height = 24): boolean {
  const pressed = pressPanelText(panel, text, width, height)
  return panel.handleMouse(mouse('click', pressed.x, pressed.row, width, height))?.handled === true
}

test('the action bar advertises a clickable Stop only for a row that can be stopped', () => {
  const stoppable = createPanel([subagent()], 10, { mouseActionsEnabled: () => true })
  const frame = stoppable.render(100).map(strip).join('\n')
  assert.ok(frame.includes('s stop'), `stoppable row advertises Stop:\n${frame}`)
  const external = createPanel([subagent({ value: 'agent:ext', canStop: false, source: 'subagent', suffix: 'external', status: 'inactive', active: false })], 10, { mouseActionsEnabled: () => true })
  assert.ok(!external.render(100).map(strip).join('\n').includes('s stop'), 'non-stoppable row hides Stop')
})

test('the extreme no-match grant keeps the message over the header', () => {
  const panel = createPanel([runningJob()], 10, { enableSearch: true, noMatchText: 'no active tasks' })
  panel.setLayout(40, 2, 44)
  panel.handleInput('/')
  panel.handleInput('zz')
  const lines = panel.render(40).map(strip)
  assert.ok(lines.length <= 2)
  assert.ok(lines.some(line => line.includes('zz')))
  assert.ok(lines.some(line => line.includes('Esc back')), `the 2-row search fallback reserves its Action Bar:\n${lines.join('\n')}`)
  panel.setLayout(40, 3, 44)
  const three = panel.render(40).map(strip)
  assert.ok(three.join('\n').includes('no active tasks'), `the next row restores the message before the header:\n${three.join('\n')}`)
  assert.ok(!three.join('\n').includes('[Work'), `the no-match message stays above the header:\n${three.join('\n')}`)
})

test('a 1-row search-mode grant paints only the search input and acks nothing', () => {
  const exposed: string[] = []
  const panel = createPanel([subagent()], 10, {
    enableSearch: true,
    onViewportExpose: ids => exposed.push(...ids),
  })
  panel.setLayout(40, 1, 44)
  panel.handleInput('/')
  const lines = panel.render(40).map(strip)
  assert.equal(lines.length, 1)
  assert.ok(lines[0]!.includes(' / search…'))
  assert.deepEqual(exposed, [])
})

test('rows render shared status words, inline kind metadata and elapsed durations', () => {
  const items = [
    runningJob({ value: 'job:run', label: 'build' }),
    doneJob({ value: 'job:done', label: 'lint' }),
    subagent({ value: 'agent:run', label: 'review' }),
  ]
  const panel = createPanel(items, 10, { enableSearch: false })
  const view = panel.render(100).map(strip).join('\n')
  assert.ok(view.includes('‣ Running'), `running marker:\n${view}`)
  const buildLine = view.split('\n').find(line => line.includes('build'))!
  assert.ok(buildLine.includes('bash · 5s') && buildLine.includes('‣ Running'),
    `job kind/elapsed/status stay on the single row:\n${view}`)
  const reviewLine = view.split('\n').find(line => line.includes('review'))!
  assert.ok(reviewLine.includes('continuable') && reviewLine.includes('‣ Running') && !reviewLine.includes('subagent · '),
    `subagent mode stays on the single row without the redundant prefix:\n${view}`)
  assert.ok(view.includes('Finished (1)') && !view.includes(' ‣ Done'), `terminal Job folds by default:\n${view}`)
  panel.handleInput('h')
  const expandedLines = panel.render(100).map(strip)
  const expanded = expandedLines.join('\n')
  assert.ok(expanded.includes('‣ Done'), `Finished expands to Done:\n${expanded}`)
  const buildIndex = expandedLines.findIndex(line => line.includes('build'))
  const finishedIndex = expandedLines.findIndex(line => line.includes('Finished (1)') && line.includes('h to hide'))
  const lintIndex = expandedLines.findIndex(line => line.includes('lint'))
  assert.ok(buildIndex >= 0 && finishedIndex > buildIndex && lintIndex > finishedIndex,
    `Finished sits between active and expanded terminal rows:\n${expanded}`)
})

test('all Work statuses use the shared marker and readable Title Case words', () => {
  const statuses: Array<[string, string]> = [
    ['running', 'Running'], ['stopping', 'Stopping'], ['completed', 'Done'],
    ['failed', 'Failed'], ['inactive', 'Inactive'], ['cancelled', 'Cancelled'],
    ['awaiting answer', 'Waiting'], ['answering', 'Answering'],
  ]
  for (const [status, word] of statuses) {
    const active = status === 'running' || status === 'stopping' || status === 'awaiting answer' || status === 'answering'
    const panel = createPanel([{ ...subagent({ status, active, canStop: false }) }], 10, { enableSearch: false })
    const view = panel.render(100).map(strip).join('\n')
    if (status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'inactive') {
      panel.handleInput('h')
    }
    const expanded = panel.render(100).map(strip).join('\n')
    assert.ok((view + expanded).includes(`‣ ${word}`), `status ${status} must paint ‣ ${word}:\n${expanded}`)
  }
})

test('A has no scope toggle effect; getViewState().scope stays all', () => {
  const panel = createPanel([runningJob()], 10, { enableSearch: false })
  const before = panel.getViewState().selectedId
  panel.handleInput('a')
  assert.equal(panel.getViewState().scope, 'all')
  assert.equal(panel.getViewState().selectedId, before)
})

test('↑↓ clamp at the ends; Enter fires onSelect; Esc fires onCancel', () => {
  const selected: string[] = []
  let cancellations = 0
  const panel = createPanel([runningJob({ value: 'a' }), runningJob({ value: 'b' })], 10, {
    enableSearch: false,
    initialPreferredValue: 'a',
  }, (value) => { selected.push(value); return 'keep-open' }, () => { cancellations += 1 })
  panel.handleInput('\x1b[A')
  assert.equal(panel.getViewState().selectedId, 'a')
  panel.handleInput('\x1b[B')
  panel.handleInput('\x1b[B')
  assert.equal(panel.getViewState().selectedId, 'b')
  panel.handleInput('\r')
  assert.deepEqual(selected, ['b'])
  panel.handleInput('\x1b')
  assert.equal(cancellations, 1)
})

test('search filters by label, status and group; restores selection on setItems', () => {
  const panel = createPanel([
    runningJob({ value: 'job:1', label: 'build' }),
    runningJob({ value: 'job:2', label: 'lint', status: 'failed', active: false }),
  ], 10, { enableSearch: true })
  panel.handleInput('/')
  panel.handleInput('f')
  panel.handleInput('a')
  panel.handleInput('i')
  panel.handleInput('l')
  panel.handleInput('e')
  panel.handleInput('d')
  assert.deepEqual(panel.visibleItems().map(item => item.value), ['job:2'])
  panel.handleInput('\x1b')
  assert.equal(panel.getFilter(), 'failed')
  panel.setItems([runningJob({ value: 'job:1', label: 'build' })])
  assert.deepEqual(panel.visibleItems(), [], 'the kept query filters out the replacement running Job')
  panel.setItems([runningJob({ value: 'job:3', label: 'build', status: 'failed', active: false })])
  assert.deepEqual(panel.visibleItems().map(item => item.value), ['job:3'],
    'a matching setItems row restores the filtered view')
  assert.equal(panel.getViewState().selectedId, 'job:3', 'the matching row becomes selected')

  const labelSearch = createPanel([
    runningJob({ value: 'job:label', label: 'needle task' }),
    runningJob({ value: 'job:other', label: 'other task' }),
  ], 10, { enableSearch: true })
  labelSearch.handleInput('/')
  for (const char of 'needle') labelSearch.handleInput(char)
  assert.deepEqual(labelSearch.visibleItems().map(item => item.value), ['job:label'],
    'search matches a row by its label')
  labelSearch.handleInput('\x1b')

  const groupSearch = createPanel([
    runningJob({ value: 'job:group', label: 'plain task', group: 'attention zone' }),
    runningJob({ value: 'job:other', label: 'other task' }),
  ], 10, { enableSearch: true })
  groupSearch.handleInput('/')
  for (const char of 'attention') groupSearch.handleInput(char)
  assert.deepEqual(groupSearch.visibleItems().map(item => item.value), ['job:group'],
    'search matches a row by its group')
  groupSearch.handleInput('\x1b')
})

test('an untouched selection honors preferredValue; user-touched selection survives enrichment', () => {
  const panel = createPanel([
    runningJob({ value: 'a' }), runningJob({ value: 'b' }),
  ], 10, { enableSearch: false, initialPreferredValue: 'b' })
  assert.equal(panel.getViewState().selectedId, 'b')
  panel.handleInput('\x1b[A')
  assert.equal(panel.getViewState().selectedId, 'a')
  panel.setItems([runningJob({ value: 'a' }), runningJob({ value: 'b' }), runningJob({ value: 'c' })])
  assert.equal(panel.getViewState().selectedId, 'a')
})

test('a user-touched selection whose row vanished resets to the head', () => {
  const panel = createPanel([
    runningJob({ value: 'a' }), runningJob({ value: 'b' }),
  ], 10, { enableSearch: false, initialPreferredValue: 'a' })
  panel.handleInput('\x1b[B')
  assert.equal(panel.getViewState().selectedId, 'b')
  panel.setItems([runningJob({ value: 'a' })])
  assert.equal(panel.getViewState().selectedId, 'a')
})

test('nested Subagent disclosure responds to Left/Right and survives live re-projection', () => {
  const items: TaskPanelItem[] = [
    subagent({ value: 'agent:parent', label: 'planner', suffix: 'continuable', status: 'running', depth: 1, hasChildren: true }),
    subagent({ value: 'agent:grand', label: 'deep', suffix: 'one-shot', status: 'running', depth: 2, parentId: 'agent:parent', hasChildren: false }),
  ]
  const panel = createPanel(items, 10, { enableSearch: false, initialPreferredValue: 'agent:parent' })
  const initial = panel.render(100).map(strip).join('\n')
  assert.ok(initial.includes('deep'), `running child is visible:\n${initial}`)
  panel.handleInput('\x1b[D') // collapse
  const collapsed = panel.render(100).map(strip).join('\n')
  assert.ok(!collapsed.includes('deep'), `Left collapses the branch:\n${collapsed}`)
  panel.handleInput('\x1b[C') // expand
  assert.ok(panel.render(100).map(strip).join('\n').includes('deep'))
})

test('the f type list applies types and composes with search', () => {
  const items = [
    runningJob({ value: 'job:bash', type: 'bash', label: 'build' }),
    subagent({ value: 'agent:research', type: 'subagent', label: 'research' }),
    { ...runningJob({ value: 'job:other', label: 'mystery' }), type: undefined },
  ]
  const panel = createPanel(items, 10, { enableSearch: true })
  panel.handleInput('f')
  panel.handleInput('\x1b[B')
  panel.handleInput('\r')
  assert.equal(panel.getViewState().typeFilter, 'bash')
  assert.deepEqual(panel.visibleItems().map(item => item.value), ['job:bash'])
  panel.handleInput('f')
  panel.handleInput('\x1b[B')
  panel.handleInput('\r')
  assert.equal(panel.getViewState().typeFilter, 'subagent')
  assert.deepEqual(panel.visibleItems().map(item => item.value), ['agent:research'])
  panel.handleInput('/')
  panel.handleInput('r')
  panel.handleInput('e')
  panel.handleInput('s')
  assert.deepEqual(panel.visibleItems().map(item => item.value), ['agent:research'])
  panel.handleInput('\x1b')
  panel.handleInput('f')
  panel.handleInput('\x1b[A')
  panel.handleInput('\x1b[A')
  panel.handleInput('\r')
  assert.equal(panel.getViewState().typeFilter, null)
  const all = panel.render(100).map(strip).join('\n')
  assert.ok(all.includes('[search: res]') && all.includes('mystery') === false, `search still filters:\n${all}`)
})

test('a vanished active type snaps back to All and an explicit type counts as user interaction', () => {
  const panel = createPanel([runningJob({ type: 'bash', value: 'one' }), runningJob({ type: 'pwsh', value: 'two' })], 10, {
    enableSearch: false,
    initialTypeFilter: 'pwsh',
  })
  assert.equal(panel.getViewState().typeFilter, 'pwsh')
  panel.handleInput('f')
  panel.handleInput('\x1b[A')
  panel.handleInput('\r') // bash
  assert.equal(panel.getViewState().typeFilter, 'bash')
  panel.setItems([runningJob({ type: 'subagent', value: 'three' })])
  assert.equal(panel.getViewState().typeFilter, null)
})

test('search input is editable with backspace and Kitty CSI-u navigation', () => {
  const selected: string[] = []
  const panel = createPanel([
    runningJob({ value: 'a', label: 'build' }),
    runningJob({ value: 'b', label: 'lint' }),
  ], 10, { enableSearch: true }, (value) => { selected.push(value); return 'keep-open' })
  panel.handleInput('/')
  panel.handleInput('b')
  panel.handleInput('u')
  panel.handleInput('\x7f')
  assert.equal(panel.getFilter(), 'b')
  panel.handleInput('\x1b[127u')
  assert.equal(panel.getFilter(), '')
  panel.handleInput('\x1b[98u') // CSI-u 'b'
  assert.equal(panel.getFilter(), 'b')
  panel.handleInput('\x1b[27u') // CSI-u Esc exits search
  assert.equal(panel.getViewState().searchMode, false)
  panel.handleInput('\x1b[13u') // CSI-u Enter opens
  assert.deepEqual(selected, ['a'], 'the CSI-u Enter opens the filtered selected row')
})

test('formatElapsed humanizes durations', () => {
  assert.equal(formatElapsed(0), '0s')
  assert.equal(formatElapsed(59), '59s')
  assert.equal(formatElapsed(60), '1m0s')
  assert.equal(formatElapsed(125), '2m5s')
  assert.equal(formatElapsed(3_600), '1h0m')
  assert.equal(formatElapsed(undefined), '')
})

test('dispose stops the elapsed tick and no render callback fires after close', () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  let renders = 0
  const overlay = new SessionHubOverlay({
    requestRender: () => { renders += 1 },
    mouseActionsEnabled: () => false,
    onSelect: () => 'keep-open',
    onCancel: () => {},
    work: { items: [runningJob({ startedAt: Date.now() - 1_000 })] },
  })
  overlays.add(overlay)
  overlay.setMaxRows(24)
  overlay.render(100)
  vi.advanceTimersByTime(1000)
  assert.equal(renders, 1)
  overlay.dispose()
  vi.advanceTimersByTime(5000)
  assert.equal(renders, 1)
})

test('the selected row marquees under a fake clock and a filter restarts the anchor', () => {
  const now = { value: 0 }
  const panel = createPanel([
    runningJob({ value: 'agent:sel', label: 'a-very-long-selected-label-that-overflows-its-budget', type: 'subagent', suffix: 'continuable' }),
  ], 10, {
    enableSearch: true,
    marqueeNow: () => now.value,
  })
  panel.render(60) // anchor the marquee at t=0
  now.value = 800 + 6 * MARQUEE_STEP_MS
  const mid = panel.render(60).map(strip).join('\n')
  assert.ok(!mid.includes('a-very-long-selected-label-that'), `label scrolled past start:\n${mid}`)
  panel.handleInput('/')
  panel.handleInput('s')
  panel.handleInput('\x1b')
  // The kept query 's' matches the same row and restarts the marquee anchor at this instant.
  const after = panel.render(60).map(strip).join('\n')
  assert.ok(after.includes('a-very-long-selected'), `fresh anchor restarts at the label start:\n${after}`)
})

test('mouse click activates the exact task and mouse press requests focus', () => {
  const selected: string[] = []
  const panel = createPanel([runningJob({ value: 'job:1', label: 'first' }), doneJob({ value: 'job:2', label: 'second' })], 10, {
    enableSearch: false,
  }, (value) => { selected.push(value); return 'keep-open' })
  panel.handleInput('h')
  const found = findText(panel, 'second')
  const press = panel.handleMouse(mouse('press', 10, found.row, 100, 24))
  assert.equal(press?.handled, true)
  assert.equal(press?.focus, true)
  panel.handleMouse(mouse('click', 10, found.row, 100, 24))
  assert.deepEqual(selected, ['job:2'])
})

test('only the complete Stop span is clickable and a pending other-row click only selects', () => {
  const stopped: string[] = []
  const selected: string[] = []
  const panel = createPanel([
    runningJob({ value: 'job:a', label: 'first task', canStop: true }),
    runningJob({ value: 'job:b', label: 'second task', canStop: true }),
  ], 10, {
    enableSearch: false,
    mouseActionsEnabled: () => true,
    onStop: value => stopped.push(value),
  }, (value) => { selected.push(value); return 'keep-open' })
  const actionLines = panel.render(100).map(strip)
  const actionRow = actionLines.findIndex(line => line.includes('Enter open'))
  const separatorX = actionLines[actionRow]!.indexOf(' · ')
  assert.ok(separatorX >= 0)
  assert.equal(panel.handleMouse(mouse('press', separatorX + 1, actionRow, 100, 24)), undefined,
    'the Action Bar separator is inert')
  assert.equal(clickPanelText(panel, 's stop'), true)
  assert.ok(panel.render(100).map(strip).join('\n').includes('y confirm stop'))
  const second = findText(panel, 'second task')
  panel.handleMouse(mouse('press', 10, second.row, 100, 24))
  panel.handleMouse(mouse('click', 10, second.row, 100, 24))
  assert.deepEqual(selected, [], 'a pending confirmation click only selects, never opens')
  assert.deepEqual(stopped, [])
  assert.ok(panel.render(100).map(strip).join('\n').includes('second task'))
})

test('Stop, Cancel and Confirm share the pending state and capability loss never reaches onStop', () => {
  const stopped: string[] = []
  const panel = createPanel([runningJob({ value: 'job:a', canStop: true })], 10, {
    enableSearch: false,
    mouseActionsEnabled: () => true,
    onStop: value => stopped.push(value),
  })
  assert.equal(clickPanelText(panel, 's stop'), true)
  assert.equal(clickPanelText(panel, 'Esc cancel'), true)
  assert.ok(!panel.render(100).map(strip).join('\n').includes('confirm stop'))
  assert.equal(clickPanelText(panel, 's stop'), true)
  const pressed = pressPanelText(panel, 'y confirm stop')
  panel.setItems([runningJob({ value: 'job:a', canStop: false })])
  panel.render(100)
  panel.handleMouse(mouse('click', pressed.x, pressed.row, 100, 24))
  assert.deepEqual(stopped, [], 'capability loss between press and release dispatches nothing')
  panel.setItems([runningJob({ value: 'job:a', canStop: true })])
  panel.render(100)
  assert.equal(clickPanelText(panel, 's stop'), true)
  assert.equal(clickPanelText(panel, 'y confirm stop'), true)
  assert.deepEqual(stopped, ['job:a'])
})

test('search Input click repositions the query cursor and wheel moves selection', () => {
  const panel = createPanel([runningJob({ value: 'job:1', label: 'build' }), runningJob({ value: 'job:2', label: 'lint' })], 10, { enableSearch: true })
  panel.handleInput('/')
  panel.handleInput('b')
  panel.handleInput('u')
  panel.handleInput('i')
  const search = findText(panel, 'bui')
  panel.handleMouse(mouse('press', 2, search.row, 100, 24))
  panel.handleInput('X')
  assert.ok(panel.getFilter().includes('X') && panel.getFilter() !== 'buiX',
    `clicked input repositions the editing cursor:\n${panel.getFilter()}`)
  const wheelPanel = createPanel([runningJob({ value: 'job:1', label: 'build' }), runningJob({ value: 'job:2', label: 'lint' })], 10, { enableSearch: false })
  const first = findText(wheelPanel, 'build')
  wheelPanel.handleMouse(mouse('wheel', 10, first.row, 100, 24, 1, 'none'))
  assert.equal(wheelPanel.getViewState().selectedId, 'job:2')
})

test('async enrichment between press and release cannot transfer activation', () => {
  const selected: string[] = []
  const panel = createPanel([runningJob({ value: 'job:1', label: 'first' })], 10, { enableSearch: false }, (value) => { selected.push(value); return 'keep-open' })
  const found = findText(panel, 'first')
  panel.handleMouse(mouse('press', 10, found.row, 100, 24))
  panel.setItems([runningJob({ value: 'job:replacement', label: 'first' })])
  panel.render(100)
  panel.handleMouse(mouse('click', 10, found.row, 100, 24))
  assert.deepEqual(selected, [], 'a repainted replacement under the press must not activate')
})

test('a multiline label projects to one physical row and keeps CJK/emoji text', () => {
  const panel = createPanel([
    runningJob({ value: 'job:plain', label: 'bash · 构建 🚀\r\ndone' }),
  ], 10, { enableSearch: false })
  const lines = panel.render(100)
  assert.ok(lines.every(line => !line.includes('\n') && !line.includes('\r')))
  assert.ok(lines.join('\n').includes('bash · 构建 🚀 done'))
  assert.ok(lines.some(line => /\x1b\[/.test(line)), 'theme SGR survives')
})

test('a parked Question is shown above active work, is searchable and has no Stop action', () => {
  const stopped: string[] = []
  const question: TaskPanelItem = {
    value: 'question:sess:call-1', label: 'Choose region', status: 'awaiting answer',
    source: 'question', type: 'question', group: 'Needs attention', active: false, canStop: false,
  }
  const panel = createPanel([question, runningJob({ value: 'job:1', label: 'build' })], 10, {
    enableSearch: true,
    onStop: value => stopped.push(value),
  })
  const view = panel.render(100).map(strip).join('\n')
  assert.ok(view.indexOf('Choose region') < view.indexOf('build'), `pending Question sits above active work:\n${view}`)
  assert.ok(view.includes('‣ Waiting'))
  panel.handleInput('/')
  panel.handleInput('c')
  panel.handleInput('h')
  panel.handleInput('o')
  panel.handleInput('o')
  panel.handleInput('s')
  panel.handleInput('e')
  assert.deepEqual(panel.visibleItems().map(item => item.value), ['question:sess:call-1'])
  panel.handleInput('\x1b')
  panel.handleInput('s')
  assert.deepEqual(stopped, [], 'Question rows never dispatch Stop')
})

test('Full Task Center action bar uses quiet ink roles and muted keycaps', () => {
  setTheme('dark')
  const panel = createPanel([runningJob({ canStop: true })], 10, {
    enableSearch: true,
    mouseActionsEnabled: () => true,
  })
  const row = panel.render(100).at(-1)!
  assert.ok(row.includes(color.textMuted('Enter')), `keycap is muted:\n${JSON.stringify(row)}`)
  assert.ok(row.includes(color.text('open')), `primary verb uses text ink:\n${JSON.stringify(row)}`)
  assert.ok(row.includes(color.textMuted('y')) || panel.render(100).at(-1)!.includes(color.textDim('close')), 'secondary verbs stay quiet')
  panel.handleInput('s')
  const pending = panel.render(100).at(-1)!
  assert.ok(pending.includes(color.textMuted('y')) && pending.includes(color.text('confirm stop')), `confirm is primary with muted key:\n${JSON.stringify(pending)}`)
  assert.ok(pending.includes(color.textMuted('Esc')) && pending.includes(color.textDim('cancel')), `cancel is secondary:\n${JSON.stringify(pending)}`)
})

test('Regular/Main keeps keyboard-only hints with inert mouse targets', () => {
  const panel = createPanel([runningJob({ canStop: true })], 10, { enableSearch: true })
  const lines = panel.render(100).map(strip)
  const actionRow = lines.at(-1)!
  assert.ok(actionRow.includes('s stop') && actionRow.includes('Esc close'))
  const x = actionRow.indexOf('s stop')
  assert.equal(panel.handleMouse(mouse('press', x, lines.length - 1, 100, 24)), undefined)
  panel.handleInput('s')
  const pending = panel.render(100).map(strip).join('\n')
  assert.ok(pending.includes('y confirm stop') && pending.includes('Esc cancel'))
  assert.ok(pending.includes('Stop pnpm build?'))
})

test('Team tab switches with Tab, previews when stacked and opens inline details only in the list-only layout', () => {
  const tasks: TeamBoardTask[] = [
    { id: 't1', revision: 1, subject: 'Ship it', description: 'desc-pointer', status: 'pending', ready: true, blockedBy: [], writeScopes: [], writeScopeWarnings: [] } as never,
    { id: 't2', revision: 1, subject: 'Blocked task', description: 'waiting on t1', status: 'pending', ready: false, blockedBy: ['t1'], writeScopes: ['src/x'], writeScopeWarnings: ['warn'], ownerName: 'alice' } as never,
  ]
  const team: TeamBrowserPresentation = {
    snapshot: { kind: 'ready', enabled: true, tasks },
    members: [
      { value: 'member:root', id: 'root', name: 'lead', activity: 'running', kind: 'root', depth: 0 },
      { value: 'member:child', id: 'child', name: 'reviewer', activity: 'inactive', kind: 'subagent', depth: 1 },
    ],
  }
  const panel = createPanel([runningJob(), subagent()], 10, { enableSearch: true, team })
  panel.setLayout(68, 22, 80)
  panel.handleInput('\t')
  let view = panel.render(68).map(strip).join('\n')
  assert.ok(view.includes('[Team (4)]'), `Team page active:\n${view}`)
  assert.ok(view.includes('lead') && view.includes('reviewer') && view.includes('Ship it'))
  assert.ok(view.includes('Preview ·'), `stacked Team paints the lower preview:\n${view}`)
  assert.equal(view.includes('Enter details'), false, 'stacked preview hides duplicate Enter details')
  panel.handleInput('\x1b[B')
  panel.handleInput('\x1b[B')
  view = panel.render(68).map(strip).join('\n')
  assert.ok(view.includes('Preview · Ship it'), `the preview follows the selected task:\n${view}`)

  panel.setLayout(68, 10, 80)
  view = panel.render(68).map(strip).join('\n')
  assert.equal(view.includes('Preview ·'), false, 'contentBudget 6 falls back to list-only')
  assert.ok(view.includes('Enter details'), 'list-only Team action bar advertises details')
  panel.handleInput('\r')
  view = panel.render(68).map(strip).join('\n')
  assert.ok(view.includes('desc: desc-pointer'), `Enter expands task details inline:\n${view}`)
  panel.handleInput('\t')
  assert.ok(panel.render(68).map(strip).join('\n').includes('[Work (2)]'), 'Tab returns to Work')
  panel.handleInput('\t')
  view = panel.render(68).map(strip).join('\n')
  assert.ok(view.includes('desc: desc-pointer'), 'Team keeps its expanded task across a Tab round trip')
})

test('Team OFF/stale/unavailable/empty are explicit and member Enter is inert', () => {
  const cases: Array<[TeamBoardSnapshot, string]> = [
    [{ kind: 'ready', enabled: false, tasks: [] }, 'Team is Off'],
    [{ kind: 'stale', reason: 'disconnected' }, 'stale: disconnected'],
    [{ kind: 'unavailable', cause: 'not-root', reason: 'no board' }, 'unavailable: no board'],
    [{ kind: 'ready', enabled: true, tasks: [] }, 'No shared tasks'],
  ]
  for (const [snapshot, expected] of cases) {
    const panel = createPanel([runningJob()], 10, {
      enableSearch: true,
      team: { snapshot, members: [{ value: 'member:root', id: 'root', name: 'lead', activity: 'running', kind: 'root', depth: 0 }] },
    })
    panel.setLayout(68, 22, 80)
    panel.handleInput('\t')
    const view = panel.render(68).map(strip).join('\n')
    assert.ok(view.includes(expected), `expected '${expected}':\n${view}`)
    if (snapshot.kind === 'ready' && snapshot.enabled) {
      panel.handleInput('\r') // member row is inert
      assert.ok(panel.render(68).map(strip).join('\n').includes('lead'))
    }
  }
})

test('Tab is inert on Work-only and pending Stop locks keyboard + mouse tab switching', () => {
  const panel = createPanel([runningJob({ canStop: true })], 10, { enableSearch: true })
  panel.handleInput('\t')
  assert.ok(panel.render(100).map(strip).join('\n').includes('[Work (1)]'))
  panel.handleInput('s')
  panel.render(100)
  panel.handleInput('\t')
  assert.ok(panel.render(100).map(strip).join('\n').includes('y confirm stop'))
  panel.handleInput('\x1b')
  // Team present case: a pending stop also rejects a painted tab click.
  const withTeam = createPanel([runningJob({ canStop: true })], 10, {
    enableSearch: true,
    mouseActionsEnabled: () => true,
    team: { snapshot: { kind: 'ready', enabled: true, tasks: [] }, members: [] },
  })
  withTeam.handleInput('s')
  const header = findText(withTeam, 'Team', 100)
  const press = withTeam.handleMouse(mouse('press', header.x, header.row, 100, 24))
  assert.equal(press, undefined, 'tab click is locked during confirmation')
})

test('Team wide right detail is inert and setTeamPage(undefined) revokes Team to Work-only', () => {
  const team: TeamBrowserPresentation = {
    snapshot: { kind: 'ready', enabled: true, tasks: [{ id: 't1', revision: 1, subject: 'Ship it', description: 'detail', status: 'pending', ready: true, blockedBy: [], writeScopes: [], writeScopeWarnings: [] } as never] },
    members: [{ value: 'member:root', id: 'root', name: 'lead', activity: 'running', kind: 'root', depth: 0 }],
  }
  const panel = createPanel([subagent()], 10, { enableSearch: true, team })
  panel.setLayout(100, 26, 120)
  panel.handleInput('\t')
  const frame = panel.render(100).map(strip)
  const row = frame.findIndex(line => line.includes('Ship it'))
  assert.ok(row >= 0)
  assert.ok(frame.join('\n').includes('Preview ·'), 'wide right detail is painted')
  const press = panel.handleMouse(mouse('press', 100 - 2, row, 100, 24))
  assert.equal(press, undefined, 'right detail pane accepts no pointer input')
  panel.setTeamPage(undefined)
  const after = panel.render(100).map(strip).join('\n')
  assert.ok(!after.includes('[Team') && after.includes('[Work'), `Team revoked back to Work-only:\n${after}`)
})

test('a real Job type named __all__ is selectable by mouse without All collision', () => {
  const panel = createPanel([runningJob({ type: '__all__' })], 10, { enableSearch: true, mouseActionsEnabled: () => true })
  panel.handleInput('f')
  const found = findText(panel, '__all__')
  panel.handleMouse(mouse('press', found.x, found.row, 100, 24))
  panel.handleMouse(mouse('click', found.x, found.row, 100, 24))
  assert.equal(panel.getViewState().typeFilter, '__all__')
})

test('type filter mouse uses the pressed identity and never applies after a stale re-index', () => {
  const panel = createPanel([
    { ...runningJob({ type: 'bash', value: 'job:1' }), label: 'bash job' },
    { ...runningJob({ type: 'subagent', value: 'agent:1' }), label: 'subagent job' },
  ], 10, { enableSearch: true, mouseActionsEnabled: () => true })
  panel.handleInput('f')
  const found = findText(panel, 'bash')
  assert.equal(panel.handleMouse(mouse('click', found.x, found.row, 100, 24)), undefined, 'no click without press')
  panel.handleMouse(mouse('press', found.x, found.row, 100, 24))
  panel.setItems([
    { ...runningJob({ type: 'bash', value: 'job:1' }), label: 'bash job' },
    { ...runningJob({ type: 'subagent', value: 'agent:1' }), label: 'subagent job' },
  ])
  assert.equal(panel.handleMouse(mouse('click', found.x, found.row, 100, 24)), undefined, 'setItems revokes the armed filter press')
  panel.handleInput('f')
  panel.handleInput('\x1b[B')
  panel.handleInput('\r')
  assert.equal(panel.getViewState().typeFilter, 'bash')
})

test('painted tab labels switch pages; a truncated compact label drops its hit until widening restores it', () => {
  const team: TeamBrowserPresentation = { snapshot: { kind: 'ready', enabled: true, tasks: [] }, members: [] }
  const panel = createPanel([runningJob()], 10, { enableSearch: true, team, mouseActionsEnabled: () => true })
  const inner = setTerminal(panel, 120, 24)
  let lines = panel.render(inner).map(strip)
  assert.ok(lines[0]!.includes('Team'))
  const teamX = lines[0]!.indexOf('Team')
  assert.equal(panel.handleMouse(mouse('press', teamX, 0, inner, 24))?.handled, true)
  assert.equal(panel.handleMouse(mouse('click', teamX, 0, inner, 24))?.handled, true)
  assert.ok(panel.render(inner).map(strip).join('\n').includes('[Team]'))
  const workX = panel.render(inner).map(strip)[0]!.indexOf('Work')
  panel.handleMouse(mouse('press', workX, 0, inner, 24))
  panel.handleMouse(mouse('click', workX, 0, inner, 24))
  assert.ok(panel.render(inner).map(strip).join('\n').includes('[Work'))

  // Narrow the compact header until the inactive Team label is truncated:
  // its painted cells no longer own a hit target, and widening restores it.
  panel.setLayout(11, 22, 20)
  const narrow = panel.render(11).map(strip)
  assert.ok(narrow[0]!.includes('[Work(1)]') && narrow[0]!.includes('…'),
    `the compact header truncates the inactive label:\n${narrow[0]}`)
  const truncatedX = narrow[0]!.lastIndexOf('…')
  assert.equal(panel.handleMouse(mouse('press', truncatedX, 0, 11, 22)), undefined,
    'the truncated inactive label has no press target')
  assert.equal(panel.handleMouse(mouse('click', truncatedX, 0, 11, 22)), undefined,
    'the truncated inactive label has no click target')
  assert.ok(panel.render(11).map(strip).join('\n').includes('[Work(1)]'),
    'the truncated label never switches to Team')

  panel.setLayout(30, 22, 60)
  const restored = panel.render(30).map(strip)
  assert.ok(restored[0]!.includes('[Work(1)] Team'), `widening restores the full label:\n${restored[0]}`)
  const restoredX = restored[0]!.indexOf('Team')
  assert.equal(panel.handleMouse(mouse('press', restoredX, 0, 30, 22))?.handled, true,
    'the restored label owns a press target')
  assert.equal(panel.handleMouse(mouse('click', restoredX, 0, 30, 22))?.handled, true,
    'the restored label accepts the matching release')
  assert.ok(panel.render(30).map(strip).join('\n').includes('[Team]'),
    'the restored inactive label switches pages again')
})

test('Work Close / search Back / filter Cancel / Team close share the painted Esc targets', () => {
  let cancels = 0
  const team: TeamBrowserPresentation = { snapshot: { kind: 'ready', enabled: true, tasks: [] }, members: [] }
  const panel = createPanel([runningJob()], 10, { enableSearch: true, team, mouseActionsEnabled: () => true }, () => 'keep-open', () => { cancels += 1 })
  panel.setLayout(84, 22, 100)
  assert.equal(clickPanelText(panel, 'Esc close', 84), true)
  assert.equal(cancels, 1, 'Work Esc close calls onCancel')
  panel.handleInput('/')
  panel.render(84)
  assert.ok(clickPanelText(panel, 'Esc back', 84), 'search Back is clickable')
  assert.equal(cancels, 1, 'Back exits only search')
  assert.equal(panel.getViewState().searchMode, false)
  panel.handleInput('f')
  panel.render(84)
  assert.ok(clickPanelText(panel, 'Esc cancel', 84), 'filter Cancel is clickable')
  assert.ok(!panel.render(84).map(strip).join('\n').includes('Type filter'))
  assert.ok(panel.render(84).map(strip).join('\n').includes('[Work'))
  panel.handleInput('\t')
  panel.render(84)
  assert.ok(clickPanelText(panel, 'Esc close', 84))
  assert.equal(cancels, 2, 'Team Esc close calls the same onCancel')
})

test('job history: h shows terminal Jobs and a settling Job cancels Stop', () => {
  const stopped: string[] = []
  const panel = createPanel([runningJob({ value: 'job:live', label: 'live' }), doneJob({ value: 'job:old', label: 'old' })], 10, {
    enableSearch: true,
    onStop: value => stopped.push(value),
  })
  let view = panel.render(100).map(strip).join('\n')
  assert.ok(view.includes('Finished (1)') && view.includes('h to show'))
  assert.ok(!view.includes('old'))
  panel.handleInput('h')
  view = panel.render(100).map(strip).join('\n')
  assert.ok(view.includes('h to hide') && view.includes('‣ Done'))
  panel.handleInput('s')
  view = panel.render(100).map(strip).join('\n')
  assert.ok(view.includes('y confirm stop') && view.includes('Stop live?'),
    `the live Job Stop is armed before settlement:\n${view}`)
  panel.setItems([doneJob({ value: 'job:live', label: 'live' }), doneJob({ value: 'job:old', label: 'old' })])
  view = panel.render(100).map(strip).join('\n')
  assert.ok(!view.includes('y confirm stop'), 'settling the Job cancels its pending Stop')
  panel.handleInput('y')
  assert.deepEqual(stopped, [], 'the cancelled confirmation never dispatches onStop')
  // Search still reaches collapsed terminal Jobs and clearing restores the manual state.
  const second = createPanel([runningJob({ value: 'job:live', label: 'live' }), doneJob({ value: 'job:old', label: 'old' })], 10, { enableSearch: true })
  second.handleInput('/')
  second.handleInput('o')
  second.handleInput('l')
  second.handleInput('d')
  const searching = second.render(100).map(strip).join('\n')
  assert.ok(searching.includes('old') && searching.includes('‣ Done'))
  second.handleInput('\x1b')
  second.handleInput('/')
  for (let index = 0; index < 3; index += 1) second.handleInput('\x7f')
  second.handleInput('\x1b')
  second.handleInput('h')
  assert.ok(second.render(100).map(strip).join('\n').includes('h to hide'))
})

test('hidden failure attention is acknowledged only when the expanded Job row is painted', () => {
  const exposed: string[] = []
  const panel = createPanel([
    runningJob({ value: 'job:live', label: 'live' }),
    { ...doneJob({ value: 'job:bad', label: 'bad' }), status: 'failed', attention: true },
  ], 10, {
    enableSearch: true,
    onViewportExpose: ids => exposed.push(...ids),
  })
  let view = panel.render(100).map(strip).join('\n')
  assert.ok(view.includes('!1 unreviewed') && exposed.length === 0)
  panel.handleInput('h')
  view = panel.render(100).map(strip).join('\n')
  assert.deepEqual(exposed, ['job:bad'])
  panel.setItems([
    runningJob({ value: 'job:live', label: 'live' }),
    { ...doneJob({ value: 'job:bad', label: 'bad' }), status: 'failed', attention: false },
  ])
  view = panel.render(100).map(strip).join('\n')
  assert.ok(!view.includes('!1 unreviewed'))
})

test('a split-capable Job row advertises Enter open right / Shift+F fullscreen and routes both', () => {
  const selected: Array<{ readonly value: string; readonly options: unknown }> = []
  const panel = createPanel([runningJob(), doneJob()], 10, {
    enableSearch: true,
    mouseActionsEnabled: () => true,
    canSplitRow: value => value === 'job:bash-1',
  }, (value, options) => { selected.push({ value, options }); return 'keep-open' })
  const fullscreenHint = componentKeymap.keyHint('tasks.open.fullscreen')
  const frame = panel.render(100).map(strip).join('\n')
  assert.ok(frame.includes('Enter open right'), `split row advertises open right:\n${frame}`)
  assert.ok(frame.includes(`${fullscreenHint} fullscreen`), `split row advertises fullscreen:\n${frame}`)
  assert.equal(frame.includes('Enter open ·'), false)
  assert.equal(clickPanelText(panel, 'Enter open right'), true)
  assert.equal(clickPanelText(panel, `${fullscreenHint} fullscreen`), true)
  panel.handleInput('\x1b[102;2u') // CSI-u Shift+F
  panel.handleInput('\r')
  assert.deepEqual(selected, [
    { value: 'job:bash-1', options: undefined },
    { value: 'job:bash-1', options: { forceFullscreen: true } },
    { value: 'job:bash-1', options: { forceFullscreen: true } },
    { value: 'job:bash-1', options: undefined },
  ])
  panel.handleInput('h')
  panel.handleInput('\x1b[B')
  const unsplittable = panel.render(100).map(strip).join('\n')
  assert.ok(unsplittable.includes('Enter open'))
  assert.equal(unsplittable.includes('Enter open right'), false)
})

test('Shift+F is ignored in search mode, Team page, filter list and pending Stop confirmation', () => {
  const selected: string[] = []
  const team: TeamBrowserPresentation = { snapshot: { kind: 'ready', enabled: true, tasks: [] }, members: [] }
  const panel = createPanel([runningJob({ canStop: true })], 10, {
    enableSearch: true,
    canSplitRow: () => true,
    team,
  }, (value) => { selected.push(value); return 'keep-open' })
  panel.render(100)
  panel.handleInput('/')
  panel.handleInput('F')
  assert.deepEqual(selected, [])
  panel.handleInput('\x1b')
  panel.handleInput('f')
  panel.render(100)
  panel.handleInput('F')
  assert.deepEqual(selected, [])
  panel.handleInput('\x1b')
  panel.handleInput('s')
  panel.render(100)
  panel.handleInput('F')
  assert.deepEqual(selected, [])
  panel.handleInput('\x1b')
  panel.handleInput('\t')
  panel.render(100)
  panel.handleInput('F')
  assert.deepEqual(selected, [])
})

test('an invalidation revokes an armed Action Bar press until the next paint', () => {
  const stopped: string[] = []
  const panel = createPanel([runningJob({ canStop: true })], 10, {
    enableSearch: false,
    mouseActionsEnabled: () => true,
    onStop: value => stopped.push(value),
  })
  const found = findText(panel, 's stop')
  assert.equal(panel.handleMouse(mouse('press', found.x, found.row, 100, 24))?.handled, true)
  panel.invalidate()
  assert.equal(panel.handleMouse(mouse('click', found.x, found.row, 100, 24)), undefined)
  panel.render(100)
  assert.equal(clickPanelText(panel, 's stop'), true)
  assert.ok(panel.render(100).map(strip).join('\n').includes('y confirm stop'))
})
