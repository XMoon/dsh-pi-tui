/**
 * Session Hub thin overlay + Work/Side/Team presenters (PR4 visual and
 * interaction contracts: responsive ladder, header degradation, 2-line rows,
 * Finished folding, wide preview, pointer parity, modal locks and Side actions).
 */

import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { SessionHubOverlay } from '../../src/tui/hub/session-hub-overlay.ts'
import type { SessionHubOverlayOptions } from '../../src/tui/hub/types.ts'
import type { TaskPanelItem } from '../../src/app/surface/task-presentation.ts'
import type { SessionHubSideRenameStart, SessionHubSideViewState } from '../../src/app/surface/session-hub-presentation-port.ts'
import type { TeamBrowserPresentation } from '../../src/app/surface/task-presentation-port.ts'
import type { SideConversationSummary } from '../../src/runtime/sidechat-port.ts'

const strip = (line: string): string => stripTerminalSequences(line)
const overlays = new Set<SessionHubOverlay>()

afterEach(() => {
  for (const overlay of overlays) overlay.dispose()
  overlays.clear()
  vi.useRealTimers()
})

function job(overrides: Partial<TaskPanelItem> = {}): TaskPanelItem {
  return {
    value: 'job:1',
    label: 'build',
    status: 'running',
    source: 'job',
    type: 'bash',
    startedAt: Date.now() - 2_000,
    canStop: true,
    group: 'jobs',
    ...overrides,
  }
}

function subagent(overrides: Partial<TaskPanelItem> = {}): TaskPanelItem {
  return {
    value: 'agent:1',
    label: 'review',
    status: 'running',
    source: 'subagent',
    type: 'subagent',
    suffix: 'continuable',
    active: true,
    canStop: true,
    group: 'subagents',
    ...overrides,
  }
}

function sideRow(index: number, overrides: Partial<SideConversationSummary> = {}): SideConversationSummary {
  return {
    sessionId: `side-${index}`,
    parentSessionId: 'main',
    title: `Title ${index}`,
    displayTitle: `Side title ${index}`,
    updatedAt: Date.now() - index * 60_000,
    running: false,
    status: 'idle',
    firstUseIndex: index,
    formatStatus: 'current',
    ...overrides,
  }
}

function sideState(items: SideConversationSummary[] = [], overrides: Partial<SessionHubSideViewState> = {}): SessionHubSideViewState {
  return {
    availability: 'ready',
    items,
    renameAvailable: true,
    ...overrides,
  }
}

function teamPresentation(): TeamBrowserPresentation {
  return {
    snapshot: {
      kind: 'ready',
      enabled: true,
      tasks: [{
        id: 't1',
        revision: 1,
        subject: 'Ship it',
        description: 'detail line',
        status: 'in_progress',
        ready: false,
        ownerName: 'alice',
        blockedBy: ['t0'],
        writeScopes: ['src/x'],
        writeScopeWarnings: [],
      }],
    },
    members: [
      { value: 'member:root', id: 'root', name: 'lead', activity: 'running', kind: 'root', depth: 0 },
      { value: 'member:child', id: 'child', name: 'reviewer', activity: 'inactive', kind: 'subagent', depth: 1 },
    ],
  }
}

function makeOverlay(options: Omit<Partial<SessionHubOverlayOptions>, 'work' | 'side'> & {
  readonly work?: Partial<NonNullable<SessionHubOverlayOptions['work']>>
  readonly side?: SessionHubSideViewState
} = {}): {
  readonly overlay: SessionHubOverlay
  readonly selected: string[]
  readonly stopped: string[]
  readonly cancels: number[]
} {
  const selected: string[] = []
  const stopped: string[] = []
  const cancels: number[] = []
  const overlay = new SessionHubOverlay({
    requestRender: () => {},
    mouseActionsEnabled: () => true,
    onSelect: (value) => { selected.push(value); return 'keep-open' },
    onCancel: () => { cancels.push(1) },
    ...options,
    work: {
      items: options.work?.items ?? [job(), subagent()],
      header: 'Tasks',
      enableSearch: true,
      onStop: (value) => { stopped.push(value) },
      ...options.work,
    },
    ...(options.side === undefined ? {} : { side: options.side }),
  })
  overlays.add(overlay)
  return { overlay, selected, stopped, cancels }
}

