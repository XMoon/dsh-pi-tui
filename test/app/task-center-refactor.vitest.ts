/**
 * Full Session Hub presentation and interaction over supplied runtime rows.
 * Catalog and business routing have their own evidence.
 */

import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { SessionHubOverlay } from '../../src/tui/hub/session-hub-overlay.ts'
import type { TaskPanelItem } from '../../src/app/surface/task-presentation.ts'

const strip = (line: string): string => stripTerminalSequences(line)
const overlays = new Set<SessionHubOverlay>()
afterEach(() => {
  for (const overlay of overlays) overlay.dispose()
  overlays.clear()
})

interface LegacyOptions {
  readonly header?: string
  readonly enableSearch?: boolean
  readonly onStop?: (value: string) => void
  readonly onViewportExpose?: (ids: readonly string[]) => void
  readonly refreshError?: string
  readonly noMatchText?: string
  readonly initialTypeFilter?: string | null
  readonly mouseActionsEnabled?: () => boolean
  readonly marqueeNow?: () => number
  readonly singleTabWork?: boolean
  readonly canSplitRow?: (value: string) => boolean
  readonly team?: never
}

function createPanel(
  items: readonly TaskPanelItem[],
  maxVisible: number,
  options: LegacyOptions,
  onSelect: (value: string) => 'close' | 'keep-open' = () => 'keep-open',
  onCancel: () => void = () => {},
): SessionHubOverlay {
  const overlay = new SessionHubOverlay({
    requestRender: () => {},
    mouseActionsEnabled: options.mouseActionsEnabled ?? (() => true),
    onSelect,
    onCancel,
    work: {
      items,
      header: options.header ?? 'Tasks',
      enableSearch: options.enableSearch ?? true,
      maxVisible,
      noMatchText: options.noMatchText ?? 'no active tasks',
      ...(options.initialTypeFilter === undefined ? {} : { typeFilter: options.initialTypeFilter }),
      ...(options.onStop === undefined ? {} : { onStop: options.onStop }),
      ...(options.onViewportExpose === undefined ? {} : { onViewportExpose: options.onViewportExpose }),
      ...(options.refreshError === undefined ? {} : { refreshError: options.refreshError }),
      ...(options.marqueeNow === undefined ? {} : { marqueeNow: options.marqueeNow }),
      ...(options.singleTabWork === true ? { singleTabWork: true } : {}),
      ...(options.canSplitRow === undefined ? {} : { canSplitRow: options.canSplitRow }),
    },
  })
  overlays.add(overlay)
  overlay.setMaxRows(24)
  return overlay
}

const job = (value: string, status = 'running', overrides: Partial<TaskPanelItem> = {}): TaskPanelItem => ({
  value,
  label: value,
  status,
  active: status === 'running' || status === 'stopping',
  source: 'job',
  type: 'bash',
  canStop: status === 'running' || status === 'stopping',
  startedAt: Date.now(),
  group: 'jobs',
  ...overrides,
})

const agentRow = (value: string): TaskPanelItem => ({
  value, label: value, status: 'running', active: true,
  source: 'subagent', type: 'subagent', group: 'subagents', canStop: true,
})

test('Session Hub stop is capability-gated and confirmed', () => {
  const actions: Array<[string, string]> = []
  const panel = createPanel([job('running'), job('done', 'completed')], 10, {
    header: 'Tasks',
    onStop: value => actions.push([value, 'stop']),
  })
  panel.handleInput('S')
  assert.deepEqual(actions, [])
  assert.match(panel.render(100).map(strip).join('\n'), /confirm stop/i)
  panel.handleInput('y')
  assert.deepEqual(actions, [['running', 'stop']])
})

test('explicit search mode: Esc exits search first, a second Esc closes the panel', () => {
  let cancelled = 0
  const panel = createPanel([job('running')], 10, { header: 'Tasks' }, () => 'keep-open', () => { cancelled += 1 })
  panel.handleInput('/')
  panel.handleInput('s')
  assert.equal(panel.getFilter(), 's')
  panel.handleInput('\x1b')
  assert.equal(panel.getFilter(), 's', 'first Esc leaves search mode and keeps the query')
  assert.equal(cancelled, 0)
  panel.render(100)
  panel.handleInput('\x1b')
  assert.equal(cancelled, 1, 'second Esc (navigation mode) closes the panel')
})