test('wide layout paints the 104x28 ladder with 2-cell gutter, no vertical bar and an inert preview', () => {
  const { overlay } = makeOverlay()
  overlay.setLayout(100, 26, 120)
  const lines = overlay.render(100).map(strip)
  const view = lines.join('\n')
  assert.ok(view.includes('[Work (2)]'), `active Work tab and count:\n${view}`)
  assert.ok(view.includes('Side') === false, 'no Side tab when sidechat is not available')
  assert.ok(!view.includes('│'), `wide layout never draws a vertical column bar:\n${view}`)
  assert.ok(view.includes('Preview · build'), `wide right preview shows the selected row:\n${view}`)
  assert.equal(visibleWidth(lines[0]!), 100)
  const content = lines.find(line => line.includes('Preview · build'))!
  const previewCol = content.indexOf('Preview · build')
  const leftPart = content.slice(0, previewCol)
  assert.ok(leftPart.endsWith('  '), `two pure-space cells separate the columns: ${JSON.stringify(content)}`)
  // Right preview is inert.
  const previewRow = lines.findIndex(line => line.includes('Preview · build'))
  const press = overlay.handleMouse({
    type: 'press', button: 'left', x: previewCol + 2, y: previewRow,
    screenX: 0, screenY: 0, width: 100, height: 24, shift: false, alt: false, ctrl: false,
  })
  assert.equal(press, undefined, 'right preview pane must be inert')
})

test('medium and narrow ladder widths stay single-column and fit the grant', () => {
  const { overlay } = makeOverlay()
  for (const [cols, inner, rows] of [[100, 84, 24], [80, 68, 24], [64, 60, 24], [50, 46, 24], [44, 40, 24]] as const) {
    overlay.setLayout(inner, rows, cols)
    const lines = overlay.render(inner).map(strip)
    assert.ok(lines.every(line => visibleWidth(line) <= inner), `cols ${cols}: every row fits ${inner}`)
    assert.ok(!lines.join('\n').includes('Preview ·'), `cols ${cols}: no wide preview in single column`)
    assert.ok(lines.join('\n').includes('Esc close') || lines.join('\n').includes('Esc cancel'), `cols ${cols}: exit hint survives`)
  }
})

test('header degradation handles narrow widths and double-digit counts without breaking the frame', () => {
  const side = sideState(Array.from({ length: 11 }, (_, index) => sideRow(index, { status: 'attention' })))
  const manyWork = Array.from({ length: 12 }, (_, index) => job({ value: `job:${index}`, label: `job ${index}` }))
  const team: TeamBrowserPresentation = {
    snapshot: { kind: 'ready', enabled: true, tasks: Array.from({ length: 21 }, (_, index) => ({
      id: `t${index}`, revision: 1, subject: `task ${index}`, description: '', status: 'pending', ready: true,
      blockedBy: [], writeScopes: [], writeScopeWarnings: [],
    })) },
    members: [{ value: 'member:root', id: 'root', name: 'lead', activity: 'running', kind: 'root', depth: 0 }],
  }
  const { overlay } = makeOverlay({
    side,
    work: { items: manyWork, team },
  })
  overlay.setLayout(40, 22, 44)
  const narrow = overlay.render(40).map(strip)
  assert.ok(narrow.every(line => visibleWidth(line) <= 40), `44 columns never overflow:\n${narrow.join('\n')}`)
  const header = narrow[0]!
  assert.ok(header.includes('[Work(12)]'), `active count stays, compact brackets:\n${header}`)
  assert.ok(header.includes('Side') && header.includes('Team'), `all tabs remain reachable:\n${header}`)
  assert.ok(visibleWidth(header) <= 40)
  // Force overflow: inactive counts are dropped first, then inactive labels truncate.
  const huge = makeOverlay({
    side: sideState(Array.from({ length: 12345 }, (_, index) => sideRow(index))),
    work: { items: Array.from({ length: 12345 }, (_, index) => job({ value: `job:${index}`, label: `job ${index}` })), team },
  })
  huge.overlay.setLayout(30, 22, 34)
  const clipped = huge.overlay.render(30).map(strip)
  assert.ok(clipped.every(line => visibleWidth(line) <= 30), `forced header overflow stays within width:\n${clipped[0]}`)
  assert.ok(clipped[0]!.includes('[Work(12345)]') || clipped[0]!.includes('[Work(1234'), `active label/count survives overflow:\n${clipped[0]}`)
})