test('responsive layout: stacked list over preview, list-only short grants and a pure-gutter wide pair', () => {
  const items: TaskPanelItem[] = [
    { ...job('job:1'), label: 'build', detail: 'compile step' },
    agentRow('agent:a'),
  ]
  for (const [cols, inner] of [[60, 60], [80, 68], [100, 84]] as const) {
    const panel = createPanel(items, 10, { header: 'Tasks' })
    panel.setLayout(inner, 22, cols)
    const frame = panel.render(inner).map(strip)
    const plain = frame.join('\n')
    assert.ok(plain.includes('build'), `cols ${cols}: list renders`)
    assert.ok(plain.includes('Preview · build'), `cols ${cols}: stacked preview renders:\n${plain}`)
    assert.ok(!plain.includes('│'), `cols ${cols}: stacked layout uses no vertical bar`)
    assert.ok(frame.every(line => visibleWidth(line) <= inner), `cols ${cols}: every row fits`)
    const previewRow = frame.findIndex(line => line.includes('Preview · build'))
    assert.match(frame[previewRow - 1]!, /^─+$/u, `cols ${cols}: one rule separates list and preview:\n${plain}`)
  }
  const short = createPanel(items, 10, { header: 'Tasks' })
  short.setLayout(68, 10, 80)
  const shortPlain = short.render(68).map(strip).join('\n')
  assert.ok(shortPlain.includes('build'))
  assert.equal(shortPlain.includes('Preview ·'), false, 'contentBudget 6 falls back to list-only')

  const wide = createPanel(items, 10, { header: 'Tasks' })
  wide.setLayout(100, 26, 120)
  const frame = wide.render(100).map(strip)
  const plain = frame.join('\n')
  assert.ok(plain.includes('Preview · build'), `wide layout renders the right detail pane:\n${plain}`)
  assert.ok(plain.includes('Kind: bash') && plain.includes('Detail: compile step'), `detail fields are painted:\n${plain}`)
  assert.ok(!plain.includes('│'), 'wide columns use a 2-cell space gutter, never a vertical bar')
  const content = frame.find(line => line.includes('Preview · build'))!
  assert.ok(content.slice(0, content.indexOf('Preview · build')).endsWith('  '), 'the gutter is exactly two spaces')
})

test('a stale restored type filter snaps to All instead of a dead view', () => {
  const panel = createPanel([job('running')], 10, { header: 'Tasks', initialTypeFilter: 'pwsh' })
  const plain = panel.render(100).map(strip).join('\n')
  assert.equal(panel.getViewState().typeFilter, null)
  assert.ok(!plain.includes('[pwsh]'), `vanished type must not stay active:\n${plain}`)
  assert.ok(plain.includes('running'))
})

test('scrolling new attention rows into view exposes them exactly once', () => {
  const failures: TaskPanelItem[] = Array.from({ length: 20 }, (_, i) => ({
    value: `job:f${i}`, label: `failure ${i}`, status: 'failed', active: false, attention: true,
    source: 'job', type: 'bash', startedAt: Date.now(), group: 'jobs', canStop: false,
  }))
  const exposed: string[] = []
  const panel = createPanel(failures, 8, {
    header: 'Tasks',
    onViewportExpose: ids => exposed.push(...ids),
  })
  panel.setLayout(80, 21, 100)
  panel.handleInput('h') // explicit Finished disclosure expands terminal Jobs
  panel.render(80)
  assert.equal(panel.visibleItems().length, 20)
  assert.deepEqual(panel.viewportItems().map(item => item.value),
    Array.from({ length: 8 }, (_, i) => `job:f${i}`))
  assert.deepEqual(exposed, Array.from({ length: 8 }, (_, i) => `job:f${i}`))
  for (let step = 0; step < 12; step += 1) {
    panel.handleInput('\x1b[B')
    panel.render(80)
  }
  assert.deepEqual(exposed,
    [...Array.from({ length: 8 }, (_, i) => `job:f${i}`), ...Array.from({ length: 5 }, (_, i) => `job:f${i + 8}`)],
    'rows entering the viewport are exposed exactly once, in order')
  for (let step = 0; step < 12; step += 1) {
    panel.handleInput('\x1b[A')
    panel.render(80)
  }
  assert.equal(exposed.length, 13, 'no re-exposure of already-seen rows')
})