test('unified 2-line Work rows render shared status words and never use forbidden glyphs', () => {
  const items: TaskPanelItem[] = [
    job({ value: 'job:run', label: 'live job', status: 'running' }),
    job({ value: 'job:done', label: 'done job', status: 'completed', active: false, canStop: false }),
    job({ value: 'job:cancel', label: 'cancel job', status: 'cancelled', active: false, canStop: false }),
    job({ value: 'job:fail', label: 'failed job', status: 'failed', active: false, canStop: false }),
    subagent({ value: 'agent:inactive', label: 'cold reviewer', status: 'inactive', active: false, canStop: false }),
    { value: 'question:1', label: 'Choose region', status: 'awaiting answer', source: 'question', type: 'question', group: 'Needs attention' },
  ]
  const { overlay } = makeOverlay({ work: { items, enableSearch: false } })
  overlay.setLayout(84, 24, 100)
  let view = overlay.render(84).map(strip).join('\n')
  assert.ok(view.includes('‣ Running') && view.includes('‣ Waiting'), `active rows use shared marker:\n${view}`)
  assert.ok(view.includes('live job') && view.includes('job · bash · 2s'), `subrow carries kind/elapsed:\n${view}`)
  assert.ok(view.includes('Finished (4)'), `terminal rows fold into Finished:\n${view}`)
  // Expand Finished to inspect Done/Cancelled/Failed rows.
  overlay.handleInput('h')
  view = overlay.render(84).map(strip).join('\n')
  assert.ok(view.includes('cold reviewer') && view.includes('subagent · continuable'), `subagent mode is on the subrow:\n${view}`)
  for (const word of ['‣ Done', '‣ Cancelled', '‣ Failed', '‣ Inactive']) {
    assert.ok(view.includes(word), `expanded finished rows show ${word}:\n${view}`)
  }
  for (const glyph of ['→', '●', '✓', '✕', '⊘']) {
    assert.ok(!view.includes(glyph), `forbidden glyph ${glyph} must be absent:\n${view}`)
  }
})

test('nested tree mixed state keeps a terminal parent branch active when a descendant is live', () => {
  const items: TaskPanelItem[] = [
    subagent({ value: 'agent:parent', label: 'parent', status: 'inactive', active: false, canStop: false, depth: 1, hasChildren: true }),
    subagent({ value: 'agent:child', label: 'live child', status: 'running', active: true, canStop: true, depth: 2, parentId: 'agent:parent', hasChildren: false }),
    subagent({ value: 'agent:dead', label: 'dead branch', status: 'inactive', active: false, canStop: false, depth: 1, hasChildren: false }),
  ]
  const { overlay } = makeOverlay({ work: { items, enableSearch: false } })
  overlay.setLayout(84, 24, 100)
  const view = overlay.render(84).map(strip).join('\n')
  assert.ok(view.includes('parent') && view.includes('live child'), `mixed branch stays in the active list:\n${view}`)
  assert.ok(!view.includes('dead branch'), `fully terminal branch folds into Finished:\n${view}`)
  assert.ok(view.includes('Finished (1)'), `Finished count excludes the mixed active branch:\n${view}`)
  const childLine = overlay.render(84).map(strip).find(line => line.includes('live child'))!
  const parentLine = overlay.render(84).map(strip).find(line => line.includes('parent'))!
  assert.ok(childLine.indexOf('live child') > parentLine.indexOf('parent'), 'pre-order is preserved')
  assert.ok(childLine.search(/\S/) > parentLine.search(/\S/), 'child indentation is preserved')
})