test('a stable id re-entering failure is exposed again', () => {
  const exposed: string[] = []
  const panel = createPanel([
    { ...job('job:j1'), status: 'failed', active: false, attention: true, canStop: false },
  ], 8, {
    header: 'Tasks',
    onViewportExpose: ids => exposed.push(...ids),
  })
  panel.handleInput('h')
  panel.render(80)
  assert.deepEqual(exposed, ['job:j1'], 'first failure is exposed once')
  panel.setItems([{ ...job('job:j1') }])
  panel.render(80)
  assert.equal(exposed.length, 1, 'while not failing, no exposure happens')
  panel.setItems([
    { ...job('job:j1'), status: 'failed', active: false, attention: true, canStop: false },
  ])
  panel.handleInput('h') // no terminal Job survived the running refresh: re-open history
  panel.render(80)
  assert.deepEqual(exposed, ['job:j1', 'job:j1'],
    'the second failure of the same id must be exposed again (the runtime treats it as new)')
})

test('search mode renders its own hint — query actions, never the task actions', () => {
  const panel = createPanel([
    { ...job('stop-me'), label: 'build' },
    { ...job('job:2', 'completed') },
  ], 10, { header: 'Tasks' })
  panel.setLayout(84, 24, 100)
  panel.handleInput('/')
  const view = panel.render(84).map(strip).join('\n')
  assert.ok(view.includes('type to filter'), `search-mode hint advertises typing:\n${view}`)
  assert.ok(view.includes('Esc back'), `search-mode hint keeps Esc back last:\n${view}`)
  for (const stale of ['a scope', 'N next running', 's stop', 'r refresh', 'left/right tree']) {
    assert.ok(!view.includes(stale), `search-mode hint must not advertise '${stale}':\n${view}`)
  }
})

test('search-mode hint keeps Esc back visible at 80 columns', () => {
  const panel = createPanel([job('build')], 10, { header: 'Tasks' })
  panel.setLayout(68, 22, 80)
  panel.handleInput('/')
  const view = panel.render(68).map(strip).join('\n')
  const hintRow = view.split('\n').find(line => line.includes('Esc back'))
  assert.ok(hintRow !== undefined, `search hint missing at 80 cols:\n${view}`)
  assert.ok(!hintRow.includes('Shift+Tab'), 'the retired reverse type cycle must not reappear')
  assert.ok(!view.includes('a scope') && !view.includes('s stop'), 'no task actions in search mode')
})

test('search mode: A/S/R/N are query text, left/right edit the query (never tree actions)', () => {
  const stopped: string[] = []
  const panel = createPanel([job('stop-me')], 10, { header: 'Tasks', onStop: value => stopped.push(value) })
  panel.handleInput('/')
  for (const key of ['A', 'S', 'R', 'N', 's', 'a', 'n', 'r']) panel.handleInput(key)
  assert.equal(panel.getFilter(), 'ASRNsanr')
  assert.deepEqual(stopped, [], 'search input never invokes Stop')
  assert.deepEqual(panel.visibleItems(), [],
    'a non-matching query filters the list (no task action side effects)')
  panel.handleInput('\x1b[D') // Left
  panel.handleInput('X')
  assert.equal(panel.getFilter(), 'ASRNsanXr', 'Left + X must insert before the last character')
  const expandedBefore = [...panel.visibleItems()]
  panel.handleInput('\x1b[C') // Right — moves the cursor, no tree action
  assert.equal(panel.getFilter(), 'ASRNsanXr', 'Right must not alter the query')
  assert.deepEqual(panel.visibleItems(), expandedBefore, 'Right must not expand/collapse rows')
  panel.handleInput('\x1b')
  const afterEsc = panel.render(100).map(strip).join('\n')
  assert.ok(!afterEsc.includes('type to filter · Esc back') && !afterEsc.includes('type to filter'), `first Esc must leave search mode:\n${afterEsc}`)
  assert.ok(afterEsc.includes('Esc close'), `normal task actions return after Esc:\n${afterEsc}`)
})