test('collapsed Finished shows unreviewed failures and clears only after the expanded row is painted', () => {
  const exposed: string[] = []
  const items = [
    job({ value: 'job:live', label: 'live', status: 'running' }),
    job({ value: 'job:bad', label: 'failed one', status: 'failed', active: false, canStop: false, attention: true }),
  ]
  const { overlay } = makeOverlay({ work: { items, enableSearch: false, onViewportExpose: ids => exposed.push(...ids) } })
  overlay.setLayout(84, 24, 100)
  let view = overlay.render(84).map(strip).join('\n')
  assert.ok(view.includes('Finished (1)') && view.includes('!1 unreviewed') && view.includes('h to show'), `collapsed control carries unreviewed count:\n${view}`)
  assert.deepEqual(exposed, [], 'a folded failure is never acknowledged')
  overlay.handleInput('h')
  view = overlay.render(84).map(strip).join('\n')
  assert.ok(view.includes('failed one'), 'h expands Finished')
  assert.deepEqual(exposed, ['job:bad'], 'the painted expanded row is exposed once')
  overlay.setItems(items.map(item => item.value === 'job:bad' ? { ...item, attention: false } : item))
  view = overlay.render(84).map(strip).join('\n')
  assert.ok(!view.includes('!1 unreviewed'), 'the acknowledged failure leaves the control')
})

test('Job preview renders only the sanitized tail and preserves whitelisted SGR', () => {
  const { overlay } = makeOverlay({
    work: { items: [job({ value: 'job:1', label: 'build' })] },
  })
  overlay.setLayout(100, 26, 120)
  overlay.setJobPreview({
    jobId: '1',
    kind: 'bash',
    label: 'build',
    status: 'running',
    observed: {
      jobId: 'job:1',
      kind: 'bash',
      label: 'build',
      status: 'running',
      text: 'old line\n\x1b[31mRED line\x1b[0m\n\x1b]52;c;BAD\x07tail line',
      gapBefore: false,
      settled: false,
    },
  })
  const raw = overlay.render(100).join('\n')
  assert.ok(raw.includes('\x1b[31mRED line'), 'whitelisted SGR survives sanitizeDisplayLog')
  assert.ok(raw.includes('tail line'))
  assert.ok(!raw.includes(']52;c;') && !raw.includes('BAD'), 'hostile OSC payload is stripped')
})

test('pointer actions require press→release parity on the same painted span and die on resize', () => {
  const { overlay, stopped } = makeOverlay()
  overlay.setLayout(84, 24, 100)
  const frame = overlay.render(84).map(strip)
  const barRow = frame.length - 1
  const x = frame[barRow]!.indexOf('s stop') + 1
  const mouse = (type: 'press' | 'click', width = 84, height = 24) => ({
    type, button: 'left' as const, x, y: barRow, screenX: x, screenY: barRow,
    width, height, shift: false, alt: false, ctrl: false,
  })
  assert.equal(overlay.handleMouse(mouse('press'))?.handled, true)
  assert.equal(overlay.handleMouse(mouse('press'))?.handled, true)
  assert.equal(overlay.handleMouse(mouse('click'))?.handled, true, 'press→release on the same span arms Stop')
  assert.ok(overlay.render(84).map(strip).join('\n').includes('y confirm stop'), 'Stop enters the 2-line confirmation')
  overlay.handleInput('y')
  assert.deepEqual(stopped, ['job:1'])

  const second = makeOverlay()
  second.overlay.setLayout(84, 24, 100)
  const frame2 = second.overlay.render(84).map(strip)
  const row2 = frame2.length - 1
  const x2 = frame2[row2]!.indexOf('s stop') + 1
  const press2 = { type: 'press' as const, button: 'left' as const, x: x2, y: row2, screenX: x2, screenY: row2, width: 84, height: 24, shift: false, alt: false, ctrl: false }
  const click2 = { ...press2, type: 'click' as const }
  assert.equal(second.overlay.handleMouse(press2)?.handled, true)
  second.overlay.setLayout(84, 25, 100)
  assert.equal(second.overlay.handleMouse(click2), undefined, 'a layout change revokes the armed press')
  assert.deepEqual(second.stopped, [])
})