test('Full Session Hub: N / Shift+N / T have no effect (removed actions)', () => {
  const panel = createPanel(
    [{ ...job('job:done', 'completed') }, job('job:r1'), job('job:r2')], 10,
    { header: 'Tasks' })
  panel.handleInput('h') // the settled row folds by default: open Finished
  assert.equal(panel.getViewState().selectedId, 'job:r1')
  panel.handleInput('n')
  assert.equal(panel.getViewState().selectedId, 'job:r1', 'N must not jump to running rows')
  panel.handleInput('N')
  assert.equal(panel.getViewState().selectedId, 'job:r1', 'Shift+N must not jump between running rows')
  panel.handleInput('t')
  assert.equal(panel.getViewState().mode, 'full', 'T must not change the view mode')
  assert.equal(panel.getFilter(), '', 'T must not become search text in normal mode')
})

test('the f list applies types and Tab no longer cycles them', () => {
  const panel = createPanel([job('job:a'), agentRow('agent:c')], 10, { header: 'Tasks' })
  assert.equal(panel.getViewState().typeFilter, null)
  panel.handleInput('\t')
  assert.equal(panel.getViewState().typeFilter, null, 'Tab must not cycle the type filter')
  panel.handleInput('\x1b[Z')
  assert.equal(panel.getViewState().typeFilter, null, 'Shift+Tab must not cycle the type filter')
  panel.handleInput('f'); panel.handleInput('\x1b[B'); panel.handleInput('\r')
  assert.equal(panel.getViewState().typeFilter, 'bash')
  panel.handleInput('f'); panel.handleInput('\x1b[B'); panel.handleInput('\r')
  assert.equal(panel.getViewState().typeFilter, 'subagent')
  panel.handleInput('f'); panel.handleInput('\x1b[A'); panel.handleInput('\x1b[A'); panel.handleInput('\r')
  assert.equal(panel.getViewState().typeFilter, null, 'the f list can return to All')
})

test('Full search mode: Tab does not append to the query and never becomes query text', () => {
  const panel = createPanel([job('build-1'), agentRow('agent:c')], 10, { header: 'Tasks' })
  panel.handleInput('/')
  panel.handleInput('b')
  panel.handleInput('u')
  assert.equal(panel.getFilter(), 'bu')
  panel.handleInput('\t')
  panel.handleInput('\x1b[Z')
  assert.equal(panel.getFilter(), 'bu', 'the query must be preserved')
  assert.equal(panel.getViewState().searchMode, true, 'Tab must not leave search mode')
  assert.equal(panel.getViewState().typeFilter, null, 'Tab must not cycle the type filter')
})

test('Full Session Hub hint advertises the management verbs without N/T/R', () => {
  const panel = createPanel([
    job('job:a'),
    job('job:done', 'completed'),
  ], 10, { header: 'Tasks', mouseActionsEnabled: () => true })
  const view = panel.render(100).map(strip).join('\n')
  for (const verb of ['/ search', 'f type', 's stop', 'h finished', 'Esc close']) {
    assert.ok(view.includes(verb), `Full hint must advertise '${verb}':\n${view}`)
  }
  for (const stale of ['N next running', 'T Task Center', 'R refresh', 'a scope']) {
    assert.ok(!view.includes(stale), `Full hint must not advertise '${stale}':\n${view}`)
  }
})

// ── Host-text terminal display safety (independent fix PR) ─────────────────

const HOSTILE = '\x1b]52;c;UFdORUQ=\x07echo ok\x1b[2J'

const hostileFree = (text: string): boolean =>
  !text.includes(']52;c;') && !text.includes('UFdORUQ=') && !text.includes('\x1b[2J')

test('a hostile Job label is projected to one safe row in the list, preview and Stop confirmation', () => {
  const item: TaskPanelItem = { ...job('job:hostile'), label: `bash · ${HOSTILE}` }
  let stopped: string | undefined
  const panel = createPanel([item], 10, {
    header: 'Tasks',
    onStop: value => { stopped = value },
  })
  for (const width of [60, 80, 100]) {
    panel.setLayout(width, 22, 100)
    const lines = panel.render(width)
    const plain = lines.join('\n')
    assert.ok(hostileFree(plain), `width ${width}: no Host OSC/CSI/payload may reach the frame:\n${plain}`)
    assert.ok(plain.includes('echo ok'), `width ${width}: the readable label content stays visible:\n${plain}`)
    assert.ok(lines.every(line => !line.includes('\n') && !line.includes('\r')),
      `width ${width}: every rendered element is exactly one physical row`)
  }
  panel.setLayout(100, 26, 120)
  const wide = panel.render(100)
  assert.ok(hostileFree(wide.join('\n')))
  assert.ok(wide.map(strip).join('\n').includes('Preview · bash · echo ok'), 'the wide preview is sanitized')
  panel.handleInput('s')
  const confirm = panel.render(100).join('\n')
  assert.ok(hostileFree(confirm), `the Stop confirmation is sanitized:\n${confirm}`)
  assert.ok(confirm.includes('Stop bash · echo ok'), 'the confirmation names the sanitized label')
  panel.handleInput('y')
  assert.equal(stopped, 'job:hostile')
})