test('confirmation, search and rename states lock Tab; the extreme fallback keeps selected row and Action Bar', () => {
  const { overlay, stopped } = makeOverlay()
  overlay.setLayout(40, 22, 44)
  overlay.handleInput('/')
  overlay.render(40)
  overlay.handleInput('b')
  overlay.handleInput('\t')
  assert.equal(overlay.getFilter(), 'b', 'Tab is locked in search mode and never becomes query text')
  overlay.handleInput('\x1b')
  overlay.handleInput('s')
  overlay.render(40)
  overlay.handleInput('\t')
  assert.ok(overlay.render(40).map(strip).join('\n').includes('y confirm stop'), 'Tab cannot switch during Stop confirmation')
  overlay.handleInput('\x1b')

  // Extreme height: search row has top priority and acknowledges nothing.
  overlay.handleInput('/')
  overlay.handleInput('zz')
  overlay.setLayout(40, 1, 44)
  const one = overlay.render(40).map(strip)
  assert.equal(one.length, 1)
  assert.ok(one[0]!.trim().includes('zz'), `1-row search keeps only the search input:\n${one.join('\n')}`)

  overlay.handleInput('/') // re-enter search with the kept query
  overlay.handleInput('\x7f')
  overlay.handleInput('\x7f')
  overlay.handleInput('\x7f')
  overlay.handleInput('\x1b') // exit search with an empty query
  // 2-row normal grant keeps selected main row + Action Bar.
  overlay.setLayout(40, 2, 44)
  const two = overlay.render(40).map(strip)
  assert.ok(two.length <= 2)
  assert.ok(two.some(line => line.includes('Esc close')), `2-row fallback keeps the Action Bar:\n${two.join('\n')}`)
  assert.ok(two.some(line => line.includes('build')), `2-row fallback keeps the selected main row:\n${two.join('\n')}`)
})

test('Side tab preserves authoritative order, renders 2-line rows, renames inline and confirms running archive', () => {
  const items = [
    sideRow(0, { status: 'attention', attentionKind: 'approval', displayTitle: 'Needs approval' }),
    sideRow(1, { status: 'running', running: true, displayTitle: 'Working side' }),
    sideRow(2, { status: 'idle', displayTitle: 'Quiet side' }),
  ]
  const calls: string[] = []
  let renameResult: SessionHubSideRenameStart = { kind: 'edit', sessionId: 'side-0', initialTitle: 'Title 0' }
  const { overlay } = makeOverlay({
    initialTab: 'side',
    sidechatAvailable: true,
    side: sideState(items, { parentTitle: 'Main parent', activeSideSessionId: 'side-1' }),
    onSideOpen: id => calls.push(`open:${id}`),
    onSideNew: () => calls.push('new'),
    onSideRenameStart: () => renameResult,
    onSideRenameCommit: (id, title) => calls.push(`rename:${id}:${title}`),
    onSideRenameCancel: id => calls.push(`rename-cancel:${id}`),
    onSideArchive: (id, settled) => {
      calls.push(`archive:${id}`)
      settled('confirm')
    },
    onSideArchiveConfirm: id => calls.push(`archive-confirm:${id}`),
    onSideArchiveCancel: id => calls.push(`archive-cancel:${id}`),
    onSideCopy: id => calls.push(`copy:${id}`),
    onSideUndo: () => calls.push('undo'),
  })
  overlay.setLayout(100, 26, 120)
  const view = overlay.render(100).map(strip).join('\n')
  assert.ok(view.includes('[Side (3)]'), `Side tab is active with its count:\n${view}`)
  assert.ok(view.indexOf('Needs approval') < view.indexOf('Working side') && view.indexOf('Working side') < view.indexOf('Quiet side'),
    `authoritative order is consumed verbatim:\n${view}`)
  assert.ok(view.includes('‣ Waiting') && view.includes('‣ Running') && view.includes('‣ Idle'), `Side status words:\n${view}`)
  assert.ok(view.includes('Waiting approval') && view.includes('· Idle'), `Side subrows:\n${view}`)
  assert.ok(view.includes('Preview · Needs approval') && view.includes('Source: Main parent'), `Side wide preview:\n${view}`)

  // Rename inline with the durable title seed.
  overlay.handleInput('r')
  let renaming = overlay.render(100).map(strip).join('\n')
  assert.ok(renaming.includes('Title 0'), `rename input starts from row.title:\n${renaming}`)
  overlay.handleInput('X')
  overlay.handleInput('\t')
  assert.ok(overlay.render(100).map(strip).join('\n').includes('[Side (3)]'), 'Tab stays locked while renaming')
  overlay.handleInput('\r')
  assert.deepEqual(calls, ['rename:side-0:Title 0X'])

  // Archive flow: callback opens the 2-line confirm; y confirms the same session.
  overlay.handleInput('a')
  const confirming = overlay.render(100).map(strip).join('\n')
  assert.ok(confirming.includes('Archive Needs approval?'), `confirmation names the target:\n${confirming}`)
  assert.ok(confirming.includes('y confirm archive') && confirming.includes('Esc cancel'), `confirmation bar:\n${confirming}`)
  overlay.handleInput('y')
  assert.ok(calls.includes('archive:side-0') && calls.includes('archive-confirm:side-0'))

  overlay.handleInput('c')
  assert.ok(calls.includes('copy:side-0'))
  overlay.handleInput('n')
  assert.ok(calls.includes('new'))
})

test('Side rename admission notice keeps the list and busy lock masks Tab/wheel', () => {
  const items = [sideRow(0), sideRow(1)]
  let start: SessionHubSideRenameStart = { kind: 'notice', notice: 'Rename unavailable — open this session to complete migration' }
  const { overlay } = makeOverlay({
    initialTab: 'side',
    sidechatAvailable: true,
    side: sideState(items, { busySessionId: 'side-0' }),
    onSideRenameStart: () => start,
  })
  overlay.setLayout(84, 24, 100)
  overlay.handleInput('\t')
  assert.ok(!overlay.render(84).map(strip).join('\n').includes('[Work'), 'busy locks Tab switching')
  overlay.setSideState(sideState(items))
  overlay.handleInput('r')
  start = { kind: 'notice', notice: 'x' }
  const view = overlay.render(84).map(strip).join('\n')
  assert.ok(view.includes('[Side (2)]'))
})

test('Team tab is read-only, renders 2-line rows and opens inline details only on narrow layouts', () => {
  const { overlay } = makeOverlay({ initialTab: 'team', work: { items: [job()], team: teamPresentation() } })
  overlay.setLayout(100, 26, 120)
  let view = overlay.render(100).map(strip).join('\n')
  assert.ok(view.includes('[Team (3)]'), `Team tab active with members+tasks count:\n${view}`)
  assert.ok(view.includes('reviewer') && view.includes('Inactive') && view.includes('Ship it') && view.includes('In Progress'),
    `Team rows render shared status words:\n${view}`)
  assert.ok(view.includes('Preview · lead') || view.includes('Preview · reviewer') || view.includes('Preview · Ship it'), `wide right detail:\n${view}`)
  // Narrow: Enter reveals the selected task detail inline.
  overlay.setLayout(60, 22, 64)
  overlay.handleInput('\x1b[B')
  overlay.handleInput('\x1b[B') // lead -> reviewer -> Ship it
  overlay.handleInput('\r')
  const expanded = overlay.render(60).map(strip).join('\n')
  assert.ok(expanded.includes('desc: detail line') || expanded.includes('blocked by: t0'), `Enter expands inline details:\n${expanded}`)
})

test('dispose clears the elapsed tick and repeated dispose is idempotent', () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  let renders = 0
  const { overlay } = makeOverlay({
    requestRender: () => { renders += 1 },
    work: { items: [job({ startedAt: Date.now() - 1_000 })] },
  })
  overlay.setLayout(84, 24, 100)
  overlay.render(84)
  vi.advanceTimersByTime(1000)
  assert.equal(renders, 1, 'live elapsed ticks request one repaint')
  overlay.dispose()
  overlay.dispose()
  vi.advanceTimersByTime(5000)
  assert.equal(renders, 1, 'dispose stops the tick')
})