test('a long hostile-bearing label is really truncated to a narrow grant, still safely', () => {
  const item: TaskPanelItem = { ...job('job:long'), label: `bash · ${'x'.repeat(50)}SENTINEL${HOSTILE}` }
  const panel = createPanel([item], 10, { header: 'Tasks' })
  panel.setLayout(60, 22, 100)
  const narrow = panel.render(60)
  const narrowRow = narrow.find(line => line.includes('xxxx'))
  assert.ok(narrowRow !== undefined, `the long row must paint:\n${narrow.join('\n')}`)
  assert.ok(visibleWidth(narrowRow) <= 60, 'the long label row stays inside the 60-column grant')
  assert.ok(!narrow.join('\n').includes('SENTINEL'),
    `the tail beyond the narrow grant must be really dropped:\n${narrow.join('\n')}`)
  assert.ok(hostileFree(narrow.join('\n')), 'no Host sequence leaks even from a truncated label')
  assert.ok(narrow.every(line => !line.includes('\n') && !line.includes('\r')),
    'a truncated label still owns exactly one physical row')

  const wide = panel.render(160)
  assert.ok(wide.join('\n').includes('SENTINEL'),
    `the same label must be long enough to fit a wide grant:\n${wide.join('\n')}`)
  assert.ok(wide.join('\n').includes('echo ok'), 'the wide grant shows the readable hostile-fixture text')
  assert.ok(hostileFree(wide.join('\n')), 'the wide grant is safe too')
})

test('the projection preserves ordinary text, one-row geometry and theme ANSI', () => {
  const item: TaskPanelItem = { ...job('job:plain'), label: 'bash · 构建 🚀 done' }
  const panel = createPanel([item], 10, { header: 'Tasks' })
  const lines = panel.render(100)
  const plain = lines.join('\n')
  assert.ok(plain.includes('构建 🚀 done'), `ordinary CJK/emoji must survive verbatim:\n${plain}`)
  assert.ok(lines.every(line => !line.includes('\n') && !line.includes('\r')), 'no element carries a row break')
  assert.ok(lines.some(line => /\x1b\[/.test(line)), 'theme SGR codes must survive')

  const multiline: TaskPanelItem = { ...job('job:ml'), label: 'alpha\r\nbeta\ngamma' }
  const two = createPanel([multiline], 10, { header: 'Tasks' })
  const rendered = two.render(100)
  assert.ok(rendered.every(line => !line.includes('\n') && !line.includes('\r')),
    'CR/LF must not leak a physical row break')
  assert.ok(rendered.join('\n').includes('alpha beta gamma'),
    `the whole label stays visible on one row:\n${rendered.join('\n')}`)
  assert.ok(multiline.label.includes('\r\n'), 'the raw item label keeps its CR/LF')
})

test('the Session Hub chrome (header, refresh banner, no-match text) is projected too', () => {
  const listed = createPanel([{ ...job('job:a'), label: 'bash · build' }], 10, {
    header: `Tasks · ${HOSTILE}`,
    refreshError: `catalog failed · ${HOSTILE}`,
    singleTabWork: true,
  })
  const listedView = listed.render(100).join('\n')
  assert.ok(hostileFree(listedView), `chrome must not carry a Host sequence:\n${listedView}`)
  assert.ok(listedView.includes('Tasks · echo ok'), 'the header keeps its readable content')
  assert.ok(listedView.includes('catalog failed · echo ok'), 'the refresh banner keeps its readable content')

  const empty = createPanel([], 10, {
    header: 'Tasks',
    noMatchText: `nothing · ${HOSTILE}`,
  })
  const emptyView = empty.render(100).join('\n')
  assert.ok(hostileFree(emptyView), `the no-match row must not carry a Host sequence:\n${emptyView}`)
  assert.ok(emptyView.includes('nothing · echo ok'), 'the no-match text keeps its readable content')
})
